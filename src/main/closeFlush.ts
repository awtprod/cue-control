// Before main decides whether closing needs Save / Don't Save / Cancel, it asks the control window
// to send its pending edits (`show.flushRequest`) and waits, bounded, for `show.flushed`. Electron
// emits the window's 'close' before the page's beforeunload, so without this an edit made a moment
// before closing could miss the unsaved-changes check. No Electron imports: unit tested.

export const CLOSE_FLUSH_TIMEOUT_MS = 1_000

export interface FlushAnswer {
  /** The control window holds edits main rejected (they cannot be saved). */
  unapplied: boolean
  /** No answer in time (window busy or gone): main decides on what it has. */
  timedOut: boolean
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
          resolve({ unapplied: false, timedOut: true })
        }, timeoutMs)
        pending.set(id, (a) => {
          clear(timer)
          resolve(a)
        })
        if (!deps.send(id)) {
          pending.delete(id)
          clear(timer)
          resolve({ unapplied: false, timedOut: true })
        }
      })
    },
    answer(requestId, unapplied) {
      const done = pending.get(requestId)
      if (!done) return
      pending.delete(requestId)
      done({ unapplied, timedOut: false })
    },
  }
}

/**
 * Whether closing has to ask the control window to flush first. Skipped when main's show is saved
 * and the window last reported nothing pending and nothing rejected (no round trip for a clean close).
 */
export function needsFlushBeforeClose(state: { dirty: boolean; renderer: { pending: boolean; unapplied: boolean } | null }): boolean {
  if (state.dirty) return true
  if (state.renderer === null) return true
  return state.renderer.pending || state.renderer.unapplied
}
