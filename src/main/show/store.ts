// The show store: the single source of truth for the loaded show in main.

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createShow } from '../../shared/defaults'
import type { ShowState } from '../../shared/ipc'
import { parseShow, parseShowJson, serializeShow, ShowFormatError } from '../../shared/load'
import { findProblems } from '../../shared/problems'
import type { Show } from '../../shared/schema'
import { writeFileAtomic } from './atomicWrite'
import { rebaseMediaPaths } from './paths'

export type ReplaceOutcome = { ok: true } | { ok: false; error: string }

export interface ShowStoreEvents {
  /** The show object, its file path or its problems changed. */
  changed: (state: ShowState) => void
  /** Only the dirty flag changed (e.g. after a save). Also emitted alongside `changed` when it flips. */
  dirty: (dirty: boolean) => void
}

type Listener<K extends keyof ShowStoreEvents> = ShowStoreEvents[K]

export class ShowStore {
  private show: Show
  private filePath: string | null = null
  private savedJson: string
  private currentJson: string
  private problems: ShowState['problems']
  private saving: Promise<unknown> = Promise.resolve()
  private readonly listeners: { [K in keyof ShowStoreEvents]: Set<Listener<K>> } = {
    changed: new Set(),
    dirty: new Set(),
  }

  constructor(initial: Show = createShow()) {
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
    this.set(show, null, serializeShow(show))
    return this.get()
  }

  /** Load a show file. On any failure the current show is left untouched and the error is thrown. */
  async open(path: string): Promise<ShowState> {
    const abs = resolve(path)
    const text = await readFile(abs, 'utf8')
    const show = parseShowJson(text)
    this.set(show, abs, serializeShow(show))
    return this.get()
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
    this.set(show, this.filePath, this.savedJson, json)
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
    const run = async (): Promise<string> => {
      const fromPath = this.filePath
      const before = this.show
      const written = rebase ? rebaseMediaPaths(before, fromPath, target) : before
      const json = serializeShow(written)
      await writeFileAtomic(target, json)
      const wasDirty = this.isDirty()
      const pathChanged = target !== fromPath
      if (this.show === before) {
        // Nothing was edited while writing: what is on disk is now the show.
        this.show = written
        this.currentJson = json
      } else if (rebase) {
        // Edits arrived while writing. Keep them (they stay dirty), but re-point their media paths.
        this.show = rebaseMediaPaths(this.show, fromPath, target)
        this.currentJson = serializeShow(this.show)
      }
      this.filePath = target
      this.savedJson = json
      this.problems = findProblems(this.show)
      if (pathChanged || written !== before) this.emit('changed', this.get())
      if (wasDirty !== this.isDirty()) this.emit('dirty', this.isDirty())
      return target
    }
    const next = this.saving.then(run, run)
    // The chain only serialises saves; the error itself reaches the caller through `next`.
    this.saving = next.catch(() => undefined)
    return next
  }

  private set(show: Show, filePath: string | null, savedJson: string, currentJson = savedJson): void {
    const wasDirty = this.isDirty()
    this.show = show
    this.filePath = filePath
    this.savedJson = savedJson
    this.currentJson = currentJson
    this.problems = findProblems(show)
    this.emit('changed', this.get())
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
