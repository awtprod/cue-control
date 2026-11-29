// Before main decides whether closing needs Save / Don't Save / Cancel, it asks the control window
// to send its pending edits (`show.flushRequest`) and waits, bounded, for `show.flushed`. Electron
// emits the window's 'close' before the page's beforeunload, so without this an edit made a moment
// before closing could miss the unsaved-changes check. A show file opened from the OS replaces the
// show from outside the window too, so it asks the same way. No Electron imports: unit tested.

export const CLOSE_FLUSH_TIMEOUT_MS = 1_000

export interface FlushAnswer {
  /** The control window holds edits main rejected (they cannot be saved). */
  unapplied: boolean
  /** No answer in time (window busy or gone): see {@link editsAfterFlush} for what main may then assume. */
  timedOut: boolean
  /** The request reached a live window. False when it was already gone: nothing can be recovered from it. */
  sent: boolean
}

/** What the control window last reported (`show.pending`); null when it has never reported. */
export type RendererEdits = { pending: boolean; unapplied: boolean } | null

/**
 * What main may assume about the control window's edits after asking for a flush:
 * - 'in-sync': main's show is what the window shows (or the window is gone and holds nothing).
 * - 'unapplied': the window holds edits main rejected; they cannot be saved.
 * - 'unconfirmed': the window said it held edits and then did not answer in time. They may never
 *   have reached main, so nothing may drop them without the operator saying so.
 */
export type EditsVerdict = 'in-sync' | 'unapplied' | 'unconfirmed'

/** `renderer` is the window's latest report when the answer (or the timeout) arrived. */
export function editsAfterFlush(answer: FlushAnswer, renderer: RendererEdits): EditsVerdict {
  if (!answer.timedOut) return answer.unapplied ? 'unapplied' : 'in-sync'
  if (!answer.sent || renderer === null) return 'in-sync'
  return renderer.pending || renderer.unapplied ? 'unconfirmed' : 'in-sync'
}

/**
 * Before the current show is closed or replaced from outside the control window (closing it, a show
 * file opened from the OS): have the window send its pending edits, and say what became of them.
 */
export async function settleEdits(deps: { dirty: () => boolean; renderer: () => RendererEdits; request: () => Promise<FlushAnswer> }): Promise<EditsVerdict> {
  if (!needsFlushBeforeClose({ dirty: deps.dirty(), renderer: deps.renderer() })) return 'in-sync'
  return editsAfterFlush(await deps.request(), deps.renderer())
}

export interface FlushRequesterDeps {
  /** Send the request to the control window; false when it cannot be sent (window gone). */
  send(requestId: number): boolean
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  timeoutMs?: number
}

export interface FlushRequester {
  request(): Promise<FlushAnswer>
  /** The control window's `show.flushed`. Unknown or late ids are ignored. */
  answer(requestId: number, unapplied: boolean): void
}

export function createFlushRequester(deps: FlushRequesterDeps): FlushRequester {
  const set = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const clear = deps.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const timeoutMs = deps.timeoutMs ?? CLOSE_FLUSH_TIMEOUT_MS
  const pending = new Map<number, (a: FlushAnswer) => void>()
  let seq = 0
  return {
    request() {
      const id = ++seq
      return new Promise<FlushAnswer>((resolve) => {
        const timer = set(() => {
          pending.delete(id)
          resolve({ unapplied: false, timedOut: true, sent: true })
        }, timeoutMs)
        pending.set(id, (a) => {
          clear(timer)
          resolve(a)
        })
        if (!deps.send(id)) {
          pending.delete(id)
          clear(timer)
          resolve({ unapplied: false, timedOut: true, sent: false })
        }
      })
    },
    answer(requestId, unapplied) {
      const done = pending.get(requestId)
      if (!done) return
      pending.delete(requestId)
      done({ unapplied, timedOut: false, sent: true })
    },
  }
}

/**
 * Whether closing has to ask the control window to flush first. Skipped when main's show is saved
 * and the window last reported nothing pending and nothing rejected (no round trip for a clean close).
 */
export function needsFlushBeforeClose(state: { dirty: boolean; renderer: RendererEdits }): boolean {
  if (state.dirty) return true
  if (state.renderer === null) return true
  return state.renderer.pending || state.renderer.unapplied
}
