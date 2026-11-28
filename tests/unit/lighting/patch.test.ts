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
        { id: 'ble', name: 'ble', kind: 'ble', driver: 'neewer', deviceName: null, variant: null },
      ],
    })
    const patch = buildPatch(show)
    expect(patch.fixtures.map((f) => f.fixtureId)).toEqual(['ok'])
    expect(patch.problems.map((p) => p.fixtureId)).toEqual(['over', 'noout', 'noprof'])
    expect(patch.problems[0]?.message).toMatch(/past channel 512/)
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
    expect(patch.problems).toEqual([{ fixtureId: 'second', message: expect.stringMatching(/Overlaps fixture "first"/) as string }])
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
