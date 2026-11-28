import type { ChannelRole, FixtureProfile, Show } from './schema'

/** Built-in fixture profiles. Their ids are stored in show files and must never change. */
export const BUILT_IN_PROFILES: readonly FixtureProfile[] = Object.freeze([
  { id: 'dimmer', name: 'Dimmer', channels: ['intensity'] },
  { id: 'rgb', name: 'RGB', channels: ['red', 'green', 'blue'] },
  { id: 'rgbw', name: 'RGBW', channels: ['red', 'green', 'blue', 'white'] },
  { id: 'dimmer-rgb', name: 'Dimmer + RGB', channels: ['intensity', 'red', 'green', 'blue'] },
  { id: 'dimmer-rgbw', name: 'Dimmer + RGBW', channels: ['intensity', 'red', 'green', 'blue', 'white'] },
  { id: 'rgba', name: 'RGBA', channels: ['red', 'green', 'blue', 'amber'] },
  { id: 'dimmer-cct', name: 'Dimmer + CCT', channels: ['intensity', 'cct'] },
] satisfies FixtureProfile[])

export const BUILT_IN_PROFILE_IDS: ReadonlySet<string> = new Set(BUILT_IN_PROFILES.map((p) => p.id))

/** Look up a profile by id: custom profiles of the show first, then built-ins. */
export function findProfile(show: Pick<Show, 'lighting'>, profileId: string): FixtureProfile | null {
  return (
    show.lighting.customProfiles.find((p) => p.id === profileId) ??
    BUILT_IN_PROFILES.find((p) => p.id === profileId) ??
    null
  )
}

const COLOUR_ROLES: ReadonlySet<ChannelRole> = new Set<ChannelRole>(['red', 'green', 'blue', 'white', 'amber', 'cct'])

export function hasIntensityChannel(profile: FixtureProfile): boolean {
  return profile.channels.includes('intensity')
}

export function hasColourChannels(profile: FixtureProfile): boolean {
  return profile.channels.some((c) => typeof c === 'string' && COLOUR_ROLES.has(c))
}
