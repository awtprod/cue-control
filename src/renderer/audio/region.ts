// Trim and loop of a media element's playback (the region [inMs, outMs)), shared by streamed
// audio and video layers. Pure decisions plus one small driver for streamed audio, so the logic is
// unit tested with a fake element and a fake clock.

import { regionEndMs } from './envelope'

export interface RegionCue {
  inMs: number
  outMs: number | null
  loop: boolean
}

export type RegionAction = 'continue' | 'loop' | 'end'

/** An untrimmed loop can use the element's own `loop` (seamless); a trimmed one is looped by us. */
export function usesNativeLoop(cue: RegionCue): boolean {
  return cue.loop && cue.inMs === 0 && cue.outMs === null
}

/**
 * What to do at playback position `positionMs`: keep going, jump back to the in point, or stop.
 * `marginMs` is how early to act before the out point (a frame for video, a timer slack for audio).
 */
export function regionAction(positionMs: number, cue: RegionCue, mediaMs: number | null, marginMs: number): RegionAction {
  if (cue.outMs === null) return 'continue' // the file's own end ('ended') handles it
  const end = regionEndMs(cue.inMs, cue.outMs, mediaMs)
  if (end === null || positionMs < end - marginMs) return 'continue'
  return cue.loop && end > cue.inMs ? 'loop' : 'end'
}

/** The element fired `ended` (its file ran out): a looping cue always starts over, never ends. */
export function onFileEnded(cue: RegionCue): 'restart' | 'end' {
  return cue.loop ? 'restart' : 'end'
}

export interface ElementLike {
  currentTime: number
  readonly duration: number
  loop: boolean
  play(): Promise<void>
  addEventListener(type: 'ended', fn: () => void): void
  removeEventListener(type: 'ended', fn: () => void): void
}

export interface RegionDeps {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** The region (or the file) ended for a non-looping cue. Called at most once. */
  onEnd(): void
  onError(message: string): void
}

/** Slack for the out-point timer (it re-arms itself against the element clock). */
const AUDIO_MARGIN_MS = 12

/** Drives trim and loop of a streamed <audio> element. */
export class StreamRegion {
  loops = 0
  private timer: unknown = null
  private stopped = false

  constructor(
    private readonly el: ElementLike,
    private readonly cue: RegionCue,
    private readonly deps: RegionDeps,
  ) {}

  start(): void {
    this.el.loop = usesNativeLoop(this.cue)
    this.el.addEventListener('ended', this.onEnded)
    this.check()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.deps.clearTimeout(this.timer)
    this.timer = null
    this.el.removeEventListener('ended', this.onEnded)
  }

  private readonly onEnded = () => {
    if (this.stopped) return
    if (onFileEnded(this.cue) === 'end') {
      this.finish()
      return
    }
    this.restart()
  }

  private restart(): void {
    this.loops++
    this.el.currentTime = this.cue.inMs / 1000
    this.el.play().catch((err: unknown) => {
      if (!this.stopped) {
        this.stop()
        this.deps.onError(`Could not loop the audio file: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  }

  private finish(): void {
    this.stop()
    this.deps.onEnd()
  }

  private check(): void {
    this.timer = null
    if (this.stopped || this.cue.outMs === null) return
    const mediaMs = Number.isFinite(this.el.duration) ? this.el.duration * 1000 : null
    const pos = this.el.currentTime * 1000
    const action = regionAction(pos, this.cue, mediaMs, AUDIO_MARGIN_MS)
    if (action === 'end') {
      this.finish()
      return
    }
    if (action === 'loop') {
      this.loops++
      this.el.currentTime = this.cue.inMs / 1000
    }
    const end = regionEndMs(this.cue.inMs, this.cue.outMs, mediaMs) ?? pos
    const left = end - this.el.currentTime * 1000
    this.timer = this.deps.setTimeout(() => this.check(), Math.max(4, Math.min(250, left - 8)))
  }
}
