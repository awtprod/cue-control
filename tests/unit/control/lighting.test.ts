// Lighting integration: health words, merged patch problems, colour capabilities, Bluetooth slot edits.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPatch, CCT_COOL_K, CCT_DEFAULT_K, CCT_WARM_K } from '../../../src/main/lighting/patch'
import { CCT_CHANNEL_COOL_K, CCT_CHANNEL_DEFAULT_K, CCT_CHANNEL_WARM_K } from '../../../src/shared/cct'
import { CCT_CHANNEL_MAX_K, CCT_CHANNEL_MIN_K, colourCaps, colourModeOf, colourModes, describeHealth, describeIdentify, describeTest, fixturePatchProblems, withCct, withColourMode } from '../../../src/renderer/control/model/lighting'
import { sendTarget } from '../../../src/renderer/control/model/setup'
import { createArtNetOutput, createEnttecOutput, createSacnOutput } from '../../../src/shared/defaults'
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
    expect(describeHealth(h('off'), 'artnet')).toEqual({ tone: 'off', text: 'Off: nothing is sent' })
    expect(describeHealth(h('opening'))).toEqual({ tone: 'busy', text: 'Starting…' })
    expect(describeHealth(h('ok'))).toEqual({ tone: 'ok', text: 'Working' })
    // A network output only knows it sent the packet (item 10).
    expect(describeHealth(h('ok'), 'artnet')).toEqual({ tone: 'ok', text: 'Sending' })
    expect(describeHealth(h('ok'), 'sacn')).toEqual({ tone: 'ok', text: 'Sending' })
    expect(describeHealth(h('ok'), 'enttec-pro')).toEqual({ tone: 'ok', text: 'Working' })
    expect(describeHealth(h('failing', 'send ENETUNREACH 10.0.0.9:6454'))).toEqual({ tone: 'bad', text: 'Not reachable, still sending: send ENETUNREACH 10.0.0.9:6454' })
    expect(describeHealth(h('retrying', 'port not found', 4_200))).toEqual({ tone: 'bad', text: 'Retrying in 5 s: port not found' })
    expect(describeHealth(h('retrying', null, 300)).text).toBe('Retrying in 1 s')
  })
})

describe('fixture patch problems come from the backend’s structured report', () => {
  it('an overlap shows once on each of the two fixtures, in the backend’s words (names, not ids)', () => {
    const show = withFixtures(demo(), (fs) => fs.map((f) => (f.id === 'fx-front-r' && f.kind === 'dmx' ? { ...f, address: 1 } : f)))
    const backend = buildPatch(show).problems
    const left = fixturePatchProblems(show, fixture(show, 'fx-front-l'), backend)
    const right = fixturePatchProblems(show, fixture(show, 'fx-front-r'), backend)
    expect(left).toHaveLength(1)
    expect(right).toHaveLength(1)
    expect(left[0]).toContain('Front wash R')
    expect(right[0]).toContain('Front wash L')
    for (const m of [...left, ...right]) expect(m).not.toMatch(/fx-front|dmx-artnet/)
    expect(fixturePatchProblems(demo(), fixture(demo(), 'fx-back'), buildPatch(demo()).problems)).toEqual([])
  })

  it('missing output, unknown profile and past channel 512: one message each; the show’s checks stand in before the first frame', () => {
    const show = withFixtures(demo(), (fs) => [
      ...fs,
      { id: 'fx-lost', name: 'Lost', kind: 'dmx', outputId: 'gone', address: 1, profileId: 'dimmer' },
      { id: 'fx-odd', name: 'Odd', kind: 'dmx', outputId: 'dmx-artnet', address: 300, profileId: 'nope' },
      { id: 'fx-far', name: 'Far', kind: 'dmx', outputId: 'dmx-artnet', address: 511, profileId: 'rgbw' },
    ])
    const backend = buildPatch(show).problems
    for (const id of ['fx-lost', 'fx-odd', 'fx-far']) {
      expect(fixturePatchProblems(show, fixture(show, id), backend)).toHaveLength(1)
      expect(fixturePatchProblems(show, fixture(show, id), null)).toHaveLength(1)
    }
    expect(backend.map((p) => p.kind).sort()).toEqual(['missing-output', 'missing-profile', 'overflow'])
  })
})

describe('the Sending switch says where an output sends (item 3)', () => {
  it('names broadcast and multicast as everyone on the network', () => {
    const art = { ...createArtNetOutput(), host: '255.255.255.255', universe: 1 }
    expect(sendTarget(art)).toBe('everyone on this network (broadcast to 255.255.255.255), Art-Net universe 1')
    expect(sendTarget({ ...art, host: '10.0.0.255' })).toContain('everyone on this network')
    expect(sendTarget({ ...art, host: '10.0.0.7' })).toBe('the device at 10.0.0.7, Art-Net universe 1')
    expect(sendTarget(createSacnOutput())).toBe('everyone on this network listening to sACN universe 1 (multicast)')
    expect(sendTarget(createEnttecOutput('COM3'))).toBe('the USB interface on COM3')
  })
})

describe('the Test button says what was proved', () => {
  it('words each proof', () => {
    expect(describeTest({ ok: true, proof: 'sending', message: 'x' })).toEqual({ ok: true, text: 'Test passed: a frame left this computer (nothing confirms a receiver got it).' })
    expect(describeTest({ ok: true, proof: 'port-accepting', message: 'x' })).toEqual({ ok: true, text: 'Test passed: the USB port is open and took a frame.' })
    expect(describeTest({ ok: false, error: 'Port not found' })).toEqual({ ok: false, text: 'Test failed: Port not found' })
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
    // The editor's range is the encoder's own (src/main/lighting/patch.ts), through src/shared/cct.ts.
    expect([CCT_CHANNEL_MIN_K, CCT_CHANNEL_MAX_K]).toEqual([CCT_WARM_K, CCT_COOL_K])
    expect([CCT_CHANNEL_WARM_K, CCT_CHANNEL_COOL_K, CCT_CHANNEL_DEFAULT_K]).toEqual([CCT_WARM_K, CCT_COOL_K, CCT_DEFAULT_K])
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

describe('the Identify result in words (review finding 17)', () => {
  it('a request is called a request, and a refusal says why nothing was sent', () => {
    expect(describeIdentify({ ok: true, message: 'Sent to output "Front": flash at full for 3 s. Nothing confirms that the light received it.' })).toEqual({
      bad: false,
      text: 'Identify requested. Sent to output "Front": flash at full for 3 s. Nothing confirms that the light received it.',
    })
    expect(describeIdentify({ ok: false, error: 'Output "Front" is switched off, so nothing is sent. Switch Sending on to identify this light.' })).toEqual({
      bad: true,
      text: 'Identify not sent: Output "Front" is switched off, so nothing is sent. Switch Sending on to identify this light.',
    })
  })
})
