// How much decoded audio the audio window may hold, in bytes (decoded PCM is 32-bit float per
// sample per channel, whatever the file's format).
//
// - One file may reserve at most BUFFER_FILE_MAX_BYTES (32 MiB).
// - All decoded files together stay under BUFFER_TOTAL_MAX_BYTES (256 MiB). When a new file would
//   not fit, files that only the standby preload holds are evicted, least recently used first;
//   files playing right now are never evicted.
// - A file is not even downloaded into memory when its compressed size exceeds
//   COMPRESSED_FILE_MAX_BYTES (16 MiB) or its real length (read from the file, not the stored
//   probe, which may be stale) could decode past the per-file budget. Before decode, use
//   Chromium's maximum channel count because the metadata probe only reports duration.
// Anything that does not fit is streamed instead (an <audio> element; a few MB whatever its length).

export const BUFFER_FILE_MAX_BYTES = 32 * 1024 * 1024
export const BUFFER_TOTAL_MAX_BYTES = 256 * 1024 * 1024
export const COMPRESSED_FILE_MAX_BYTES = 16 * 1024 * 1024
/** Chromium's Web Audio decoder supports no more than 32 channels. */
const MAX_DECODE_CHANNELS = 32

export function decodedBytes(durationMs: number, sampleRate: number, channels: number): number {
  return Math.ceil((Math.max(0, durationMs) / 1000) * sampleRate) * channels * 4
}

/** Conservative pre-decode estimate, including the metadata probe's rounding to milliseconds. */
export function estimateDecodedBytes(durationMs: number, sampleRate: number): number {
  return decodedBytes(durationMs + 1, sampleRate, MAX_DECODE_CHANNELS)
}

/** Whether a file of (estimated) `durationMs` may be decoded at all. Unknown length: stream. */
export function fitsPerFile(durationMs: number | null, sampleRate: number): boolean {
  return durationMs !== null && Number.isFinite(durationMs) && durationMs > 0 && estimateDecodedBytes(durationMs, sampleRate) <= BUFFER_FILE_MAX_BYTES
}

/** Thrown when a file must be streamed rather than decoded. */
export class TooBigToBuffer extends Error {
  constructor(message: string, readonly exceedsFileLimit = true) {
    super(message)
    this.name = 'TooBigToBuffer'
  }
}

export class BufferBudget {
  private readonly entries = new Map<string, { bytes: number; used: number }>()
  private clock = 0

  constructor(
    readonly fileMax = BUFFER_FILE_MAX_BYTES,
    readonly totalMax = BUFFER_TOTAL_MAX_BYTES,
  ) {}

  get usedBytes(): number {
    let n = 0
    for (const e of this.entries.values()) n += e.bytes
    return n
  }

  /**
   * Account for `bytes` under `key`, evicting entries `canEvict` allows (least recently used
   * first, through `evict`) when needed. Returns false (and changes nothing but evictions) when it
   * cannot fit.
   */
  admit(key: string, bytes: number, canEvict: (key: string) => boolean, evict: (key: string) => void): boolean {
    if (bytes > this.fileMax) return false
    this.entries.delete(key)
    if (this.usedBytes + bytes > this.totalMax) {
      const victims = [...this.entries].filter(([k]) => canEvict(k)).sort((a, b) => a[1].used - b[1].used)
      for (const [k] of victims) {
        if (this.usedBytes + bytes <= this.totalMax) break
        this.entries.delete(k)
        evict(k)
      }
    }
    if (this.usedBytes + bytes > this.totalMax) return false
    this.entries.set(key, { bytes, used: ++this.clock })
    return true
  }

  touch(key: string): void {
    const e = this.entries.get(key)
    if (e) e.used = ++this.clock
  }

  release(key: string): void {
    this.entries.delete(key)
  }
}
