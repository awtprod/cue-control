// The control window's working copy of the show (DESIGN.md section 6, "Editing model").
//
// Edits apply locally at once (with undo/redo) and reach main through a debounced `show.replace`.
// `flush()` sends anything pending and waits for main, so GO and fire act on what the operator sees.
//
// Main echoes every accepted replace as `show.changed`. Those echoes must not reset the working
// copy, while New / Open (a different document) must reset it and its history. The session knows
// which file action it started, so it can tell them apart without a change to the IPC contract.

import type { ReplaceResult, ShowState } from '../../../shared/ipc'
import { findProblems, type ShowProblem } from '../../../shared/problems'
import type { Show } from '../../../shared/schema'
import { canRedo, canUndo, commit, createHistory, redo, undo, type History } from '../model/history'
import { createStore, type Store } from './store'

export const REPLACE_DEBOUNCE_MS = 120

export interface SessionState {
  history: History<Show>
  show: Show
  filePath: string | null
  /** Main's "unsaved changes" flag. */
  mainDirty: boolean
  problems: ShowProblem[]
  /** Last `show.replace` failure, cleared by the next accepted one. */
  syncError: string | null
  /** Local edits main has not accepted yet. */
  pending: boolean
  canUndo: boolean
  canRedo: boolean
}

export type FileAction = 'new' | 'open' | 'save'

export interface SessionDeps {
  replace(show: Show): Promise<ReplaceResult>
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  now?: () => number
  debounceMs?: number
}

/** JSON with sorted keys, so two equal shows compare equal whatever their key order. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v
    const o = v as Record<string, unknown>
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]))
  })
}

export class ShowSession {
  readonly store: Store<SessionState>
  private readonly deps: Required<SessionDeps>
  private timer: unknown = null
  /** The last show main accepted. */
  private acked: Show
  private inFlight = new Set<Promise<unknown>>()
  private activeFileAction: FileAction | null = null
  private problemsFor: Show
  private problems: ShowProblem[]
  private resets = 0

  constructor(initial: ShowState, deps: SessionDeps) {
    this.deps = {
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
      debounceMs: REPLACE_DEBOUNCE_MS,
      ...deps,
    }
    this.acked = initial.show
    this.problemsFor = initial.show
    this.problems = initial.problems
    const history = createHistory(initial.show)
    this.store = createStore<SessionState>(this.derive(history, { filePath: initial.filePath, mainDirty: initial.dirty, syncError: null }))
  }

  /** Bumped every time the working copy is replaced by main's (New, Open, external change). */
  get generation(): number {
    return this.resets
  }

  get show(): Show {
    return this.store.get().show
  }

  /** True when there are edits main has not accepted yet (sent or not). */
  hasUnsent(): boolean {
    return this.show !== this.acked
  }

  /**
   * Apply an edit. Edits with a `key` (fader and handle drags) merge into one undo step and reach
   * main debounced; one-off edits are sent at once, so closing the window right after typing a
   * value cannot outrun them.
   */
  edit(fn: (show: Show) => Show, key?: string): boolean {
    const s = this.store.get()
    const next = fn(s.show)
    if (next === s.show) return false
    this.setHistory(commit(s.history, next, { key: key ?? null, now: this.deps.now() }), key === undefined)
    return true
  }

  undo(): boolean {
    const h = this.store.get().history
    if (!canUndo(h)) return false
    this.setHistory(undo(h), true)
    return true
  }

  redo(): boolean {
    const h = this.store.get().history
    if (!canRedo(h)) return false
    this.setHistory(redo(h), true)
    return true
  }

  /** Send pending edits now and wait until main has answered every replace in flight. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer)
      this.timer = null
      this.send()
    } else if (this.hasUnsent() && this.inFlight.size === 0) {
      // A rejected edit: try once more, so the engine is not left behind silently.
      this.send()
    }
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight])
  }

  /** Run a New / Open / Save action. `show.changed` events during it are treated accordingly. */
  async fileAction<T>(kind: FileAction, run: () => Promise<T>): Promise<T> {
    await this.flush()
    this.activeFileAction = kind
    try {
      return await run()
    } finally {
      this.activeFileAction = null
    }
  }

  /** `show.changed` from main. */
  onShowChanged(state: ShowState): void {
    const present = this.show
    const otherDocument = state.show.id !== present.id
    if (otherDocument || this.activeFileAction === 'new' || this.activeFileAction === 'open') {
      this.reset(state)
      return
    }
    if (this.activeFileAction === 'save' && !this.hasUnsent() && stableJson(state.show) !== stableJson(present)) {
      // Save As into another folder rewrote relative media paths: adopt main's copy.
      this.reset(state)
      return
    }
    // The echo of our own replace (or a save that changed only the path).
    this.patch({ filePath: state.filePath, mainDirty: state.dirty })
  }

  onDirty(dirty: boolean): void {
    this.patch({ mainDirty: dirty })
  }

  /** Forget the working copy and history and adopt main's show. */
  reset(state: ShowState): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = null
    this.resets++
    this.acked = state.show
    this.problemsFor = state.show
    this.problems = state.problems
    this.store.set(this.derive(createHistory(state.show), { filePath: state.filePath, mainDirty: state.dirty, syncError: null }))
  }

  dismissSyncError(): void {
    this.patch({ syncError: null })
  }

  private setHistory(history: History<Show>, immediate = false): void {
    const s = this.store.get()
    this.store.set(this.derive(history, { filePath: s.filePath, mainDirty: s.mainDirty, syncError: s.syncError }))
    if (immediate) {
      if (this.timer !== null) this.deps.clearTimer(this.timer)
      this.timer = null
      this.send()
    } else {
      this.schedule()
    }
  }

  private schedule(): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = this.deps.setTimer(() => {
      this.timer = null
      this.send()
    }, this.deps.debounceMs)
  }

  private send(): void {
    const show = this.show
    if (show === this.acked) {
      this.patch({})
      return
    }
    const p: Promise<void> = this.deps.replace(show).then(
      (result) => {
        if (result.ok) {
          this.acked = show
          this.patch({ syncError: null })
        } else {
          this.patch({ syncError: result.error })
        }
      },
      (err: unknown) => this.patch({ syncError: err instanceof Error ? err.message : String(err) }),
    )
    this.inFlight.add(p)
    void p.finally(() => {
      this.inFlight.delete(p)
      this.patch({})
    })
  }

  private patch(fields: Partial<Pick<SessionState, 'filePath' | 'mainDirty' | 'syncError'>>): void {
    const s = this.store.get()
    const next = this.derive(s.history, {
      filePath: fields.filePath !== undefined ? fields.filePath : s.filePath,
      mainDirty: fields.mainDirty ?? s.mainDirty,
      syncError: fields.syncError !== undefined ? fields.syncError : s.syncError,
    })
    if (
      next.filePath !== s.filePath ||
      next.mainDirty !== s.mainDirty ||
      next.syncError !== s.syncError ||
      next.pending !== s.pending ||
      next.history !== s.history
    ) {
      this.store.set(next)
    }
  }

  private derive(history: History<Show>, meta: Pick<SessionState, 'filePath' | 'mainDirty' | 'syncError'>): SessionState {
    const show = history.present
    if (show !== this.problemsFor) {
      this.problemsFor = show
      this.problems = findProblems(show)
    }
    return {
      history,
      show,
      ...meta,
      problems: this.problems,
      pending: show !== this.acked,
      canUndo: canUndo(history),
      canRedo: canRedo(history),
    }
  }
}
