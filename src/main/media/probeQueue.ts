// Probe requests from main to the audio window (`media.probe` / `media.probeResult`), made
// reliable. Electron-free; unit tested with a fake clock.
//
// - A probe asked for before the audio window exists or has loaded is queued, never dropped, and
//   sent as soon as the window is ready.
// - A probe that was sent to a window that then dies (crash, close, reload, hang) is sent again to
//   its replacement.
// - Each attempt bounds the wait for the window and gives the renderer a full response window
//   after dispatch. A timed-out attempt is retried once with a fresh request id.
// - A result is matched by request id and accepted once.

import type { MediaProbeRequest, SendRequest } from '../../shared/ipc'
import type { MediaKind } from '../../shared/schema'
import type { Logger } from '../context'

export type ProbeResult = Omit<SendRequest<'media.probeResult'>, 'requestId'>

/** One attempt: the audio window's own element timeout (src/renderer/audio/probe.ts) is shorter. */
export const PROBE_ATTEMPT_MS = 8_000
/** Attempts per probe (the first plus one retry on timeout). */
export const PROBE_ATTEMPTS = 2

export interface ProbeClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

interface Pending {
  url: string
  kind: MediaKind
  requestId: string
  attempt: number
  timer: unknown
  /** Sent to the current window and not answered yet. */
  sent: boolean
  /** This attempt's response timer is running, even if the original window has been lost. */
  awaitingResponse: boolean
  resolve: (r: ProbeResult) => void
}

const nothing = (error: string): ProbeResult => ({ durationMs: null, width: null, height: null, error })

export class ProbeQueue {
  private readonly pending = new Map<string, Pending>()
  private send: ((req: MediaProbeRequest) => void) | null = null
  private seq = 0
  private disposed = false

  constructor(
    private readonly clock: ProbeClock,
    private readonly log: Logger,
    private readonly attemptMs = PROBE_ATTEMPT_MS,
    private readonly attempts = PROBE_ATTEMPTS,
  ) {}

  /** Probe `url`; never rejects, resolves within attempts x 2 x attemptMs. */
  probe(url: string, kind: MediaKind): Promise<ProbeResult> {
    if (this.disposed) return Promise.resolve(nothing('Shutting down'))
    return new Promise<ProbeResult>((resolve) => {
      const p: Pending = { url, kind, requestId: '', attempt: 0, timer: null, sent: false, awaitingResponse: false, resolve }
      this.startAttempt(p)
    })
  }

  /** The audio window is ready: everything queued goes out now. */
  ready(send: (req: MediaProbeRequest) => void): void {
    this.send = send
    for (const p of [...this.pending.values()]) if (!p.sent) this.dispatch(p)
  }

  /** The audio window is gone or reloading: hold new probes, and resend what it never answered. */
  windowLost(): void {
    this.send = null
    for (const p of this.pending.values()) p.sent = false
  }

  onResult(result: SendRequest<'media.probeResult'>): void {
    const { requestId, ...rest } = result
    const p = this.pending.get(requestId)
    if (!p) return // late answer to a timed-out attempt, or a duplicate
    this.settle(p, rest)
  }

  /** Probes not answered yet (diagnostics and tests). */
  size(): number {
    return this.pending.size
  }

  dispose(): void {
    this.disposed = true
    for (const p of [...this.pending.values()]) this.settle(p, nothing('Shutting down'))
    this.send = null
  }

  private startAttempt(p: Pending): void {
    p.attempt++
    p.requestId = `probe-${++this.seq}`
    p.sent = false
    p.awaitingResponse = false
    this.pending.set(p.requestId, p)
    p.timer = this.clock.setTimeout(() => this.onTimeout(p), this.attemptMs)
    if (this.send !== null) this.dispatch(p)
  }

  private onTimeout(p: Pending): void {
    if (this.pending.get(p.requestId) !== p) return
    this.pending.delete(p.requestId)
    p.timer = null
    if (p.attempt < this.attempts) {
      this.log.warn(`probing timed out after ${this.attemptMs} ms (attempt ${p.attempt} of ${this.attempts}); retrying`)
      this.startAttempt(p)
      return
    }
    p.resolve(nothing(`Probing timed out (${this.attempts} attempts of ${this.attemptMs} ms)`))
  }

  private dispatch(p: Pending): void {
    const send = this.send
    if (send === null) return
    p.sent = true
    try {
      send({ requestId: p.requestId, url: p.url, kind: p.kind })
    } catch (err) {
      // The window went away under us: keep it queued for the next one.
      p.sent = false
      this.log.warn('could not send a probe to the audio window; it will be sent when the window is back', err)
      return
    }
    if (!p.awaitingResponse && this.pending.get(p.requestId) === p) {
      p.awaitingResponse = true
      if (p.timer !== null) this.clock.clearTimeout(p.timer)
      p.timer = this.clock.setTimeout(() => this.onTimeout(p), this.attemptMs)
    }
  }

  private settle(p: Pending, result: ProbeResult): void {
    if (this.pending.get(p.requestId) === p) this.pending.delete(p.requestId)
    if (p.timer !== null) this.clock.clearTimeout(p.timer)
    p.timer = null
    p.resolve(result)
  }
}
