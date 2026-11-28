// The control window's working copy of the show (DESIGN.md section 6, "Editing model").
//
// Edits apply locally at once (with undo/redo) and reach main through a debounced `show.replace`.
// `flush()` sends anything pending and waits for main, so GO and fire act on what the operator sees.
//
// Replaces are numbered; only the answer to the newest one sent so far moves the acknowledged
// state, so replies arriving out of order cannot leave the window stuck on an older show. When main
// rejects a replace, nothing after it is applied either (every replace carries the whole show), so
// `flush()` reports false and the controller refuses GO, fire, standby and Save until the working
// copy is accepted again.
//
// Main echoes every accepted replace as `show.changed` with `cause: 'replace'`. Those echoes must not
// reset the working copy, while New / Open (a different document) must reset it and its history.

import type { ReplaceResult, ShowChangeCause, ShowState } from '../../../shared/ipc'
import { findProblems, type ShowProblem } from '../../../shared/problems'
import type { Show } from '../../../shared/schema'
import { mediaPathMap, remapMediaPaths } from '../model/edits'
import { canRedo, canUndo, commit, createHistory, mapHistory, redo, undo, type History } from '../model/history'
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
  /** Main rejected the working copy: what is on screen is not what is running. */
  blocked: boolean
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
  private sendSeq = 0
  private answeredSeq = 0
  private acceptedSeq = 0
  private gesture: string | null = null
  private gestureSeq = 0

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
    if (this.gesture !== null) {
      // Inside a pointer gesture every edit is one undo step, however long the drag takes.
      this.setHistory(commit(s.history, next, { key: this.gesture, merge: true, now: this.deps.now() }), false)
      return true
    }
    this.setHistory(commit(s.history, next, { key: key ?? null, now: this.deps.now() }), key === undefined)
    return true
  }

  /** A pointer gesture (drag) starts: its edits become one undo step until `endGesture`. */
  beginGesture(): void {
    this.gesture = `gesture:${++this.gestureSeq}`
  }

  endGesture(): void {
    if (this.gesture === null) return
    this.gesture = null
    // A later edit must start a new undo step, even with the same key.
    const s = this.store.get()
    this.store.set({ ...s, history: { ...s.history, lastKey: null } })
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer)
      this.timer = null
      this.send()
    }
  }

  /** True when main runs exactly the show on screen. */
  inSync(): boolean {
    return this.show === this.acked
  }

  /**
   * Undo back to the last version main accepted (the rejected change and everything after it).
   * Returns true when the working copy is in step with main again.
   */
  undoToAccepted(): boolean {
    let h = this.store.get().history
    const reachable = h.past.includes(this.acked)
    if (reachable) {
      while (h.present !== this.acked && canUndo(h)) h = undo(h)
    } else if (canUndo(h)) {
      h = undo(h)
    }
    if (h === this.store.get().history) return false
    this.setHistory(h, true)
    if (this.inSync()) this.patch({ syncError: null })
    return this.inSync()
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

  /**
   * Send pending edits now and wait until main has answered every replace in flight.
   * Resolves true only when main runs exactly the show on screen.
   */
  async flush(): Promise<boolean> {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer)
      this.timer = null
      this.send()
    } else if (this.hasUnsent() && this.inFlight.size === 0) {
      // Not accepted yet (a rejected edit): try once more.
      this.send()
    }
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight])
    return this.inSync()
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

  /**
   * `show.changed` from main. Main says why (`cause`): the echo of our own replace changes only the
   * file path and dirty flag; New, Open and launch replace the working copy and its history; a save
   * that re-pointed media paths is adopted into the present and the history. Without a cause (an
   * older main) the session falls back to the file action it started itself.
   */
  onShowChanged(state: ShowState & { cause?: ShowChangeCause }): void {
    const present = this.show
    const cause = state.cause ?? this.guessCause(state)
    if (cause === 'new' || cause === 'open' || cause === 'launch' || state.show.id !== present.id) {
      this.reset(state)
      return
    }
    if ((cause === 'save' || cause === 'saveAs') && !this.hasUnsent() && stableJson(state.show) !== stableJson(present)) {
      // Save As into another folder rewrote media paths. Adopt the new paths everywhere (the
      // present and the undo history) so undo, redo and the selection survive the save.
      const map = mediaPathMap(present, state.show)
      const remapped = map === null ? null : remapMediaPaths(present, map)
      if (map === null || remapped === null || stableJson(remapped) !== stableJson(state.show)) {
        this.reset(state)
        return
      }
      const history = mapHistory(this.store.get().history, (v) => (v === present ? remapped : remapMediaPaths(v, map)))
      this.acked = remapped
      this.store.set(this.derive(history, { filePath: state.filePath, mainDirty: state.dirty, syncError: null }))
      return
    }
    // The echo of our own replace (or a save that changed only the path).
    this.patch({ filePath: state.filePath, mainDirty: state.dirty })
  }

  /** Fallback for a main that does not send `cause`. */
  private guessCause(state: ShowState): ShowChangeCause {
    if (state.show.id !== this.show.id) return 'open'
    if (this.activeFileAction === 'new' || this.activeFileAction === 'open') return this.activeFileAction
    if (this.activeFileAction === 'save') return 'saveAs'
    return 'replace'
  }

  onDirty(dirty: boolean): void {
    this.patch({ mainDirty: dirty })
  }

  /** Forget the working copy and history and adopt main's show. */
  reset(state: ShowState): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = null
    this.resets++
    // Answers still in flight belong to the previous document.
    this.answeredSeq = this.sendSeq
    this.acceptedSeq = this.sendSeq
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
    const seq = ++this.sendSeq
    // Main handles replaces in order and a rejected one leaves its show untouched, so main runs
    // the show of the highest-numbered accepted replace; the newest answer says whether it failed.
    // Answers can arrive in any order, so each one only moves state forward.
    const answer = (ok: boolean, error: string | null) => {
      if (ok && seq > this.acceptedSeq) {
        this.acceptedSeq = seq
        this.acked = show
      }
      if (seq >= this.answeredSeq) {
        this.answeredSeq = seq
        this.patch({ syncError: ok ? null : error })
      } else {
        this.patch({})
      }
    }
    const p: Promise<void> = this.deps.replace(show).then(
      (result) => answer(result.ok, result.ok ? null : result.error),
      (err: unknown) => answer(false, err instanceof Error ? err.message : String(err)),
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
      next.blocked !== s.blocked ||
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
      blocked: meta.syncError !== null && show !== this.acked,
      canUndo: canUndo(history),
      canRedo: canRedo(history),
    }
  }
}
