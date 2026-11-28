// Pure helpers for the setup view: new outputs and fixtures, DMX footprints and overlaps.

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
  switch (kind) {
    case 'artnet':
      return { id, name: name || 'Art-Net', kind, host: '255.255.255.255', universe: 0 }
    case 'sacn':
      return { id, name: name || 'sACN', kind, universe: 1, host: null, priority: 100 }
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

/** For each DMX fixture, the other fixtures whose channels overlap its own on the same output. */
export function overlaps(show: Show): Map<string, Fixture[]> {
  const out = new Map<string, Fixture[]>()
  const dmx = show.lighting.fixtures.filter((f) => f.kind === 'dmx')
  for (const a of dmx) {
    const fa = footprint(show, a)
    if (!fa || a.kind !== 'dmx') continue
    for (const b of dmx) {
      if (a === b || b.kind !== 'dmx' || a.outputId !== b.outputId) continue
      const fb = footprint(show, b)
      if (fb && fa.first <= fb.last && fb.first <= fa.last) {
        const list = out.get(a.id) ?? []
        list.push(b)
        out.set(a.id, list)
      }
    }
  }
  return out
}
