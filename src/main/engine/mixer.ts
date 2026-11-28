// Light mixing (DESIGN.md 4.6). Pure functions.

import { cctToRgb, WHITE } from '../../shared/color'
import type { FixtureState } from '../../shared/engine'
import type { LookEntry, Rgb } from '../../shared/schema'

/**
 * A mixed value before master/blackout. `rgb: null` means nothing coloured contributed (the floor
 * of the stack): such a value only carries intensity.
 */
export interface RawMix {
  intensity: number
  rgb: Rgb | null
  cctK: number | null
}

/**
 * One layer of a fixture's stack: a look entry at the layer's level, or a frozen floor (4.5) at
 * its weight. weight is 0..1.
 */
export type MixLayer = { entry: LookEntry; weight: number } | { floor: RawMix; weight: number }

export const DARK: Readonly<FixtureState> = Object.freeze({ intensity: 0, r: 1, g: 1, b: 1, cctK: null })

export const EMPTY_MIX: Readonly<RawMix> = Object.freeze({ intensity: 0, rgb: null, cctK: null })

function asRaw(layer: MixLayer): RawMix {
  if ('floor' in layer) return layer.floor
  const e = layer.entry
  return { intensity: e.intensity, rgb: e.cctK !== null ? cctToRgb(e.cctK) : (e.color ?? WHITE), cctK: e.cctK }
}

/**
 * Composite layers bottom to top: value = value + (layerValue - value) * weight.
 * The floor is intensity 0 with no colour: the lowest contributing coloured layer's colour is taken
 * as-is, so a red look fading in from black stays red the whole way. Colour then blends by weight.
 * cctK follows the topmost contributing coloured layer: blended when it and the value below are
 * both CCT, null when the topmost is not CCT.
 */
export function mixRaw(layers: readonly MixLayer[]): RawMix {
  let intensity = 0
  let rgb: Rgb | null = null
  let cctK: number | null = null
  for (const layer of layers) {
    const w = layer.weight >= 1 ? 1 : layer.weight
    if (!(w > 0)) continue
    const v = asRaw(layer)
    intensity += (v.intensity - intensity) * w
    if (v.rgb === null) continue
    const c = v.rgb
    rgb = rgb === null ? { ...c } : { r: rgb.r + (c.r - rgb.r) * w, g: rgb.g + (c.g - rgb.g) * w, b: rgb.b + (c.b - rgb.b) * w }
    if (v.cctK !== null) cctK = cctK === null ? v.cctK : cctK + (v.cctK - cctK) * w
    else cctK = null
  }
  return { intensity, rgb, cctK }
}

/** mixRaw, then the global master and blackout. A fixture nothing coloured reaches reads white. */
export function mixLayers(layers: readonly MixLayer[], master: number, blackout: boolean): FixtureState {
  const raw = mixRaw(layers)
  const m = master <= 0 ? 0 : master >= 1 ? 1 : master
  const out = raw.rgb ?? WHITE
  return { intensity: blackout ? 0 : raw.intensity * m, r: out.r, g: out.g, b: out.b, cctK: raw.cctK }
}
