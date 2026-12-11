// How the control window words this computer's Spotify connection (DESIGN.md 4.9).

import type { Show } from '../../../shared/schema'
import type { SpotifyDevice, SpotifyStatus } from '../../../shared/spotify'

export interface SpotifyView {
  state: SpotifyStatus['state'] | 'unknown'
  /** The badge colour, the same tones as the DMX output health badges. */
  tone: 'ok' | 'busy' | 'bad' | 'off'
  text: string
}

export function spotifyView(status: SpotifyStatus | null): SpotifyView {
  if (status === null) return { state: 'unknown', tone: 'busy', text: 'Spotify: checking…' }
  switch (status.state) {
    case 'no-client-id':
      return { state: status.state, tone: 'off', text: 'Spotify is not set up on this computer' }
    case 'disconnected':
      return { state: status.state, tone: 'bad', text: status.error ?? 'Spotify is not connected' }
    case 'connecting':
      return { state: status.state, tone: 'busy', text: 'Waiting for the Spotify sign-in in your browser…' }
    case 'connected': {
      const a = status.account
      if (a === null) return { state: status.state, tone: 'ok', text: 'Connected to Spotify' }
      const who = a.displayName ?? 'your account'
      if (!a.premium) return { state: status.state, tone: 'bad', text: `Connected as ${who}, but not Premium: Spotify only lets Premium accounts be controlled` }
      return { state: status.state, tone: 'ok', text: `Connected as ${who} (Premium)` }
    }
  }
}

/** Device names to offer: those Spotify listed, then the cue's own choice if it is not among them now. */
export function spotifyDeviceOptions(devices: readonly SpotifyDevice[] | null, current: string | null): Array<{ name: string; listed: boolean; active: boolean }> {
  const out: Array<{ name: string; listed: boolean; active: boolean }> = []
  for (const d of devices ?? []) if (!out.some((o) => o.name === d.name)) out.push({ name: d.name, listed: true, active: d.isActive })
  if (current !== null && !out.some((o) => o.name === current)) out.push({ name: current, listed: false, active: false })
  return out
}

export function showUsesSpotify(show: Show): boolean {
  return show.scenes.some((s) => s.cues.some((q) => q.type === 'spotify'))
}
