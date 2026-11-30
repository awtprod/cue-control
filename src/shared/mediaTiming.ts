// Timing shared by the engine's layer-0 handoff and the output windows (DESIGN.md 4.5).

/**
 * After a new layer-0 video B reaches full on the engine's clock, the engine waits this long for
 * the output window to report the handoff (`stopped` for the replaced layers) before it cuts them
 * itself. The engine's HANDOFF_SAFETY_MS must equal this (a unit test keeps them equal).
 */
export const HANDOFF_SAFETY_MS = 5_000

/**
 * A video or image that has not shown its first frame this long after `play` fails with `error`.
 * Shorter than HANDOFF_SAFETY_MS, so a B that never appears is reported (and the engine fades the
 * layer it was replacing by that layer's own rule) before the engine's safety stop would cut that
 * layer to black underneath an invisible B.
 */
export const FIRST_FRAME_TIMEOUT_MS = HANDOFF_SAFETY_MS - 2_000

/** A start this late or less is played as if on time (DESIGN.md section 5). */
export const LATE_START_THRESHOLD_MS = 50

/** How far a late start seeks into the cue, and shortens its fade-in (0 when within the threshold). */
export function lateOffsetMs(lateByMs: number): number {
  return lateByMs > LATE_START_THRESHOLD_MS ? lateByMs : 0
}
