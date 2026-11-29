// Plain words for the lighting backend (DESIGN.md section 7): output health, fixture patch problems
// and what colour a fixture can take.

import { findProfile } from '../../../shared/fixtures'
import type { IdentifyResult, OutputHealth, PatchProblem, TestOutputResult } from '../../../shared/ipc'
import { findProblems } from '../../../shared/problems'
import { CCT_CHANNEL_COOL_K, CCT_CHANNEL_DEFAULT_K, CCT_CHANNEL_WARM_K } from '../../../shared/cct'
import { CCT_MAX_K, CCT_MIN_K, type DmxOutput, type Fixture, type LookEntry, type Show } from '../../../shared/schema'

// ---------- output health ----------

export interface HealthWords {
  tone: 'ok' | 'busy' | 'bad' | 'unknown' | 'off'
  text: string
}

/**
 * opening / ok / failing / retrying in words an operator understands. For a network output "ok"
 * only means the computer sent the packet ("Sending"); a USB interface that took the frame is
 * "Working".
 */
export function describeHealth(h: OutputHealth | undefined, kind: DmxOutput['kind'] = 'enttec-pro'): HealthWords {
  if (!h) return { tone: 'unknown', text: 'No live status yet' }
  switch (h.state) {
    case 'off':
      return { tone: 'off', text: 'Off: nothing is sent' }
    case 'opening':
      return { tone: 'busy', text: 'Starting…' }
    case 'ok':
      return { tone: 'ok', text: kind === 'enttec-pro' ? 'Working' : 'Sending' }
    case 'failing':
      return { tone: 'bad', text: `Not reachable, still sending${h.error ? `: ${h.error}` : ''}` }
    case 'retrying': {
      const s = h.retryInMs === null ? null : Math.max(1, Math.ceil(h.retryInMs / 1000))
      return { tone: 'bad', text: `${s === null ? 'Retrying' : `Retrying in ${s} s`}${h.error ? `: ${h.error}` : ''}` }
    }
  }
}

// ---------- fixture problems ----------

/**
 * Every problem with a fixture's patch, once each. While the lighting backend runs, its structured
 * report is the truth (`LightingFrame.patch`: an overlap is reported on both fixtures, the message
 * already uses names). Before the first frame arrives, the show's own checks stand in (overlaps are
 * left to the backend).
 */
export function fixturePatchProblems(show: Show, fixture: Fixture, backend: readonly PatchProblem[] | null): string[] {
  if (backend !== null) return backend.filter((p) => p.fixtureId === fixture.id).map((p) => p.message)
  return findProblems(show)
    .filter((p) => p.cueId === null && p.fixtureId === fixture.id)
    .map((p) => p.message)
}

/** The Test button's result, worded from what the backend proved. */
export function describeTest(r: TestOutputResult): { ok: boolean; text: string } {
  if (!r.ok) return { ok: false, text: `Test failed: ${r.error}` }
  return r.proof === 'port-accepting'
    ? { ok: true, text: 'Test passed: the USB port is open and took a frame.' }
    : { ok: true, text: 'Test passed: a frame left this computer (nothing confirms a receiver got it).' }
}

/** The Identify button's result: a request that went out (never "it flashed"), or why none did. */
export function describeIdentify(r: IdentifyResult): { bad: boolean; text: string } {
  return r.ok ? { bad: false, text: `Identify requested. ${r.message}` } : { bad: true, text: `Identify not sent: ${r.error}` }
}

// ---------- colour ----------

export interface ColourCaps {
  /** Can show a colour (RGB channels, or a Bluetooth RGB light). */
  colour: boolean
  /** White temperature range the light can really show, or null when it has none. */
  cct: { min: number; max: number } | null
  /** Why the range is what it is, shown next to the Kelvin control. */
  cctNote: string | null
}

/** The CCT channel encoding: 2700..6500 K mapped linearly onto 0..255 (DESIGN.md section 7). */
export const CCT_CHANNEL_MIN_K = CCT_CHANNEL_WARM_K
export const CCT_CHANNEL_MAX_K = CCT_CHANNEL_COOL_K

export function colourCaps(show: Pick<Show, 'lighting'>, fixture: Fixture): ColourCaps {
  if (fixture.kind === 'ble') {
    return { colour: true, cct: { min: 2_500, max: 10_000 }, cctNote: 'The light keeps to its own white range.' }
  }
  const p = findProfile(show, fixture.profileId)
  if (!p) return { colour: false, cct: null, cctNote: null }
  const has = (role: string) => p.channels.some((c) => c === role)
  const rgb = has('red') || has('green') || has('blue')
  if (has('cct')) {
    return { colour: rgb, cct: { min: CCT_CHANNEL_MIN_K, max: CCT_CHANNEL_MAX_K }, cctNote: `Its white channel covers ${CCT_CHANNEL_MIN_K}–${CCT_CHANNEL_MAX_K} K.` }
  }
  if (rgb) return { colour: true, cct: { min: Math.max(CCT_MIN_K, 1_800), max: Math.min(CCT_MAX_K, 10_000) }, cctNote: 'Mixed from its colour channels.' }
  return { colour: false, cct: null, cctNote: null }
}

export type ColourMode = 'white' | 'colour' | 'temperature'

export function colourModeOf(e: LookEntry): ColourMode {
  // The engine lets cctK win over color, so that is what the editor shows.
  return e.cctK !== null ? 'temperature' : e.color !== null ? 'colour' : 'white'
}

export function colourModes(caps: ColourCaps): Array<{ value: ColourMode; label: string }> {
  const out: Array<{ value: ColourMode; label: string }> = [{ value: 'white', label: caps.cct && !caps.colour ? `Default white (${CCT_CHANNEL_DEFAULT_K} K)` : 'White' }]
  if (caps.colour) out.push({ value: 'colour', label: 'Colour' })
  if (caps.cct) out.push({ value: 'temperature', label: 'White temperature' })
  return out
}

const clampK = (k: number, caps: ColourCaps) => (caps.cct ? Math.round(Math.min(caps.cct.max, Math.max(caps.cct.min, k))) : Math.round(k))

/** Switch a look entry's colour mode. Only the chosen kind of colour is ever left set. */
export function withColourMode(e: LookEntry, mode: ColourMode, caps: ColourCaps): LookEntry {
  switch (mode) {
    case 'white':
      return { ...e, color: null, cctK: null }
    case 'colour':
      return { ...e, cctK: null, color: e.color ?? { r: 1, g: 0.6, b: 0.25 } }
    case 'temperature':
      return { ...e, color: null, cctK: clampK(e.cctK ?? 3_200, caps) }
  }
}

/** Set the white temperature, kept inside what the light can show. */
export function withCct(e: LookEntry, kelvin: number, caps: ColourCaps): LookEntry {
  return { ...e, color: null, cctK: clampK(kelvin, caps) }
}
