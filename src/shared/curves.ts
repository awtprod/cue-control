import type { Curve } from './schema'

/**
 * Shape a linear progress value t (0..1) into a 0..1 envelope position.
 * All curves are monotonic, start at 0 and end at 1. Values outside 0..1 are clamped.
 */
export function applyCurve(curve: Curve, t: number): number {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t
  switch (curve) {
    case 'linear':
      return x
    case 's-curve':
      return (1 - Math.cos(Math.PI * x)) / 2
    case 'ease-in':
      return x * x
    case 'ease-out':
      return 1 - (1 - x) * (1 - x)
  }
}

/** Level of a fade-in `elapsedMs` into a fade of `fadeMs`. A zero-length fade is already at 1. */
export function fadeInLevel(curve: Curve, elapsedMs: number, fadeMs: number): number {
  if (fadeMs <= 0) return elapsedMs >= 0 ? 1 : 0
  return applyCurve(curve, elapsedMs / fadeMs)
}

/**
 * Level of a fade-out that started at level `from`, `elapsedMs` into a fade of `fadeMs`.
 * The curve is applied downward: level = from * (1 - curve(t)).
 */
export function fadeOutLevel(curve: Curve, from: number, elapsedMs: number, fadeMs: number): number {
  if (fadeMs <= 0) return elapsedMs >= 0 ? 0 : from
  return from * (1 - applyCurve(curve, elapsedMs / fadeMs))
}
