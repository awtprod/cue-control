// DMX patch and fixture encoding (DESIGN.md sections 3 and 4.6). Pure functions, no Electron.
//
// Channel roles:
// - intensity: the mixed intensity.
// - red / green / blue: the mixed colour (a CCT entry is already converted to RGB by the mixer).
//   Multiplied by intensity when the profile has no intensity channel.
// - white: min(r, g, b) is moved from the RGB channels to the white channel ("white extraction"),
//   so full white on an RGBW fixture uses the white emitter and colours stay saturated.
// - amber: after white extraction, min(r, g) of what remains is moved to the amber channel
//   (amber ~ red + green). An approximation; there is no colour calibration in v1.
// - cct: the fixture's colour temperature channel, 0 = CCT_WARM_K .. 255 = CCT_COOL_K, linear.
//   Uses the mixed cctK; when the topmost entry is not a CCT entry (cctK null) it sits at
//   CCT_DEFAULT_K. Never multiplied by intensity (it is not a brightness channel).
// - { fixed: n }: always n.
// A profile with no colour channels ignores colour.

import type { FixtureState } from '../../shared/engine'
import { findProfile } from '../../shared/fixtures'
import type { PatchProblem } from '../../shared/ipc'
import type { ChannelRole, FixtureProfile, Show } from '../../shared/schema'

export const UNIVERSE_SIZE = 512
export const CCT_WARM_K = 2700
export const CCT_COOL_K = 6500
export const CCT_DEFAULT_K = 5600

/** One DMX fixture placed in one output's universe. */
export interface PatchedFixture {
  fixtureId: string
  outputId: string
  /** 0-based offset of the fixture's first channel in the universe. */
  offset: number
  channels: readonly ChannelRole[]
}

export interface Patch {
  fixtures: PatchedFixture[]
  /** DMX output ids of the show, in show order. Every output gets a universe, patched or not. */
  outputIds: string[]
  problems: PatchProblem[]
}

/**
 * Place every DMX fixture of the show. Fixtures that reference a missing output or profile, or run
 * past channel 512, are skipped and reported. Overlapping addresses are reported; the later fixture
 * (in show order) wins the shared channels when encoding.
 */
export function buildPatch(show: Pick<Show, 'lighting'>): Patch {
  const outputIds = show.lighting.outputs.map((o) => o.id)
  const outputNames = new Map(show.lighting.outputs.map((o) => [o.id, o.name.trim() || o.id]))
  const fixtureNames = new Map(show.lighting.fixtures.map((f) => [f.id, f.name.trim() || f.id]))
  const nameOf = (id: string) => fixtureNames.get(id) ?? id
  const fixtures: PatchedFixture[] = []
  const problems: PatchProblem[] = []
  /** outputId -> channel index -> fixture id that last claimed it. */
  const owners = new Map<string, Array<string | undefined>>()
  const problem = (p: Partial<PatchProblem> & Pick<PatchProblem, 'kind' | 'fixtureId' | 'message'>): PatchProblem => ({
    otherFixtureId: null,
    outputId: null,
    profileId: null,
    firstChannel: null,
    lastChannel: null,
    overlapRole: null,
    ...p,
  })

  for (const fixture of show.lighting.fixtures) {
    if (fixture.kind !== 'dmx') continue
    const name = nameOf(fixture.id)
    const base = { fixtureId: fixture.id, outputId: fixture.outputId, profileId: fixture.profileId }
    const outputName = outputNames.get(fixture.outputId)
    if (outputName === undefined) {
      problems.push(problem({ ...base, kind: 'missing-output', message: `${name} is patched to an output that is not in the show, so it is not output.` }))
      continue
    }
    const profile: FixtureProfile | null = findProfile(show, fixture.profileId)
    if (profile === null) {
      problems.push(
        problem({ ...base, kind: 'missing-profile', message: `${name} uses a fixture profile that is not in the show ("${fixture.profileId}"), so it is not output.` }),
      )
      continue
    }
    const offset = fixture.address - 1
    const count = profile.channels.length
    if (count === 0) {
      problems.push(problem({ ...base, kind: 'empty-profile', message: `${name} uses a fixture profile with no channels, so there is nothing to output.` }))
      continue
    }
    if (offset < 0 || offset + count > UNIVERSE_SIZE) {
      problems.push(
        problem({
          ...base,
          kind: 'overflow',
          firstChannel: fixture.address,
          lastChannel: fixture.address + count - 1,
          message: `${name} (channels ${fixture.address}-${fixture.address + count - 1} on ${outputName}) runs past channel ${UNIVERSE_SIZE}, so it is not output.`,
        }),
      )
      continue
    }
    let claimed = owners.get(fixture.outputId)
    if (claimed === undefined) {
      claimed = new Array<string | undefined>(UNIVERSE_SIZE)
      owners.set(fixture.outputId, claimed)
    }
    /** other fixture id -> [first, last] 0-based shared channel. */
    const overlapped = new Map<string, [number, number]>()
    for (let i = offset; i < offset + count; i++) {
      const previous = claimed[i]
      if (previous !== undefined) {
        const span = overlapped.get(previous)
        overlapped.set(previous, span === undefined ? [i, i] : [span[0], i])
      }
      claimed[i] = fixture.id
    }
    for (const [other, [first, last]] of overlapped) {
      const channels = `channels ${first + 1}-${last + 1}`
      const otherFixture = show.lighting.fixtures.find((f) => f.id === other)
      problems.push(
        problem({
          ...base,
          kind: 'overlap',
          otherFixtureId: other,
          firstChannel: first + 1,
          lastChannel: last + 1,
          overlapRole: 'wins',
          message: `${name} shares ${channels} on ${outputName} with ${nameOf(other)} and wins them (it comes later in the patch).`,
        }),
        problem({
          kind: 'overlap',
          fixtureId: other,
          otherFixtureId: fixture.id,
          outputId: fixture.outputId,
          profileId: otherFixture?.kind === 'dmx' ? otherFixture.profileId : null,
          firstChannel: first + 1,
          lastChannel: last + 1,
          overlapRole: 'loses',
          message: `${nameOf(other)} shares ${channels} on ${outputName} with ${name} and loses them (${name} comes later in the patch).`,
        }),
      )
    }
    fixtures.push({ fixtureId: fixture.id, outputId: fixture.outputId, offset, channels: profile.channels })
  }
  return { fixtures, outputIds, problems }
}

function toByte(v: number): number {
  if (!(v > 0)) return 0
  if (v >= 1) return 255
  return Math.round(v * 255)
}

function clamp01(v: number): number {
  return v > 0 ? (v < 1 ? v : 1) : 0
}

export function cctToDmx(kelvin: number | null): number {
  const k = kelvin ?? CCT_DEFAULT_K
  return toByte((k - CCT_WARM_K) / (CCT_COOL_K - CCT_WARM_K))
}

/** Channel values (0..255) of one fixture, in profile order. */
export function encodeFixture(channels: readonly ChannelRole[], state: FixtureState): number[] {
  const hasIntensity = channels.includes('intensity')
  const hasWhite = channels.includes('white')
  const hasAmber = channels.includes('amber')
  const scale = hasIntensity ? 1 : clamp01(state.intensity)
  let r = clamp01(state.r) * scale
  let g = clamp01(state.g) * scale
  let b = clamp01(state.b) * scale
  let w = 0
  let a = 0
  if (hasWhite) {
    w = Math.min(r, g, b)
    r -= w
    g -= w
    b -= w
  }
  if (hasAmber) {
    a = Math.min(r, g)
    r -= a
    g -= a
  }
  return channels.map((role) => {
    if (typeof role === 'object') return Math.max(0, Math.min(255, Math.round(role.fixed)))
    switch (role) {
      case 'intensity':
        return toByte(state.intensity)
      case 'red':
        return toByte(r)
      case 'green':
        return toByte(g)
      case 'blue':
        return toByte(b)
      case 'white':
        return toByte(w)
      case 'amber':
        return toByte(a)
      case 'cct':
        return cctToDmx(state.cctK)
    }
  })
}

const DARK: FixtureState = Object.freeze({ intensity: 0, r: 1, g: 1, b: 1, cctK: null })

/**
 * One 512-byte universe per DMX output of the patch. Fixtures are written in patch (show) order,
 * so the later fixture wins overlapping channels. A fixture without a state is dark.
 */
export function renderUniverses(patch: Patch, states: ReadonlyMap<string, FixtureState>): Map<string, Uint8Array> {
  const universes = new Map<string, Uint8Array>()
  for (const id of patch.outputIds) universes.set(id, new Uint8Array(UNIVERSE_SIZE))
  for (const f of patch.fixtures) {
    const universe = universes.get(f.outputId)
    if (universe === undefined) continue
    const values = encodeFixture(f.channels, states.get(f.fixtureId) ?? DARK)
    universe.set(values, f.offset)
  }
  return universes
}
