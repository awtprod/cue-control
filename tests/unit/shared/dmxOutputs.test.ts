import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createArtNetOutput, createEnttecOutput, createSacnOutput } from '../../../src/shared/defaults'
import { parseShowJson } from '../../../src/shared/load'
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
