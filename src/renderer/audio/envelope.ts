// Envelope math shared by the audio window (Web Audio gain automation) and the output windows
// (Web Animations opacity + video sound). Pure, so it is unit tested in Node.
//
// A segment is one declarative fade, the same shapes the engine uses (src/shared/curves.ts):
// - fade-in: level = curve((offsetMs + e) / fullMs), running from offsetMs to fullMs. `offsetMs` is
//   how far into the fade we already are (a late start), so the fade is shortened, not restarted.
// - fade-out: level = from * (1 - curve(e / ms)), starting from whatever the level was.
// - hold: a constant level.
// The renderers turn a segment into piecewise-linear automation sampled from the curve; level() is
// evaluated analytically so a second fade can start exactly where the first one is.

import { applyCurve } from '../../shared/curves'
import type { Curve } from '../../shared/schema'

export type Segment =
  | { kind: 'in'; curve: Curve; fullMs: number; offsetMs: number }
  | { kind: 'out'; curve: Curve; from: number; ms: number }
  | { kind: 'hold'; level: number }

/** Points per curved fade. Linear fades need two. 32 linear pieces keep an s-curve within 0.2 %. */
export const CURVE_POINTS = 32

/** Late starts up to this are played as if on time (DESIGN.md 5). */
export const LATE_START_THRESHOLD_MS = 50

export function fadeIn(curve: Curve, fullMs: number, offsetMs = 0): Segment {
  if (fullMs <= 0 || offsetMs >= fullMs) return { kind: 'hold', level: 1 }
  return { kind: 'in', curve, fullMs, offsetMs: Math.max(0, offsetMs) }
}

export function fadeOut(curve: Curve, from: number, ms: number): Segment {
  if (ms <= 0 || from <= 0) return { kind: 'hold', level: 0 }
  return { kind: 'out', curve, from: clamp01(from), ms }
}

/** How long the segment runs from now (0 for a hold). */
export function durationMs(seg: Segment): number {
  switch (seg.kind) {
    case 'in':
      return seg.fullMs - seg.offsetMs
    case 'out':
      return seg.ms
    case 'hold':
      return 0
  }
}

/** Level `elapsedMs` after the segment began. */
export function levelAt(seg: Segment, elapsedMs: number): number {
  const e = Math.max(0, elapsedMs)
  switch (seg.kind) {
    case 'in':
      return applyCurve(seg.curve, (seg.offsetMs + e) / seg.fullMs)
    case 'out':
      return seg.from * (1 - applyCurve(seg.curve, e / seg.ms))
    case 'hold':
      return seg.level
  }
}

/** The level the segment ends at. */
export function finalLevel(seg: Segment): number {
  return seg.kind === 'in' ? 1 : seg.kind === 'out' ? 0 : seg.level
}

/** Sample points (time from segment start, level) for piecewise-linear automation. First point is t = 0. */
export function samplePoints(seg: Segment, points = CURVE_POINTS): Array<{ t: number; v: number }> {
  const d = durationMs(seg)
  if (d <= 0) return [{ t: 0, v: finalLevel(seg) }]
  const curve = seg.kind === 'hold' ? 'linear' : seg.curve
  const n = curve === 'linear' ? 1 : Math.max(1, points)
  const out: Array<{ t: number; v: number }> = []
  for (let i = 0; i <= n; i++) {
    const t = (d * i) / n
    out.push({ t, v: i === n ? finalLevel(seg) : levelAt(seg, t) })
  }
  return out
}

/**
 * VOLUME_DB_MIN of src/shared/schema.ts, repeated here so the player pages do not bundle Zod
 * (a unit test keeps the two equal).
 */
export const SILENT_DB = -60

/** -60 dB (the floor) is silence; otherwise the usual 20·log10 amplitude. */
export function dbToGain(db: number): number {
  if (!Number.isFinite(db) || db <= SILENT_DB) return 0
  return 10 ** (db / 20)
}

export function clamp01(v: number): number {
  return v <= 0 || !Number.isFinite(v) ? 0 : v >= 1 ? 1 : v
}

/** Where a late start begins inside the media, honouring trim and loop. Seconds. */
export function startOffsetSec(opts: { inMs: number; outMs: number | null; loop: boolean; lateMs: number; mediaMs: number | null }): number {
  const late = opts.lateMs > LATE_START_THRESHOLD_MS ? opts.lateMs : 0
  const end = regionEndMs(opts.inMs, opts.outMs, opts.mediaMs)
  let pos = opts.inMs + late
  if (opts.loop && end !== null && end > opts.inMs && pos >= end) pos = opts.inMs + ((pos - opts.inMs) % (end - opts.inMs))
  return pos / 1000
}

/** The end of the trimmed region in ms, null when it is the (unknown) end of the file. */
export function regionEndMs(inMs: number, outMs: number | null, mediaMs: number | null): number | null {
  const end = outMs !== null && mediaMs !== null ? Math.min(outMs, mediaMs) : (outMs ?? mediaMs)
  return end === null ? null : Math.max(inMs, end)
}

/** The fade-in offset a late start skips (0 when within the threshold). */
export function lateOffsetMs(lateByMs: number): number {
  return lateByMs > LATE_START_THRESHOLD_MS ? lateByMs : 0
}
