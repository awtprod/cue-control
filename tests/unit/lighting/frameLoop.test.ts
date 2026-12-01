import { describe, expect, it } from 'vitest'
import { FRAME_PERIOD_MS, startFrameLoop } from '../../../src/main/lighting/frameLoop'
import type { Timers } from '../../../src/main/lighting/outputManager'
import { testLogger } from './helpers'

/** Timers that always fire late, like a busy event loop: each timeout runs `lateBy(n)` ms after it was due. */
class LateTimers implements Timers {
  t = 0
  private queue: Array<{ at: number; fn: () => void; id: number }> = []
  private id = 0
  constructor(private readonly lateBy: (n: number) => number) {}
  now(): number {
    return this.t
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.id
    this.queue.push({ at: this.t + ms + this.lateBy(id), fn, id })
    return id
  }
  clearTimeout(h: unknown): void {
    this.queue = this.queue.filter((q) => q.id !== h)
  }
  runUntil(end: number): void {
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at)
      const next = this.queue[0]
      if (!next || next.at > end) break
      this.queue.shift()
      this.t = Math.max(this.t, next.at)
      next.fn()
    }
    this.t = end
  }
}

describe('frame loop', () => {
  it('runs at 40 Hz without drifting even when every timer fires late', () => {
    const timers = new LateTimers((n) => 1 + (n % 3)) // 1..3 ms late, always
    const frames: number[] = []
    const loop = startFrameLoop((now) => frames.push(now), timers, testLogger())
    timers.runUntil(10_000)
    loop.stop()
    expect(FRAME_PERIOD_MS).toBe(25)
    expect(frames.length).toBeGreaterThanOrEqual(399)
    expect(frames.length).toBeLessThanOrEqual(401)
    // Frame n stays within a few ms of n * 25: lateness does not accumulate.
    frames.forEach((t, n) => expect(t - n * 25).toBeLessThanOrEqual(4))
  })

  it('a stall skips the missed frames instead of bursting, then realigns', () => {
    const timers = new LateTimers(() => 0)
    const frames: number[] = []
    const loop = startFrameLoop((now) => {
      frames.push(now)
      if (frames.length === 10) timers.t += 180 // a 180 ms stall inside one frame
    }, timers, testLogger())
    timers.runUntil(1_000)
    loop.stop()
    const gaps = frames.slice(1).map((t, i) => t - (frames[i] as number))
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5) // no back-to-back catch-up frames
    expect(frames.every((t) => t % 25 === 0)).toBe(true) // still on the 25 ms grid
    expect(frames.length).toBeLessThan(41)
  })

  it('a throwing frame is logged and the loop keeps going; stop() ends it', () => {
    const timers = new LateTimers(() => 0)
    const log = testLogger()
    let n = 0
    const loop = startFrameLoop(() => {
      n++
      if (n % 2 === 0) throw new Error('bad frame')
    }, timers, log)
    timers.runUntil(1_000)
    expect(n).toBe(41)
    expect(log.lines.filter((l) => l.level === 'error')).toHaveLength(1) // throttled
    loop.stop()
    timers.runUntil(2_000)
    expect(n).toBe(41)
  })
})
