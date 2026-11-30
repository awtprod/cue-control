// Decoded audio files, shared by every holder (live instances and standby preloads), within the
// byte budget of bufferBudget.ts. DOM-free: probing, fetching and decoding are injected.
//
// The budget covers files that are still loading too. Standby can ask for dozens of files at once
// and each one is downloaded and decoded off to the side, so a file reserves its estimated decoded
// size before it is downloaded (and the exact size once decoded). What does not fit while others
// are loading or playing is streamed instead. Without the reservation the budget only counted
// finished files, and everything in flight came on top of it.

import { BufferBudget, COMPRESSED_FILE_MAX_BYTES, decodedBytes, fitsPerFile, TooBigToBuffer } from './bufferBudget'

/** URLs remembered as too big to decode (so they are streamed straight away next time). */
const MAX_STREAM_ONLY = 512
/** A download that has not finished by then is given up (its reservation is released). */
export const DOWNLOAD_TIMEOUT_MS = 15_000

export interface DecodedAudio {
  readonly length: number
  readonly numberOfChannels: number
}

export interface FetchedFile {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface BufferCacheDeps<B extends DecodedAudio> {
  /** The file's real length (the probe stored in the show may be stale). */
  probe(url: string): Promise<{ durationMs: number | null; error: string | null }>
  fetch(url: string, signal: AbortSignal): Promise<FetchedFile>
  decode(data: ArrayBuffer): Promise<B>
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  budget?: BufferBudget
}

interface Entry<B> {
  promise: Promise<B>
  holders: Set<string>
  /** Still probing, downloading or decoding: it holds a reservation and is never evicted or forgotten. */
  loading: boolean
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class AudioBufferCache<B extends DecodedAudio> {
  private readonly budget: BufferBudget
  private readonly entries = new Map<string, Entry<B>>()
  private readonly streamOnly = new Set<string>()

  constructor(private readonly deps: BufferCacheDeps<B>) {
    this.budget = deps.budget ?? new BufferBudget()
  }

  has(url: string): boolean {
    return this.entries.has(url)
  }

  /** The file was found too big to decode: stream it. */
  mustStream(url: string): boolean {
    return this.streamOnly.has(url)
  }

  /**
   * The decoded file, held for `holder` until `drop`. Rejects with TooBigToBuffer when the file
   * must be streamed: its real length, download size or decoded size is over budget, or there is
   * no room for it next to what is playing and loading.
   */
  get(url: string, holder: string, sampleRate: number): Promise<B> {
    let entry = this.entries.get(url)
    if (!entry) {
      const holders = new Set([holder])
      const created: Entry<B> = { promise: this.load(url, sampleRate, holders), holders, loading: true }
      entry = created
      this.entries.set(url, created)
      created.promise.then(
        () => {
          created.loading = false
          if (this.entries.get(url) === created && created.holders.size === 0) this.forget(url)
        },
        (err: unknown) => {
          created.loading = false
          // A failed load is not cached: the next attempt retries (or streams straight away).
          if (this.entries.get(url) !== created) return
          this.forget(url)
          if (err instanceof TooBigToBuffer && err.exceedsFileLimit) {
            if (this.streamOnly.size >= MAX_STREAM_ONLY) this.streamOnly.clear()
            this.streamOnly.add(url)
          }
        },
      )
    }
    entry.holders.add(holder)
    this.budget.touch(url)
    return entry.promise
  }

  drop(url: string, holder: string): void {
    const entry = this.entries.get(url)
    if (!entry) return
    entry.holders.delete(holder)
    // A file that is still loading keeps its reservation until the load settles (see `get`).
    if (entry.holders.size === 0 && !entry.loading) this.forget(url)
  }

  /** Drop every holder `gone` names. */
  dropHolders(gone: (url: string, holder: string) => boolean): void {
    for (const [url, entry] of [...this.entries]) {
      for (const h of [...entry.holders]) if (gone(url, h)) this.drop(url, h)
    }
  }

  urls(): string[] {
    return [...this.entries.keys()]
  }

  /** Bytes accounted for: decoded files plus the reservations of files still loading. */
  get usedBytes(): number {
    return this.budget.usedBytes
  }

  clear(): void {
    for (const url of [...this.entries.keys()]) this.forget(url)
  }

  private forget(url: string): void {
    this.entries.delete(url)
    this.budget.release(url)
  }

  private admit(url: string, bytes: number): boolean {
    return this.budget.admit(
      url,
      bytes,
      // Only finished files that nothing but the standby preload holds.
      (k) => {
        const e = this.entries.get(k)
        return e !== undefined && !e.loading && [...e.holders].every((h) => h.startsWith('preload:'))
      },
      (k) => {
        this.deps.log('info', 'evicting a preloaded audio file to stay within the decoded-audio budget')
        this.entries.delete(k)
      },
    )
  }

  private async load(url: string, sampleRate: number, holders: Set<string>): Promise<B> {
    const checkHolders = () => {
      if (this.entries.get(url)?.holders !== holders || holders.size === 0) throw new Error('Audio load was cancelled')
    }
    // 1. The file's real length (the stored probe may be stale).
    const probed = await this.deps.probe(url)
    checkHolders()
    const known = probed.error === null && probed.durationMs !== null ? probed.durationMs : null
    if (known !== null && !fitsPerFile(known, sampleRate)) {
      throw new TooBigToBuffer(`${Math.round(known / 1000)} s of audio would decode past the per-file budget`)
    }
    // 2. Room for it, before any of it is in memory. Unknown length: the most one file may take.
    const estimate = known === null ? this.budget.fileMax : decodedBytes(known, sampleRate)
    if (!this.admit(url, estimate)) {
      throw new TooBigToBuffer(`${Math.round(estimate / 1_048_576)} MiB decoded does not fit the decoded-audio budget next to what is playing and loading`, estimate > this.budget.fileMax)
    }
    // 3. Its download size.
    const abort = new AbortController()
    const timer = this.deps.setTimeout(() => abort.abort(), DOWNLOAD_TIMEOUT_MS)
    let data: ArrayBuffer
    try {
      const res = await this.deps.fetch(url, abort.signal)
      if (!res.ok) throw new Error(res.status === 404 ? 'Media file not found' : `Media file could not be read (HTTP ${res.status})`)
      // The local media protocol advertises the exact bounded range it streams.
      const lengthHeader = res.headers.get('content-length')
      const length = lengthHeader === null ? null : Number(lengthHeader)
      if (length === null || !Number.isSafeInteger(length) || length < 0) {
        abort.abort()
        throw new TooBigToBuffer('the file size is unknown')
      }
      if (length > COMPRESSED_FILE_MAX_BYTES) {
        abort.abort()
        throw new TooBigToBuffer(`the file is ${Math.round(length / 1_048_576)} MiB`)
      }
      data = await res.arrayBuffer()
    } finally {
      this.deps.clearTimeout(timer)
    }
    let buffer: B
    checkHolders()
    try {
      buffer = await this.deps.decode(data)
    } catch (err) {
      throw new Error(`Audio file could not be decoded: ${message(err)}`, { cause: err })
    }
    // 4. The decoded size, exactly, against the per-file and total budgets.
    checkHolders()
    const bytes = buffer.length * buffer.numberOfChannels * 4
    if (!this.admit(url, bytes)) throw new TooBigToBuffer(`${Math.round(bytes / 1_048_576)} MiB decoded does not fit the decoded-audio budget`, bytes > this.budget.fileMax)
    return buffer
  }
}
