// The show store: the single source of truth for the loaded show in main.

import { open, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createShow } from '../../shared/defaults'
import type { ShowChangeCause, ShowState } from '../../shared/ipc'
import { parseShow, parseShowJson, serializeShow, ShowFormatError } from '../../shared/load'
import { findProblems } from '../../shared/problems'
import type { Show } from '../../shared/schema'
import { writeFileAtomic } from './atomicWrite'
import { rebaseMediaPaths } from './paths'

/** Show files are small JSON; anything larger is refused before it is read. */
export const MAX_SHOW_FILE_BYTES = 16 * 1024 * 1024

/**
 * Read a show file's text, refusing anything that is not a regular file (a FIFO or device would block
 * or never end) or is larger than MAX_SHOW_FILE_BYTES, checked before reading and again on the open file.
 */
async function readShowFileText(filePath: string): Promise<string> {
  const check = (info: { isFile(): boolean; size: number }): void => {
    if (!info.isFile()) throw new Error(`Not a show file: "${filePath}" is not a regular file.`)
    if (info.size > MAX_SHOW_FILE_BYTES) {
      throw new Error(`Not a show file: "${filePath}" is ${(info.size / 1024 / 1024).toFixed(1)} MB; show files are at most ${MAX_SHOW_FILE_BYTES / 1024 / 1024} MB.`)
    }
  }
  check(await stat(filePath))
  const handle = await open(filePath, 'r')
  try {
    check(await handle.stat())
    // Bounded even if the file grows after the check.
    const buf = Buffer.alloc(MAX_SHOW_FILE_BYTES + 1)
    let length = 0
    for (;;) {
      const { bytesRead } = await handle.read(buf, length, buf.length - length, null)
      if (bytesRead === 0) break
      length += bytesRead
      if (length > MAX_SHOW_FILE_BYTES) throw new Error(`Not a show file: "${filePath}" is larger than ${MAX_SHOW_FILE_BYTES / 1024 / 1024} MB.`)
    }
    return buf.toString('utf8', 0, length)
  } finally {
    await handle.close()
  }
}

/**
 * The text to write for a show: the usual indented JSON, or compact JSON when the indented form would
 * be larger than Open accepts. Throws, before anything is written, when even that is too large: a
 * save must never replace a good file with one the app refuses to reopen.
 */
function showFileText(show: Show, json: string): string {
  if (Buffer.byteLength(json, 'utf8') <= MAX_SHOW_FILE_BYTES) return json
  const compact = JSON.stringify(show)
  const bytes = Buffer.byteLength(compact, 'utf8')
  if (bytes > MAX_SHOW_FILE_BYTES) throw new ShowTooLargeError(bytes)
  return bytes === MAX_SHOW_FILE_BYTES ? compact : compact + '\n'
}

/** The show is too large to save as a file the app could open again; nothing was written. */
export class ShowTooLargeError extends Error {
  override readonly name = 'ShowTooLargeError'
  constructor(readonly bytes: number) {
    super(
      `Not saved: the show would be ${(bytes / 1024 / 1024).toFixed(1)} MB on disk, and show files are at most ${MAX_SHOW_FILE_BYTES / 1024 / 1024} MB. ` +
        'The file on disk was left as it was. Remove some cues or scenes, then save again.',
    )
  }
}

/** A save was queued for a show that New or Open has since replaced; nothing was written. */
export class SaveSupersededError extends Error {
  override readonly name = 'SaveSupersededError'
  constructor() {
    super('Not saved: another show was opened or created before this save could run.')
  }
}

export type ReplaceOutcome = { ok: true } | { ok: false; error: string }

export interface ShowStoreEvents {
  /** The show object, its file path or its problems changed. */
  /** `moved` (saveAs only): the show file path before and after, so a window can re-point relative media paths. */
  changed: (state: ShowState, cause: ShowChangeCause, moved?: { from: string | null; to: string }) => void
  /** Only the dirty flag changed (e.g. after a save). Also emitted alongside `changed` when it flips. */
  dirty: (dirty: boolean) => void
}

type Listener<K extends keyof ShowStoreEvents> = ShowStoreEvents[K]

export interface ShowStoreOptions {
  /** Injectable for tests; defaults to the atomic temp-file + fsync + rename writer. */
  writeFile?: (path: string, data: string) => Promise<void>
}

/** A show read from disk and validated, not yet adopted (see ShowStore.load / adopt). */
export interface LoadedShow {
  show: Show
  filePath: string
  json: string
}

export class ShowStore {
  private show: Show
  /** Bumped whenever a different document is adopted (new / open), so an in-flight save can tell. */
  private generation = 0
  private readonly writeFile: (path: string, data: string) => Promise<void>
  private filePath: string | null = null
  private savedJson: string
  private currentJson: string
  private problems: ShowState['problems']
  private saving: Promise<unknown> = Promise.resolve()
  private readonly listeners: { [K in keyof ShowStoreEvents]: Set<Listener<K>> } = {
    changed: new Set(),
    dirty: new Set(),
  }

  constructor(initial: Show = createShow(), options: ShowStoreOptions = {}) {
    this.writeFile = options.writeFile ?? writeFileAtomic
    this.show = parseShow(initial)
    this.currentJson = serializeShow(this.show)
    this.savedJson = this.currentJson
    this.problems = findProblems(this.show)
  }

  on<K extends keyof ShowStoreEvents>(event: K, listener: Listener<K>): () => void {
    this.listeners[event].add(listener)
    return () => this.listeners[event].delete(listener)
  }

  get(): ShowState {
    return { show: this.show, filePath: this.filePath, dirty: this.isDirty(), problems: this.problems }
  }

  current(): Show {
    return this.show
  }

  path(): string | null {
    return this.filePath
  }

  isDirty(): boolean {
    return this.currentJson !== this.savedJson
  }

  newShow(name?: string): ShowState {
    const show = createShow(name)
    this.generation++
    this.set(show, null, serializeShow(show), undefined, 'new')
    return this.get()
  }

  /** Read and validate a show file without touching the current show. Throws on any failure. */
  async load(path: string): Promise<LoadedShow> {
    const filePath = resolve(path)
    const text = await readShowFileText(filePath)
    const show = parseShowJson(text)
    return { show, filePath, json: serializeShow(show) }
  }

  /** Make a loaded show the current one. `cause` is 'launch' for the show given on the command line. */
  adopt(loaded: LoadedShow, cause: 'open' | 'launch' = 'open'): ShowState {
    this.generation++
    this.set(loaded.show, loaded.filePath, loaded.json, undefined, cause)
    return this.get()
  }

  /** Load a show file and adopt it. On any failure the current show is left untouched and the error is thrown. */
  async open(path: string, cause: 'open' | 'launch' = 'open'): Promise<ShowState> {
    return this.adopt(await this.load(path), cause)
  }

  /**
   * Replace the show with an edited copy (the control window's working copy).
   * Validates and normalises; a bad payload is rejected and the current show is not touched.
   */
  replace(candidate: unknown): ReplaceOutcome {
    let show: Show
    try {
      show = parseShow(candidate)
    } catch (err) {
      if (err instanceof ShowFormatError) return { ok: false, error: err.message }
      throw err
    }
    const json = serializeShow(show)
    if (json === this.currentJson) return { ok: true }
    this.set(show, this.filePath, this.savedJson, json, 'replace')
    return { ok: true }
  }

  /** Save to the current file. Throws if the show is untitled. */
  async save(): Promise<string> {
    if (this.filePath === null) throw new Error('The show has not been saved yet; use Save As.')
    return this.writeTo(this.filePath, false)
  }

  /** Save to a new file, rewriting relative media paths so they still point at the same files. */
  async saveAs(path: string): Promise<string> {
    return this.writeTo(resolve(path), true)
  }

  private async writeTo(target: string, rebase: boolean): Promise<string> {
    // Everything about the save is decided when it is requested. A queued save that would run
    // after New or Open must not write the new show into the old file.
    const fromPath = this.filePath
    const before = this.show
    const generation = this.generation
    const run = async (): Promise<string> => {
      if (generation !== this.generation) throw new SaveSupersededError()
      const written = rebase ? rebaseMediaPaths(before, fromPath, target) : before
      const json = serializeShow(written)
      await this.writeFile(target, showFileText(written, json))
      // New or Open happened while writing: the file holds the old show. Do not give the new
      // document its path or mark it saved.
      if (generation !== this.generation) return target
      const wasDirty = this.isDirty()
      const pathChanged = target !== this.filePath
      if (this.show === before) {
        // Nothing was edited since the save was requested: what is on disk is now the show.
        this.show = written
        this.currentJson = json
      } else if (rebase) {
        // The show changed meanwhile (edits, or an earlier queued Save As that already re-pointed
        // it). Keep it, but re-point its media paths from where they are relative to now: the
        // store's current file, not the path captured when this save was requested.
        this.show = rebaseMediaPaths(this.show, this.filePath, target)
        this.currentJson = serializeShow(this.show)
      }
      const previousPath = this.filePath
      this.filePath = target
      this.savedJson = json
      this.problems = findProblems(this.show)
      if (pathChanged || written !== before) {
        if (rebase) this.emit('changed', this.get(), 'saveAs', { from: previousPath, to: target })
        else this.emit('changed', this.get(), 'save')
      }
      if (wasDirty !== this.isDirty()) this.emit('dirty', this.isDirty())
      return target
    }
    const next = this.saving.then(run, run)
    // The chain only serialises saves; the error itself reaches the caller through `next`.
    this.saving = next.catch(() => undefined)
    return next
  }

  private set(show: Show, filePath: string | null, savedJson: string, currentJson = savedJson, cause: ShowChangeCause): void {
    const wasDirty = this.isDirty()
    this.show = show
    this.filePath = filePath
    this.savedJson = savedJson
    this.currentJson = currentJson
    this.problems = findProblems(show)
    this.emit('changed', this.get(), cause)
    if (wasDirty !== this.isDirty()) this.emit('dirty', this.isDirty())
  }

  private emit<K extends keyof ShowStoreEvents>(event: K, ...args: Parameters<ShowStoreEvents[K]>): void {
    for (const l of this.listeners[event]) {
      try {
        ;(l as (...a: Parameters<ShowStoreEvents[K]>) => void)(...args)
      } catch (err) {
        console.error(`[show] ${event} listener threw:`, err)
      }
    }
  }
}
