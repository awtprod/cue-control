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
import { findProblems, type ProblemContext, type ShowProblem } from '../../../shared/problems'
import { cuePath, type Show } from '../../../shared/schema'
import { remapMediaPaths } from '../model/edits'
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
  /** Save As could not translate the working copy to the new file's paths. */
  rebaseError: string | null
  /** Local edits main has not accepted yet. */
  pending: boolean
  /** Main rejected the working copy: what is on screen is not what is running. */
  blocked: boolean
  canUndo: boolean
  canRedo: boolean
}

export type FileAction = 'new' | 'open' | 'save'

interface MediaRebase {
  from: string | null
  to: string
  previousAck: Show
  map: NonNullable<SessionDeps['mapMediaPaths']>
  running: Promise<void> | null
  error: string | null
}

export interface SessionDeps {
  replace(show: Show): Promise<ReplaceResult>
  /** Main's media path rule (`show.mapMediaPaths`), used after Save As. */
  mapMediaPaths?: (paths: string[], from: string | null, to: string) => Promise<Record<string, string>>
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
  private readonly deps: Required<Omit<SessionDeps, 'mapMediaPaths'>> & Pick<SessionDeps, 'mapMediaPaths'>
  private timer: unknown = null
  /** The last show main accepted. */
  private acked: Show
  /** A replace sent before Save As may have landed using the old file's paths. */
  private needsReapply = false
  private inFlight = new Set<Promise<unknown>>()
  /** Re-pointing media paths after Save As (see onShowChanged). */
  private rebasing: MediaRebase | null = null
  private problemsFor: Show
  private problems: ShowProblem[]
  /** What the problems check knows beyond the show (the MIDI ports connected now). */
  private problemContext: ProblemContext = {}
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

  /** The problems check learns something beyond the show (MIDI ports came or went): check again. */
  /** What findProblems may know beyond the show. Merged: each source updates only its own fields. */
  setProblemContext(update: ProblemContext): void {
    const context = { ...this.problemContext, ...update }
    if (JSON.stringify(context) === JSON.stringify(this.problemContext)) return
    this.problemContext = context
    const s = this.store.get()
    this.problemsFor = s.show
    this.problems = findProblems(s.show, context)
    this.store.set({ ...s, problems: this.problems })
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
    return this.needsReapply || this.show !== this.acked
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
    return this.rebasing === null && !this.hasUnsent()
  }

  /**
   * Undo back to the last version main accepted (the rejected change and everything after it).
   * Returns true when the working copy is in step with main again.
   */
  undoToAccepted(): boolean {
    if (this.rebasing !== null) return false
    let h = this.store.get().history
    if (h.present === this.acked) return false
    const reachable = h.past.includes(this.acked)
    if (reachable) {
      while (h.present !== this.acked && canUndo(h)) h = undo(h)
    } else {
      h = createHistory(this.acked)
    }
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
  async flush({ retryMediaPaths = false }: { retryMediaPaths?: boolean } = {}): Promise<boolean> {
    const rebase = this.rebasing
    if (rebase !== null) {
      if (retryMediaPaths && rebase.running === null) this.runRebase(rebase)
      if (!(await this.settled())) return false
    }
    if (this.timer === null && this.hasUnsent() && this.inFlight.size === 0) {
      // Not accepted yet (a rejected edit): try once more.
      this.send()
    }
    while (true) {
      if (this.timer !== null) {
        this.deps.clearTimer(this.timer)
        this.timer = null
        this.send()
      }
      if (this.inFlight.size === 0) return this.inSync()
      await Promise.allSettled([...this.inFlight])
    }
  }

  /** Run a New / Open / Save action. `show.changed` events during it are treated accordingly. */
  async fileAction<T>(kind: FileAction, run: () => Promise<T>): Promise<T> {
    const document = this.generation
    const applied = await this.flush({ retryMediaPaths: kind === 'save' })
    if (kind === 'save') {
      if (this.generation !== document) throw new Error('The show changed before it could be saved.')
      if (!applied) throw new Error('The show on screen has not been applied. Check the red bar and try again.')
    }
    return run()
  }

  /**
   * `show.changed` from main, which says why (`cause`):
   * - `replace` (the echo of our own replace) and `save`: keep the working copy and history.
   * - `saveAs`: the show file moved, so relative media paths changed meaning. Every history entry
   *   (past, present, future) is re-pointed with main's own rule (`show.mapMediaPaths`).
   * - anything else (`new`, `open`, `launch`, or a cause this window does not know): an external
   *   change. The working copy and history are replaced by main's show.
   */
  onShowChanged(state: ShowState & { cause?: ShowChangeCause; moved?: { from: string | null; to: string } }): void {
    const cause = state.cause
    if (cause === 'replace' || cause === 'save') {
      this.patch({ filePath: state.filePath, mainDirty: state.dirty })
      return
    }
    if (cause === 'saveAs' && state.moved && this.deps.mapMediaPaths) {
      const rebase: MediaRebase = {
        from: this.rebasing === null ? state.moved.from : this.rebasing.from,
        to: state.moved.to,
        previousAck: this.rebasing?.previousAck ?? this.acked,
        map: this.deps.mapMediaPaths,
        running: null,
        error: null,
      }
      this.rebasing = rebase
      // The Save As snapshot already uses the new folder. Earlier replies carry old paths.
      this.acked = state.show
      this.acceptedSeq = this.sendSeq
      this.answeredSeq = this.sendSeq
      this.needsReapply ||= this.inFlight.size > 0
      this.patch({ filePath: state.filePath, mainDirty: state.dirty })
      this.runRebase(rebase)
      return
    }
    this.reset(state)
  }

  /** Wait for path mapping and report whether paths are safe to use. */
  async settled(): Promise<boolean> {
    while (this.rebasing?.running) await this.rebasing.running
    return this.rebasing === null
  }

  /**
   * Everything in this window's history is in the old show file's terms when the Save As event
   * arrives, including edits sent but not yet answered (main may even accept such a replace after
   * its own re-pointing). Ask main for its mapping of every path in the history, then apply it to
   * the history as it is when the answer arrives (edits made meanwhile derive from old-terms
   * entries too) and send the result, which also corrects main if a late replace landed.
   */
  private runRebase(rebase: MediaRebase): void {
    const collect = (h: History<Show>) => {
      const paths = new Set<string>()
      for (const v of [...h.past, h.present, ...h.future]) {
        for (const sc of v.scenes) {
          for (const c of sc.cues) {
            const p = cuePath(c)
            if (p !== null) paths.add(p)
          }
        }
        if (v.script !== null) paths.add(v.script.path)
      }
      return paths
    }
    const run = async () => {
      if (this.rebasing !== rebase) return
      const mapping = new Map<string, string>()
      // A second round covers paths that appeared while the first was answered.
      for (let round = 0; round < 3; round++) {
        const todo = [...collect(this.store.get().history)].filter((p) => !mapping.has(p))
        if (todo.length === 0) break
        const answer = await rebase.map(todo, rebase.from, rebase.to)
        if (this.rebasing !== rebase) return
        for (const p of todo) mapping.set(p, Object.hasOwn(answer, p) ? (answer[p] as string) : p)
      }
      const h = this.store.get().history
      if ([...collect(h)].some((p) => !mapping.has(p))) throw new Error('Media paths changed during the update.')
      for (const [from, to] of [...mapping]) if (from === to) mapping.delete(from)
      const acked = this.acked
      const next = mapHistory(h, (v) => {
        const mapped = mapping.size === 0 ? v : remapMediaPaths(v, mapping)
        // Keep Undo's existing history walk when the mapped entry matches main's saved snapshot.
        return v === rebase.previousAck && stableJson(mapped) === stableJson(acked) ? acked : mapped
      })
      this.rebasing = null
      this.setHistory(next, true)
    }
    rebase.running = Promise.resolve().then(run).catch((err: unknown) => {
      if (this.rebasing !== rebase) return
      rebase.error = err instanceof Error ? err.message : String(err)
      this.patch({})
    }).finally(() => {
      rebase.running = null
    })
  }

  onDirty(dirty: boolean): void {
    this.patch({ mainDirty: dirty })
  }

  /** Forget the working copy and history and adopt main's show. */
  reset(state: ShowState): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = null
    this.rebasing = null
    this.resets++
    // Answers still in flight belong to the previous document.
    this.answeredSeq = this.sendSeq
    this.acceptedSeq = this.sendSeq
    this.needsReapply = false
    this.acked = state.show
    this.problemsFor = state.show
    // Main's copy knows nothing of the MIDI ports connected here, nor of this computer's Spotify sign-in: check again when we do.
    this.problems = this.problemContext.midiOutputs != null || this.problemContext.spotify != null ? findProblems(state.show, this.problemContext) : state.problems
    this.store.set(this.derive(createHistory(state.show), { filePath: state.filePath, mainDirty: state.dirty, syncError: null }))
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
    if (this.rebasing !== null) return
    const show = this.show
    // An outstanding replacement can still move main away from the acknowledged snapshot.
    if (show === this.acked && !this.needsReapply && this.inFlight.size === 0) {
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
        this.needsReapply = false
      }
      if (seq > this.answeredSeq) {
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
      next.rebaseError !== s.rebaseError ||
      next.pending !== s.pending ||
      next.blocked !== s.blocked ||
      next.history !== s.history
    ) {
      this.store.set(next)
    }
  }

  private derive(history: History<Show>, meta: Pick<SessionState, 'filePath' | 'mainDirty' | 'syncError'>): SessionState {
    const show = history.present
    const rebaseError = this.rebasing?.error ?? null
    if (show !== this.problemsFor) {
      this.problemsFor = show
      this.problems = findProblems(show, this.problemContext)
    }
    return {
      history,
      show,
      ...meta,
      problems: this.problems,
      rebaseError,
      pending: this.rebasing !== null || this.needsReapply || show !== this.acked,
      blocked: rebaseError !== null || (meta.syncError !== null && (this.needsReapply || show !== this.acked)),
      canUndo: canUndo(history),
      canRedo: canRedo(history),
    }
  }
}
