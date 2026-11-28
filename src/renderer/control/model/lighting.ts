// Plain words for the lighting backend (DESIGN.md section 7): output health, fixture patch problems
// and what colour a fixture can take.

import { findProfile } from '../../../shared/fixtures'
import type { OutputHealth, PatchProblem } from '../../../shared/ipc'
import { findProblems } from '../../../shared/problems'
import { CCT_MAX_K, CCT_MIN_K, DMX_UNIVERSE_SIZE, type Fixture, type LookEntry, type Show } from '../../../shared/schema'
import { footprint } from './setup'

// ---------- output health ----------

export interface HealthWords {
  tone: 'ok' | 'busy' | 'bad' | 'unknown'
  text: string
}

/** Driver errors arrive as "Error: ..." (a stringified Error); the prefix tells the operator nothing. */
export function cleanError(message: string | null): string | null {
  return message === null ? null : message.replace(/^(?:Error:\s*)+/, '')
}

/** opening / ok / failing / retrying in words an operator understands. */
export function describeHealth(health: OutputHealth | undefined): HealthWords {
  if (!health) return { tone: 'unknown', text: 'No live status yet' }
  const h = { ...health, error: cleanError(health.error) }
  switch (h.state) {
    case 'opening':
      return { tone: 'busy', text: 'Starting…' }
    case 'ok':
      return { tone: 'ok', text: 'Working' }
    case 'failing':
      return { tone: 'bad', text: `Not reachable, still sending${h.error ? `: ${h.error}` : ''}` }
    case 'retrying': {
      const s = h.retryInMs === null ? null : Math.max(1, Math.ceil(h.retryInMs / 1000))
      return { tone: 'bad', text: `${s === null ? 'Retrying' : `Retrying in ${s} s`}${h.error ? `: ${h.error}` : ''}` }
    }
  }
}

// ---------- fixture problems ----------

/** One kind of patch problem; the backend's and the show checks' versions of it are merged. */
type ProblemKey = string

interface Classified {
  key: ProblemKey
  text: string
}

const nameOf = (show: Show, fixtureId: string) => show.lighting.fixtures.find((f) => f.id === fixtureId)?.name || 'another fixture'

/**
 * A newer backend sends structured problems (`kind`, `otherFixtureId`, a `message` that already uses
 * names, both fixtures of an overlap). Read them when present; otherwise fall back to the message.
 */
function classifyStructured(p: PatchProblem): Classified | null {
  const x = p as PatchProblem & { kind?: unknown; otherFixtureId?: unknown }
  if (typeof x.kind !== 'string') return null
  const kind = x.kind.toLowerCase()
  if (kind.includes('overlap') && typeof x.otherFixtureId === 'string') return { key: `overlap:${x.otherFixtureId}`, text: p.message }
  if (kind.includes('output')) return { key: 'no-output', text: p.message }
  if (kind.includes('profile')) return { key: 'no-profile', text: p.message }
  if (kind.includes('past') || kind.includes('512') || kind.includes('range')) return { key: 'past-512', text: p.message }
  if (kind.includes('channel')) return { key: 'no-channels', text: p.message }
  return { key: `other:${kind}:${p.message}`, text: p.message }
}

/** Turn the backend's message (which names fixtures and outputs by id) into the operator's words. */
function classifyBackend(show: Show, p: PatchProblem): Classified {
  const structured = classifyStructured(p)
  if (structured) return structured
  const overlap = /^Overlaps fixture "(.+)" on output/.exec(p.message)
  if (overlap) return { key: `overlap:${overlap[1]}`, text: `Shares channels with “${nameOf(show, overlap[1] as string)}”; this one wins them (it comes later in the list).` }
  if (/^Patched to output .* does not exist/.test(p.message)) return { key: 'no-output', text: 'Its output does not exist, so it is not sent.' }
  if (/^Unknown profile/.test(p.message)) return { key: 'no-profile', text: 'Its profile is unknown, so it is not sent.' }
  if (/runs past channel/.test(p.message)) return { key: 'past-512', text: `Runs past channel ${DMX_UNIVERSE_SIZE}, so it is not sent.` }
  if (/has no channels/.test(p.message)) return { key: 'no-channels', text: 'Its profile has no channels, so nothing is sent.' }
  return { key: `other:${p.message}`, text: p.message }
}

/**
 * Every problem with a fixture's patch, once each: the show's own checks (always available) merged
 * with what the lighting backend reports while it runs. Overlaps follow the backend's rule: the
 * fixture later in the list wins the shared channels.
 */
export function fixturePatchProblems(show: Show, fixture: Fixture, backend: readonly PatchProblem[] | null): string[] {
  const found = new Map<ProblemKey, string>()
  if (fixture.kind === 'dmx') {
    for (const p of findProblems(show)) {
      if (p.cueId !== null || p.fixtureId !== fixture.id) continue
      if (/does not exist/.test(p.message)) found.set('no-output', 'Its output does not exist, so it is not sent.')
      else if (/unknown profile/.test(p.message)) found.set('no-profile', 'Its profile is unknown, so it is not sent.')
      else if (/runs past channel/.test(p.message)) found.set('past-512', `Runs past channel ${DMX_UNIVERSE_SIZE}, so it is not sent.`)
    }
    const mine = footprint(show, fixture)
    const index = show.lighting.fixtures.findIndex((f) => f.id === fixture.id)
    if (mine) {
      show.lighting.fixtures.forEach((other, i) => {
        if (other.id === fixture.id || other.kind !== 'dmx' || other.outputId !== fixture.outputId) return
        const theirs = footprint(show, other)
        if (!theirs || theirs.first > mine.last || mine.first > theirs.last) return
        found.set(
          `overlap:${other.id}`,
          i < index
            ? `Shares channels with “${other.name || 'another fixture'}”; this one wins them (it comes later in the list).`
            : `Shares channels with “${other.name || 'another fixture'}”, which wins them (it comes later in the list).`,
        )
      })
    }
  }
  for (const p of backend ?? []) {
    if (p.fixtureId !== fixture.id) continue
    const c = classifyBackend(show, p)
    // A structured backend message already uses names and is authoritative; otherwise ours is kept.
    if (!found.has(c.key) || 'kind' in p) found.set(c.key, c.text)
  }
  return [...found.values()]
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
export const CCT_CHANNEL_MIN_K = 2_700
export const CCT_CHANNEL_MAX_K = 6_500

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
  const out: Array<{ value: ColourMode; label: string }> = [{ value: 'white', label: caps.cct && !caps.colour ? 'Default white (5600 K)' : 'White' }]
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
