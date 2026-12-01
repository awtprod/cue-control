// A fixed-rate loop that does not drift: frame n is due at start + n * period, and each timer is
// set for the time left until the next due frame. A stall (a long GC, a blocked event loop) does
// not cause a burst of catch-up frames: missed frames are skipped and the schedule realigns.

import type { Logger } from '../context'
import type { Timers } from './outputManager'

export const FRAME_RATE_HZ = 40
export const FRAME_PERIOD_MS = 1000 / FRAME_RATE_HZ

export interface FrameLoop {
  stop(): void
}

/** `onFrame(now)` runs at every due frame. A throwing frame is logged (throttled) and the loop keeps going. */
export function startFrameLoop(onFrame: (nowMs: number) => void, timers: Timers, log: Logger, periodMs = FRAME_PERIOD_MS): FrameLoop {
  let stopped = false
  let handle: unknown
  let next = timers.now()
  let failures = 0

  const run = () => {
    if (stopped) return
    const now = timers.now()
    try {
      onFrame(now)
    } catch (err) {
      failures++
      if (failures === 1 || failures % 400 === 0) log.error(`lighting frame failed (${failures} so far)`, err)
    }
    next += periodMs
    const after = timers.now()
    if (next < after) next += Math.ceil((after - next) / periodMs) * periodMs
    if (!stopped) handle = timers.setTimeout(run, Math.max(0, next - after))
  }
  handle = timers.setTimeout(run, 0)

  return {
    stop() {
      stopped = true
      timers.clearTimeout(handle)
    },
  }
}
