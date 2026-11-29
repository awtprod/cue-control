import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createArtNetOutput, createEnttecOutput, createSacnOutput } from '../../../src/shared/defaults'
import { parseShowJson, serializeShow } from '../../../src/shared/load'
import { DmxOutputSchema } from '../../../src/shared/schema'

describe('DMX output enabled switch (schema and factories)', () => {
  it('a file without the field loads enabled, so existing shows keep working', () => {
    expect(DmxOutputSchema.parse({ id: 'a', kind: 'artnet', host: '10.0.0.9', universe: 1 })).toMatchObject({ enabled: true })
    expect(DmxOutputSchema.parse({ id: 's', kind: 'sacn', universe: 1 })).toMatchObject({ enabled: true })
    expect(DmxOutputSchema.parse({ id: 'e', kind: 'enttec-pro', portPath: 'COM3' })).toMatchObject({ enabled: true })
    expect(DmxOutputSchema.parse({ id: 'a', kind: 'artnet', host: '10.0.0.9', universe: 1, enabled: false })).toMatchObject({ enabled: false })
  })

  it('a new output from the factories is switched off, and already in stored form', () => {
    for (const o of [createArtNetOutput(), createSacnOutput(), createEnttecOutput('/dev/ttyUSB0')]) {
      expect(o.enabled).toBe(false)
      expect(DmxOutputSchema.parse(o)).toEqual(o)
    }
    expect(createArtNetOutput()).toMatchObject({ kind: 'artnet', host: '255.255.255.255', universe: 1, interfaceAddress: null })
    expect(createSacnOutput()).toMatchObject({ kind: 'sacn', host: null, universe: 1, priority: 100 })
    expect(createArtNetOutput().id).not.toBe(createArtNetOutput().id)
  })

  it('the demo show never transmits by itself: its Art-Net output is switched off', () => {
    const show = parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))
    expect(show.lighting.outputs.map((o) => [o.kind, o.enabled])).toEqual([['artnet', false]])
  })
})

describe('saved device identity (review findings 7 and 11): files from before it load unchanged in meaning', () => {
  const old = {
    version: 1,
    id: 'old-show',
    lighting: {
      outputs: [{ id: 'usb', kind: 'enttec-pro', portPath: 'COM3' }],
      fixtures: [{ id: 'key', kind: 'ble', driver: 'neewer', deviceName: 'NW-RGB660' }],
    },
  }

  it('an Enttec output without a serial number is saved by port name only; a Bluetooth fixture without an id by name only', () => {
    const show = parseShowJson(JSON.stringify(old))
    expect(show.lighting.outputs[0]).toMatchObject({ kind: 'enttec-pro', portPath: 'COM3', serialNumber: null, enabled: true })
    expect(show.lighting.fixtures[0]).toMatchObject({ kind: 'ble', deviceName: 'NW-RGB660', deviceId: null, variant: null })
  })

  it('both survive a save and reopen once set, and an empty string is not an identity', () => {
    const show = parseShowJson(JSON.stringify(old))
    const output = show.lighting.outputs[0]
    const fixture = show.lighting.fixtures[0]
    if (output?.kind !== 'enttec-pro' || fixture?.kind !== 'ble') throw new Error('unreachable')
    const locked = { ...show, lighting: { ...show.lighting, outputs: [{ ...output, serialNumber: 'EN123' }], fixtures: [{ ...fixture, deviceId: 'AA:BB:CC:00:00:01' }] } }
    const reopened = parseShowJson(serializeShow(locked))
    expect(reopened.lighting.outputs[0]).toMatchObject({ serialNumber: 'EN123' })
    expect(reopened.lighting.fixtures[0]).toMatchObject({ deviceId: 'AA:BB:CC:00:00:01' })
    expect(createEnttecOutput('COM3', undefined, 'EN123')).toMatchObject({ portPath: 'COM3', serialNumber: 'EN123', enabled: false })
    expect(DmxOutputSchema.safeParse({ id: 'e', kind: 'enttec-pro', portPath: 'COM3', serialNumber: '' }).success).toBe(false)
  })
})
