// Mixed fixture state (DESIGN.md 4.6) -> a Neewer light setting.
//
// - intensity 0 (after rounding to the light's 1 % steps) powers the light off.
// - A CCT entry (cctK set) drives CCT mode at that temperature (clamped to the model's range).
// - A colour on an RGB light drives HSI mode: hue and saturation from the colour, brightness
//   from intensity times the colour's value. A near-white colour (a null look colour is white)
//   uses CCT mode at WHITE_K instead, which looks better than HSI white on these lights.
// - A light without RGB ignores colour and runs at WHITE_K.

import type { FixtureState } from '../../../shared/engine'
import type { LightSetting, NeewerProfile } from './neewer'

export const WHITE_K = 5600
const WHITE_SATURATION = 0.03

function clamp01(v: number): number {
  return v > 0 ? (v < 1 ? v : 1) : 0
}

export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let h = 0
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6)
    else if (max === g) h = 60 * ((b - r) / d + 2)
    else h = 60 * ((r - g) / d + 4)
  }
  if (h < 0) h += 360
  return { h, s: max === 0 ? 0 : d / max, v: max }
}

export function stateToSetting(state: FixtureState, p: NeewerProfile): LightSetting {
  const intensity = clamp01(state.intensity)
  const brightness = Math.round(intensity * 100)
  if (brightness <= 0) return { power: false, mode: 'cct', brightness: 0 }
  if (state.cctK !== null) return { power: true, mode: 'cct', brightness, cctK: state.cctK }
  const { h, s, v } = rgbToHsv(clamp01(state.r), clamp01(state.g), clamp01(state.b))
  if (!p.rgb || s < WHITE_SATURATION) return { power: true, mode: 'cct', brightness: p.rgb ? Math.round(intensity * v * 100) : brightness, cctK: WHITE_K }
  return { power: true, mode: 'hsi', brightness: Math.round(intensity * v * 100), hue: Math.round(h) % 360, saturation: Math.round(s * 100) }
}
