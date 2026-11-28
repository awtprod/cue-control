// Lighting integration: health words, merged patch problems, colour capabilities, Bluetooth slot edits.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPatch } from '../../../src/main/lighting/patch'
import { CCT_CHANNEL_MAX_K, CCT_CHANNEL_MIN_K, colourCaps, colourModeOf, colourModes, describeHealth, fixturePatchProblems, withCct, withColourMode } from '../../../src/renderer/control/model/lighting'
import type { OutputHealth } from '../../../src/shared/ipc'
import { parseShowJson } from '../../../src/shared/load'
import type { Fixture, LookEntry, Show } from '../../../src/shared/schema'

const demo = (): Show => parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))
const fixture = (s: Show, id: string) => s.lighting.fixtures.find((f) => f.id === id) as Fixture
const withFixtures = (s: Show, fn: (f: Fixture[]) => Fixture[]): Show => ({ ...s, lighting: { ...s.lighting, fixtures: fn(s.lighting.fixtures) } })

describe('output health in plain words', () => {
  const h = (state: OutputHealth['state'], error: string | null = null, retryInMs: number | null = null): OutputHealth => ({ ok: state === 'ok', error, state, retryInMs })
  it('covers all four states', () => {
    expect(describeHealth(undefined)).toEqual({ tone: 'unknown', text: 'No live status yet' })
    expect(describeHealth(h('opening'))).toEqual({ tone: 'busy', text: 'Starting…' })
    expect(describeHealth(h('ok'))).toEqual({ tone: 'ok', text: 'Working' })
    expect(describeHealth(h('failing', 'send ENETUNREACH 10.0.0.9:6454'))).toEqual({ tone: 'bad', text: 'Not reachable, still sending: send ENETUNREACH 10.0.0.9:6454' })
    expect(describeHealth(h('retrying', 'port not found', 4_200))).toEqual({ tone: 'bad', text: 'Retrying in 5 s: port not found' })
    expect(describeHealth(h('retrying', null, 300)).text).toBe('Retrying in 1 s')
    // The serial driver's errors arrive as "Error: ..."; the prefix is dropped.
    expect(describeHealth(h('retrying', 'Error: No such file or directory, cannot open /dev/ttyX', 900)).text).toBe('Retrying in 1 s: No such file or directory, cannot open /dev/ttyX')
  })
})

describe('fixture patch problems: the show checks and the backend agree, one message each', () => {
  it('reports an overlap once on each fixture, with names, matching the backend’s winner', () => {
    const show = withFixtures(demo(), (fs) => fs.map((f) => (f.id === 'fx-front-r' && f.kind === 'dmx' ? { ...f, address: 1 } : f)))
    const backend = buildPatch(show).problems
    // The backend reports the later fixture only, naming the other by id.
    expect(backend.map((p) => p.fixtureId)).toEqual(['fx-front-r'])
    const left = fixturePatchProblems(show, fixture(show, 'fx-front-l'), backend)
    const right = fixturePatchProblems(show, fixture(show, 'fx-front-r'), backend)
    expect(left).toEqual(['Shares channels with “Front wash R”, which wins them (it comes later in the list).'])
    expect(right).toEqual(['Shares channels with “Front wash L”; this one wins them (it comes later in the list).'])
    // Without the backend the same words come from the show alone.
    expect(fixturePatchProblems(show, fixture(show, 'fx-front-r'), null)).toEqual(right)
    expect(fixturePatchProblems(demo(), fixture(demo(), 'fx-back'), buildPatch(demo()).problems)).toEqual([])
  })

  it('missing output, unknown profile and past channel 512: one message each, in plain words', () => {
    const show = withFixtures(demo(), (fs) => [
      ...fs,
      { id: 'fx-lost', name: 'Lost', kind: 'dmx', outputId: 'gone', address: 1, profileId: 'dimmer' },
      { id: 'fx-odd', name: 'Odd', kind: 'dmx', outputId: 'dmx-artnet', address: 300, profileId: 'nope' },
      { id: 'fx-far', name: 'Far', kind: 'dmx', outputId: 'dmx-artnet', address: 511, profileId: 'rgbw' },
    ])
    const backend = buildPatch(show).problems
    expect(fixturePatchProblems(show, fixture(show, 'fx-lost'), backend)).toEqual(['Its output does not exist, so it is not sent.'])
    expect(fixturePatchProblems(show, fixture(show, 'fx-odd'), backend)).toEqual(['Its profile is unknown, so it is not sent.'])
    expect(fixturePatchProblems(show, fixture(show, 'fx-far'), backend)).toEqual(['Runs past channel 512, so it is not sent.'])
    for (const p of backend) expect(fixturePatchProblems(show, fixture(show, p.fixtureId), backend).join(' ')).not.toMatch(/"fx-|"dmx-|"gone"/)
  })
})

describe('structured patch problems from a newer backend are used when present', () => {
  it('one message per problem, the backend’s named wording winning', () => {
    const show = withFixtures(demo(), (fs) => fs.map((f) => (f.id === 'fx-front-r' && f.kind === 'dmx' ? { ...f, address: 1 } : f)))
    const structured = [
      { fixtureId: 'fx-front-l', kind: 'overlap', otherFixtureId: 'fx-front-r', outputId: 'dmx-artnet', message: 'Overlaps “Front wash R” on “Art-Net universe 0”; “Front wash R” wins.' },
      { fixtureId: 'fx-front-r', kind: 'overlap', otherFixtureId: 'fx-front-l', outputId: 'dmx-artnet', message: 'Overlaps “Front wash L” on “Art-Net universe 0”; this fixture wins.' },
    ]
    expect(fixturePatchProblems(show, fixture(show, 'fx-front-l'), structured)).toEqual(['Overlaps “Front wash R” on “Art-Net universe 0”; “Front wash R” wins.'])
    expect(fixturePatchProblems(show, fixture(show, 'fx-front-r'), structured)).toEqual(['Overlaps “Front wash L” on “Art-Net universe 0”; this fixture wins.'])
  })
})

describe('colour and white temperature follow what each fixture can show (DESIGN.md 7)', () => {
  const show = demo()
  const custom: Show = {
    ...show,
    lighting: { ...show.lighting, customProfiles: [{ id: 'rgb-cct', name: 'RGB + CCT', channels: ['intensity', 'red', 'green', 'blue', 'cct'] }] },
  }
  const dmx = (profileId: string): Fixture => ({ id: 'x', name: 'X', kind: 'dmx', outputId: 'dmx-artnet', address: 100, profileId })

  it('a CCT channel covers exactly 2700–6500 K; RGB fixtures offer colour or temperature; Bluetooth both; dimmers neither', () => {
    expect(colourCaps(show, dmx('dimmer-cct'))).toMatchObject({ colour: false, cct: { min: 2_700, max: 6_500 } })
    expect([CCT_CHANNEL_MIN_K, CCT_CHANNEL_MAX_K]).toEqual([2_700, 6_500])
    expect(colourModes(colourCaps(show, dmx('dimmer-cct'))).map((m) => m.value)).toEqual(['white', 'temperature'])
    expect(colourModes(colourCaps(show, dmx('dimmer-rgb'))).map((m) => m.value)).toEqual(['white', 'colour', 'temperature'])
    expect(colourCaps(custom, dmx('rgb-cct'))).toMatchObject({ colour: true, cct: { min: 2_700, max: 6_500 } })
    expect(colourModes(colourCaps(show, fixture(show, 'fx-key'))).map((m) => m.value)).toEqual(['white', 'colour', 'temperature'])
    expect(colourModes(colourCaps(show, dmx('dimmer'))).map((m) => m.value)).toEqual(['white'])
  })

  it('never leaves a colour hidden behind a temperature, and keeps Kelvin inside the light’s range', () => {
    const caps = colourCaps(show, dmx('dimmer-cct'))
    const both: LookEntry = { intensity: 1, color: { r: 1, g: 0, b: 0 }, cctK: 3_200 }
    expect(colourModeOf(both)).toBe('temperature')
    expect(withColourMode(both, 'temperature', caps)).toEqual({ intensity: 1, color: null, cctK: 3_200 })
    expect(withColourMode(both, 'colour', colourCaps(show, dmx('rgb')))).toEqual({ intensity: 1, color: { r: 1, g: 0, b: 0 }, cctK: null })
    expect(withColourMode(both, 'white', caps)).toEqual({ intensity: 1, color: null, cctK: null })
    expect(withCct({ intensity: 1, color: { r: 0, g: 0, b: 1 }, cctK: null }, 2_000, caps)).toEqual({ intensity: 1, color: null, cctK: 2_700 })
    expect(withCct({ intensity: 1, color: null, cctK: null }, 9_000, caps).cctK).toBe(6_500)
    expect(withColourMode({ intensity: 1, color: null, cctK: 10_000 }, 'temperature', caps).cctK).toBe(6_500)
  })
})
