// Pure helpers for the setup view: new outputs and fixtures, DMX footprints.

import { findProfile } from '../../../shared/fixtures'
import { createArtNetOutput, createEnttecOutput, createSacnOutput } from '../../../shared/defaults'
import { newId } from '../../../shared/ids'
import { DMX_UNIVERSE_SIZE, type DmxOutput, type Fixture, type FixtureProfile, type Show } from '../../../shared/schema'

export type DmxKind = DmxOutput['kind']

export const DMX_KIND_LABEL: Record<DmxKind, string> = {
  artnet: 'Art-Net (network)',
  sacn: 'sACN / E1.31 (network)',
  'enttec-pro': 'Enttec DMX USB Pro (USB)',
}

export type NetworkKind = 'artnet' | 'sacn'

/**
 * A network output of a kind, made by the shared factories (src/shared/defaults.ts), keeping id and
 * name when converting an existing one. New and converted outputs are switched off: nothing is sent
 * until the operator turns Sending on (a converted output sends somewhere new). Every output these
 * helpers return passes the show schema as it is.
 */
export function dmxOutputOfKind(kind: NetworkKind, base?: Pick<DmxOutput, 'id' | 'name'>): DmxOutput {
  const made = kind === 'artnet' ? createArtNetOutput() : createSacnOutput()
  // Switching between Art-Net and sACN keeps the chosen network adapter.
  const interfaceAddress = base && 'interfaceAddress' in base && typeof base.interfaceAddress === 'string' ? base.interfaceAddress : null
  return { ...made, id: base?.id ?? made.id, name: base?.name || made.name, interfaceAddress, enabled: false }
}

/** An Enttec USB output, switched off. It needs a port, so there is none until one has been chosen or typed. */
export function enttecOutput(portPath: string, base?: Pick<DmxOutput, 'id' | 'name'>, serialNumber: string | null = null): DmxOutput | null {
  const port = portPath.trim()
  if (port === '') return null
  const made = createEnttecOutput(port, undefined, serialNumber)
  return { ...made, id: base?.id ?? made.id, name: base?.name || made.name, enabled: false }
}

/** Where an output sends, in words, for the line under its Sending switch. */
export function sendTarget(o: DmxOutput): string {
  switch (o.kind) {
    case 'artnet':
      return o.host === '255.255.255.255' || o.host.endsWith('.255')
        ? `everyone on this network (broadcast to ${o.host}), Art-Net universe ${o.universe}`
        : `the device at ${o.host}, Art-Net universe ${o.universe}`
    case 'sacn':
      return o.host === null ? `everyone on this network listening to sACN universe ${o.universe} (multicast)` : `the device at ${o.host}, sACN universe ${o.universe}`
    case 'enttec-pro':
      return `the USB interface on ${o.portPath}`
  }
}

/** The first free address on an output that fits `channels` channels, or 1. */
export function firstFreeAddress(show: Show, outputId: string, channels: number): number {
  const used = new Array<boolean>(DMX_UNIVERSE_SIZE + 1).fill(false)
  for (const f of show.lighting.fixtures) {
    if (f.kind !== 'dmx' || f.outputId !== outputId) continue
    const n = findProfile(show, f.profileId)?.channels.length ?? 1
    for (let a = f.address; a < f.address + n && a <= DMX_UNIVERSE_SIZE; a++) used[a] = true
  }
  for (let a = 1; a + channels - 1 <= DMX_UNIVERSE_SIZE; a++) {
    let ok = true
    for (let k = a; k < a + channels; k++) if (used[k]) ok = false
    if (ok) return a
  }
  return 1
}

export function newDmxFixture(show: Show, profileId = 'dimmer'): Fixture {
  const outputId = show.lighting.outputs[0]?.id ?? ''
  const channels = findProfile(show, profileId)?.channels.length ?? 1
  return {
    id: newId(),
    name: `Light ${show.lighting.fixtures.length + 1}`,
    kind: 'dmx',
    outputId,
    address: firstFreeAddress(show, outputId, channels),
    profileId,
  }
}

export function newBleFixture(show: Show): Fixture {
  return { id: newId(), name: `Bluetooth light ${show.lighting.fixtures.length + 1}`, kind: 'ble', driver: 'neewer', deviceName: null, deviceId: null, variant: null }
}

export function newProfile(): FixtureProfile {
  return { id: newId(), name: 'Custom profile', channels: ['intensity'] }
}

/** First and last channel a DMX fixture occupies, or null for Bluetooth / unknown profiles. */
export function footprint(show: Show, f: Fixture): { first: number; last: number } | null {
  if (f.kind !== 'dmx') return null
  const p = findProfile(show, f.profileId)
  if (!p) return null
  return { first: f.address, last: f.address + p.channels.length - 1 }
}

/**
 * Set which Bluetooth unit a fixture uses: its advertised name and the system's id for it, in one
 * edit. Both null = forget it. The same values again change nothing (no empty undo step).
 */
export function setBleDevice(show: Show, fixtureId: string, deviceName: string | null, deviceId: string | null): Show {
  const f = show.lighting.fixtures.find((x) => x.id === fixtureId)
  if (!f || f.kind !== 'ble' || (f.deviceName === deviceName && f.deviceId === deviceId)) return show
  const fixtures = show.lighting.fixtures.map((x) => (x.id === fixtureId && x.kind === 'ble' ? { ...x, deviceName, deviceId } : x))
  return { ...show, lighting: { ...show.lighting, fixtures } }
}

/** Set a Bluetooth fixture's device name or model; the same value again changes nothing (no empty undo step). */
export function setBleField(show: Show, fixtureId: string, field: 'deviceName' | 'variant', value: string | null): Show {
  const f = show.lighting.fixtures.find((x) => x.id === fixtureId)
  if (!f || f.kind !== 'ble' || f[field] === value) return show
  const fixtures = show.lighting.fixtures.map((x) => (x.id === fixtureId && x.kind === 'ble' ? { ...x, [field]: value } : x))
  return { ...show, lighting: { ...show.lighting, fixtures } }
}
