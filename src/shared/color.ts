import type { Rgb } from './schema'

/**
 * Convert a white colour temperature (Kelvin) to normalised RGB (0..1 each), using the common
 * Tanner Helland black-body approximation. Good enough to tint RGB fixtures to match CCT fixtures.
 */
export function cctToRgb(kelvin: number): Rgb {
  const t = Math.min(40_000, Math.max(1_000, kelvin)) / 100
  let r: number
  let g: number
  let b: number
  if (t <= 66) {
    r = 255
    g = 99.4708025861 * Math.log(t) - 161.1195681661
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592)
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492)
  }
  if (t >= 66) b = 255
  else if (t <= 19) b = 0
  else b = 138.5177312231 * Math.log(t - 10) - 305.0447927307
  const n = (v: number) => Math.min(1, Math.max(0, v / 255))
  return { r: n(r), g: n(g), b: n(b) }
}

export const WHITE: Readonly<Rgb> = Object.freeze({ r: 1, g: 1, b: 1 })
