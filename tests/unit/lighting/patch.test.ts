import { describe, expect, it } from 'vitest'
import { mixLayers } from '../../../src/main/engine/mixer'
import { buildPatch, cctToDmx, encodeFixture, renderUniverses } from '../../../src/main/lighting/patch'
import { BUILT_IN_PROFILES } from '../../../src/shared/fixtures'
import type { FixtureState } from '../../../src/shared/engine'
import type { ChannelRole } from '../../../src/shared/schema'
import { artnet, dmx, showWith } from './helpers'

const st = (intensity: number, r = 1, g = 1, b = 1, cctK: number | null = null): FixtureState => ({ intensity, r, g, b, cctK })
const channels = (id: string): ChannelRole[] => [...(BUILT_IN_PROFILES.find((p) => p.id === id)?.channels ?? [])]

describe('encodeFixture', () => {
  it('dimmer: intensity only, colour ignored', () => {
    expect(encodeFixture(channels('dimmer'), st(0.5, 1, 0, 0))).toEqual([128])
    expect(encodeFixture(channels('dimmer'), st(1))).toEqual([255])
    expect(encodeFixture(channels('dimmer'), st(0))).toEqual([0])
  })

  it('rgb has no intensity channel, so intensity is multiplied into the colour', () => {
    expect(encodeFixture(channels('rgb'), st(0.5, 1, 0.5, 0))).toEqual([128, 64, 0])
    expect(encodeFixture(channels('rgb'), st(0, 1, 1, 1))).toEqual([0, 0, 0])
  })

  it('dimmer-rgb keeps colour at full and dims through the intensity channel', () => {
    expect(encodeFixture(channels('dimmer-rgb'), st(0.25, 1, 0.5, 0))).toEqual([64, 255, 128, 0])
  })

  it('rgbw moves the white part of the colour to the white channel', () => {
    expect(encodeFixture(channels('rgbw'), st(1, 1, 1, 1))).toEqual([0, 0, 0, 255])
    expect(encodeFixture(channels('rgbw'), st(1, 1, 0.6, 0.2))).toEqual([204, 102, 0, 51])
    expect(encodeFixture(channels('dimmer-rgbw'), st(0.5, 0, 0, 1))).toEqual([128, 0, 0, 255, 0])
  })

  it('rgba moves the red+green part to amber after white', () => {
    expect(encodeFixture(channels('rgba'), st(1, 1, 0.5, 0))).toEqual([128, 0, 0, 128])
  })

  it('dimmer-cct maps 2700..6500 K onto 0..255 and uses 5600 K when the entry is not a CCT entry', () => {
    expect(encodeFixture(channels('dimmer-cct'), st(1, 1, 1, 1, 2700))).toEqual([255, 0])
    expect(encodeFixture(channels('dimmer-cct'), st(0.5, 1, 1, 1, 6500))).toEqual([128, 255])
    expect(encodeFixture(channels('dimmer-cct'), st(1))).toEqual([255, cctToDmx(5600)])
    expect(cctToDmx(5600)).toBe(195)
    expect(cctToDmx(1000)).toBe(0)
    expect(cctToDmx(20000)).toBe(255)
  })

  it('a custom profile without intensity scales colour; fixed channels are constant', () => {
    const custom: ChannelRole[] = [{ fixed: 200 }, 'red', 'green', 'blue', { fixed: 0 }]
    expect(encodeFixture(custom, st(0.5, 1, 1, 0))).toEqual([200, 128, 128, 0, 0])
    expect(encodeFixture(custom, st(0))).toEqual([200, 0, 0, 0, 0])
  })

  it('a CCT look entry on an RGB fixture comes out as the converted colour', () => {
    const mixed = mixLayers([{ entry: { intensity: 1, color: null, cctK: 3200 }, weight: 1 }], 1, false)
    const [r, g, b] = encodeFixture(channels('rgb'), mixed)
    expect(r).toBe(255)
    expect(g).toBeGreaterThan(b ?? 255)
    expect(b).toBeGreaterThan(0)
    expect(b).toBeLessThan(255)
  })
})

describe('buildPatch / renderUniverses', () => {
  it('places fixtures at their address in their output universe; unpatched channels and outputs stay 0', () => {
    const show = showWith({
      outputs: [artnet('a'), artnet('b')],
      fixtures: [dmx('f1', 'a', 1, 'dimmer'), dmx('f2', 'a', 10, 'dimmer-rgb'), dmx('f3', 'a', 512, 'dimmer')],
    })
    const patch = buildPatch(show)
    expect(patch.problems).toEqual([])
    const u = renderUniverses(patch, new Map([
      ['f1', st(1)],
      ['f2', st(0.5, 1, 0, 0)],
      ['f3', st(1)],
    ]))
    const a = u.get('a') as Uint8Array
    expect(a.length).toBe(512)
    expect(a[0]).toBe(255)
    expect([...a.subarray(9, 13)]).toEqual([128, 255, 0, 0])
    expect(a[511]).toBe(255)
    expect(a.reduce((n, v) => n + (v > 0 ? 1 : 0), 0)).toBe(4)
    expect([...(u.get('b') as Uint8Array)].every((v) => v === 0)).toBe(true)
  })

  it('skips and reports fixtures that run past 512, reference a missing output or a missing profile', () => {
    const show = showWith({
      outputs: [artnet('a')],
      fixtures: [
        dmx('over', 'a', 510, 'dimmer-rgbw'),
        dmx('noout', 'nope', 1, 'dimmer'),
        dmx('noprof', 'a', 1, 'mystery'),
        dmx('ok', 'a', 509, 'dimmer-rgb'),
        { id: 'ble', name: 'ble', kind: 'ble', driver: 'neewer', deviceName: null, deviceId: null, variant: null },
      ],
    })
    const patch = buildPatch(show)
    expect(patch.fixtures.map((f) => f.fixtureId)).toEqual(['ok'])
    expect(patch.problems.map((p) => p.fixtureId)).toEqual(['over', 'noout', 'noprof'])
    expect(patch.problems.map((p) => p.kind)).toEqual(['overflow', 'missing-output', 'missing-profile'])
    const u = renderUniverses(patch, new Map([['over', st(1)], ['noprof', st(1)], ['ok', st(1)]]))
    expect([...(u.get('a') as Uint8Array).subarray(508)]).toEqual([255, 255, 255, 255])
    expect((u.get('a') as Uint8Array)[0]).toBe(0)
  })

  it('later fixture wins overlapping channels, and the overlap is reported', () => {
    const show = showWith({
      outputs: [artnet('a')],
      fixtures: [dmx('first', 'a', 1, 'rgb'), dmx('second', 'a', 2, 'dimmer')],
    })
    const patch = buildPatch(show)
    expect(patch.problems.map((p) => [p.kind, p.fixtureId, p.overlapRole])).toEqual([
      ['overlap', 'second', 'wins'],
      ['overlap', 'first', 'loses'],
    ])
    const u = renderUniverses(patch, new Map([['first', st(1, 1, 1, 1)], ['second', st(0.2)]]))
    expect([...(u.get('a') as Uint8Array).subarray(0, 3)]).toEqual([255, 51, 255])
  })

  it('uses custom profiles of the show', () => {
    const show = showWith({
      outputs: [artnet('a')],
      fixtures: [dmx('par', 'a', 100, 'my-par')],
      customProfiles: [{ id: 'my-par', name: 'Par', channels: ['red', 'green', 'blue', 'intensity', { fixed: 7 }] }],
    })
    const patch = buildPatch(show)
    const u = renderUniverses(patch, new Map([['par', st(0.5, 0, 1, 0)]]))
    expect([...(u.get('a') as Uint8Array).subarray(99, 104)]).toEqual([0, 255, 0, 128, 7])
  })

  it('a fixture with no state is dark', () => {
    const patch = buildPatch(showWith({ outputs: [artnet('a')], fixtures: [dmx('f', 'a', 1, 'dimmer-rgb')] }))
    expect([...(renderUniverses(patch, new Map()).get('a') as Uint8Array).subarray(0, 4)]).toEqual([0, 255, 255, 255])
  })
})

describe('structured patch problems', () => {
  const named = (id: string, name: string, outputId: string, address: number, profileId: string) => ({ ...dmx(id, outputId, address, profileId), name })

  it('each problem has a kind, the ids involved and the channels, and a message with names, not ids', () => {
    const show = showWith({
      outputs: [{ ...artnet('out-1'), name: 'Stage universe' }],
      fixtures: [
        named('f-over', 'Cyc left', 'out-1', 510, 'dimmer-rgbw'),
        named('f-noout', 'Spot', 'out-gone', 1, 'dimmer'),
        named('f-noprof', 'Par 3', 'out-1', 1, 'mystery'),
        named('f-unnamed', '', 'out-1', 600, 'dimmer'),
      ],
    })
    const problems = buildPatch(show).problems
    expect(problems[0]).toEqual({
      kind: 'overflow',
      fixtureId: 'f-over',
      outputId: 'out-1',
      profileId: 'dimmer-rgbw',
      otherFixtureId: null,
      firstChannel: 510,
      lastChannel: 514,
      overlapRole: null,
      message: 'Cyc left (channels 510-514 on Stage universe) runs past channel 512, so it is not output.',
    })
    expect(problems[1]).toEqual({
      kind: 'missing-output',
      fixtureId: 'f-noout',
      outputId: 'out-gone',
      profileId: 'dimmer',
      otherFixtureId: null,
      firstChannel: null,
      lastChannel: null,
      overlapRole: null,
      message: 'Spot is patched to an output that is not in the show, so it is not output.',
    })
    expect(problems[2]).toMatchObject({ kind: 'missing-profile', fixtureId: 'f-noprof', outputId: 'out-1', profileId: 'mystery' })
    expect(problems[2]?.message).toBe('Par 3 uses a fixture profile that is not in the show ("mystery"), so it is not output.')
    // A fixture without a name is called by its id.
    expect(problems[3]?.message).toMatch(/^f-unnamed /)
    for (const p of problems) expect(p.message).not.toMatch(/out-1|f-over|f-noout|f-noprof/)
  })

  it('an overlap is reported on both fixtures: the later one wins the shared channels, the earlier loses them', () => {
    const show = showWith({
      outputs: [{ ...artnet('out-1'), name: 'Stage universe' }],
      fixtures: [named('a', 'Front wash L', 'out-1', 1, 'dimmer-rgb'), named('b', 'Front wash R', 'out-1', 3, 'rgb')],
    })
    const problems = buildPatch(show).problems
    expect(problems).toHaveLength(2)
    const wins = problems.find((p) => p.fixtureId === 'b')
    const loses = problems.find((p) => p.fixtureId === 'a')
    expect(wins).toEqual({
      kind: 'overlap',
      fixtureId: 'b',
      otherFixtureId: 'a',
      outputId: 'out-1',
      profileId: 'rgb',
      firstChannel: 3,
      lastChannel: 4,
      overlapRole: 'wins',
      message: 'Front wash R shares channels 3-4 on Stage universe with Front wash L and wins them (it comes later in the patch).',
    })
    expect(loses).toEqual({
      kind: 'overlap',
      fixtureId: 'a',
      otherFixtureId: 'b',
      outputId: 'out-1',
      profileId: 'dimmer-rgb',
      firstChannel: 3,
      lastChannel: 4,
      overlapRole: 'loses',
      message: 'Front wash L shares channels 3-4 on Stage universe with Front wash R and loses them (Front wash R comes later in the patch).',
    })
  })
})
