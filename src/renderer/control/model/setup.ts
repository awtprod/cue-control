// Pure helpers for the setup view: new outputs and fixtures, DMX footprints.

import { findProfile } from '../../../shared/fixtures'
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
 * A network output of a kind, keeping id and name when converting an existing one. Every output
 * these helpers return passes the show schema as it is (nothing for main to reject or clamp).
 */
export function dmxOutputOfKind(kind: NetworkKind, base?: Pick<DmxOutput, 'id' | 'name'>): DmxOutput {
  const id = base?.id ?? newId()
  const name = base?.name ?? ''
  // Switching between Art-Net and sACN keeps the chosen network adapter.
  const interfaceAddress = base && 'interfaceAddress' in base && typeof base.interfaceAddress === 'string' ? base.interfaceAddress : null
  switch (kind) {
    case 'artnet':
      return { id, name: name || 'Art-Net', kind, host: '255.255.255.255', universe: 0, interfaceAddress }
    case 'sacn':
      return { id, name: name || 'sACN', kind, universe: 1, host: null, priority: 100, interfaceAddress }
  }
}

/** An Enttec USB output. It needs a port, so there is none until one has been chosen or typed. */
export function enttecOutput(portPath: string, base?: Pick<DmxOutput, 'id' | 'name'>): DmxOutput | null {
  const port = portPath.trim()
  if (port === '') return null
  return { id: base?.id ?? newId(), name: base?.name || 'Enttec USB', kind: 'enttec-pro', portPath: port }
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
  return { id: newId(), name: `Bluetooth light ${show.lighting.fixtures.length + 1}`, kind: 'ble', driver: 'neewer', deviceName: null, variant: null }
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

/** Set a Bluetooth fixture's device name or model; the same value again changes nothing (no empty undo step). */
export function setBleField(show: Show, fixtureId: string, field: 'deviceName' | 'variant', value: string | null): Show {
  const f = show.lighting.fixtures.find((x) => x.id === fixtureId)
  if (!f || f.kind !== 'ble' || f[field] === value) return show
  const fixtures = show.lighting.fixtures.map((x) => (x.id === fixtureId && x.kind === 'ble' ? { ...x, [field]: value } : x))
  return { ...show, lighting: { ...show.lighting, fixtures } }
}
