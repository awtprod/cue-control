// Light mixing (DESIGN.md 4.6). Pure functions.

import { cctToRgb, WHITE } from '../../shared/color'
import type { FixtureState } from '../../shared/engine'
import type { LookEntry, Rgb } from '../../shared/schema'

export interface MixLayer {
  entry: LookEntry
  /** 0..1: the layer's level, or its held level during a dipless replacement. */
  weight: number
}

export const DARK: Readonly<FixtureState> = Object.freeze({ intensity: 0, r: 1, g: 1, b: 1, cctK: null })

function entryRgb(entry: LookEntry): Rgb {
  if (entry.cctK !== null) return cctToRgb(entry.cctK)
  return entry.color ?? WHITE
}

/**
 * Composite layers bottom to top: value = value + (layerValue - value) * weight.
 * The floor is intensity 0 with no colour: the lowest contributing layer's colour is taken as-is,
 * so a red look fading in from black stays red the whole way. Colour then blends by weight.
 * cctK follows the topmost contributing entry: blended when it and the value below are both CCT,
 * null when the topmost contributing entry is not a CCT entry.
 */
export function mixLayers(layers: readonly MixLayer[], master: number, blackout: boolean): FixtureState {
  let intensity = 0
  let rgb: Rgb | null = null
  let cctK: number | null = null
  for (const { entry, weight } of layers) {
    const w = weight >= 1 ? 1 : weight
    if (!(w > 0)) continue
    intensity += (entry.intensity - intensity) * w
    const c = entryRgb(entry)
    rgb = rgb === null ? { ...c } : { r: rgb.r + (c.r - rgb.r) * w, g: rgb.g + (c.g - rgb.g) * w, b: rgb.b + (c.b - rgb.b) * w }
    if (entry.cctK !== null) cctK = cctK === null ? entry.cctK : cctK + (entry.cctK - cctK) * w
    else cctK = null
  }
  const m = master <= 0 ? 0 : master >= 1 ? 1 : master
  const out = rgb ?? WHITE
  return { intensity: blackout ? 0 : intensity * m, r: out.r, g: out.g, b: out.b, cctK }
}
