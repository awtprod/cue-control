// Runs envelope segments on an AudioParam, entirely on the audio thread: each fade becomes
// piecewise-linear automation sampled from its curve. No JS loop ever touches the gain.
// A new segment cancels what is scheduled and starts from the level reached at that instant,
// so a fade-out during a fade-in (or a second fade-out) continues without a jump.

import { durationMs, levelAt, samplePoints, type Segment } from './envelope'

export interface ParamLike {
  value: number
  setValueAtTime(value: number, time: number): unknown
  linearRampToValueAtTime(value: number, time: number): unknown
  cancelScheduledValues(time: number): unknown
  cancelAndHoldAtTime?: (time: number) => unknown
}

export class GainEnvelope {
  private seg: Segment = { kind: 'hold', level: 0 }
  private startS = 0

  constructor(
    private readonly param: ParamLike,
    private readonly now: () => number,
  ) {
    param.value = 0
  }

  /** Current envelope level (from the schedule, not from the param, so it is exact). */
  level(): number {
    return levelAt(this.seg, (this.now() - this.startS) * 1000)
  }

  /** When the current segment is over, in the param's clock (seconds). */
  endsAt(): number {
    return this.startS + durationMs(this.seg) / 1000
  }

  run(seg: Segment): void {
    const t = this.now()
    if (typeof this.param.cancelAndHoldAtTime === 'function') this.param.cancelAndHoldAtTime(t)
    else this.param.cancelScheduledValues(t)
    const points = samplePoints(seg)
    const first = points[0]
    this.param.setValueAtTime(first?.v ?? 0, t)
    for (const p of points.slice(1)) this.param.linearRampToValueAtTime(p.v, t + p.t / 1000)
    this.seg = seg
    this.startS = t
  }

  /** Freeze at the current level. Returns it. */
  hold(): number {
    const level = this.level()
    this.run({ kind: 'hold', level })
    return level
  }
}
