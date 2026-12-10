// Spotify cues (DESIGN.md 4.9): what a pasted link means, and the shapes main and the control
// window share. No Electron and no I/O here.
//
// Cue Control never plays Spotify audio itself (Spotify's audio is DRM-protected). A Spotify cue
// remote-controls the operator's own Spotify app through the Spotify Web API (Spotify Connect):
// sound comes out of whatever device Spotify plays on.

/** The playlist or album a link points at. `uri` is the normalised `spotify:<kind>:<id>` form. */
export interface SpotifyLink {
  kind: 'playlist' | 'album'
  id: string
  uri: string
}

/** Spotify ids are 22 base-62 characters. */
const ID = '[A-Za-z0-9]{22}'
const URI_RE = new RegExp(`^spotify:(?:user:[^:\\s]+:)?(playlist|album):(${ID})$`)
const WEB_HOSTS = new Set(['open.spotify.com', 'play.spotify.com'])
const PATH_RE = new RegExp(`^/(?:intl-[A-Za-z-]+/)?(?:(?:embed|user/[^/]+)/)?(playlist|album)/(${ID})/?$`)

/**
 * Read a playlist or album link as a person pastes it: `https://open.spotify.com/playlist/<id>?si=...`
 * (also with an `intl-xx/` prefix, an `embed/` or legacy `user/<name>/` path, or without the
 * scheme), `spotify:playlist:<id>` (also the legacy `spotify:user:<name>:playlist:<id>`), and the
 * same for albums. Anything else (a track, an artist, a `spotify.link` short link, which needs a
 * network lookup) is null.
 */
export function parseSpotifyLink(text: string): SpotifyLink | null {
  const s = text.trim()
  if (s === '' || s.length > 2_000) return null
  const uri = URI_RE.exec(s)
  if (uri) return link(uri[1] as SpotifyLink['kind'], uri[2] as string)
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (!WEB_HOSTS.has(url.hostname.toLowerCase())) return null
  const m = PATH_RE.exec(url.pathname)
  return m ? link(m[1] as SpotifyLink['kind'], m[2] as string) : null
}

function link(kind: SpotifyLink['kind'], id: string): SpotifyLink {
  return { kind, id, uri: `spotify:${kind}:${id}` }
}

/** The text stored for what was typed: the normalised URI when it is a link we understand, else as typed. */
export function normaliseSpotifyLink(text: string): string {
  return parseSpotifyLink(text)?.uri ?? text.trim()
}

/** The open.spotify.com page for a normalised URI (for "Open in Spotify"), null when it is not one. */
export function spotifyWebUrl(uri: string): string | null {
  const l = parseSpotifyLink(uri)
  return l ? `https://open.spotify.com/${l.kind}/${l.id}` : null
}

/**
 * The redirect URI the operator registers in their Spotify app. Spotify requires a loopback IP
 * (`localhost` is refused) with an explicit port; for PKCE it accepts any port at run time as long
 * as the path matches, so if this port is taken the app listens on a free one instead.
 */
export const SPOTIFY_REDIRECT_PORT = 43_819
export const SPOTIFY_REDIRECT_PATH = '/callback'
export const SPOTIFY_REDIRECT_URI = `http://127.0.0.1:${SPOTIFY_REDIRECT_PORT}${SPOTIFY_REDIRECT_PATH}`
/** Only what the cue needs: read the player's devices and state, and control playback. */
export const SPOTIFY_SCOPES = ['user-read-playback-state', 'user-modify-playback-state'] as const
export const SPOTIFY_DASHBOARD_URL = 'https://developer.spotify.com/dashboard'
/** A Spotify app's Client ID: 32 hex characters (checked loosely: letters and digits). */
export const SPOTIFY_CLIENT_ID_RE = /^[A-Za-z0-9]{16,64}$/

/** A Spotify Connect device, as GET /me/player/devices reports it. */
export interface SpotifyDevice {
  id: string | null
  name: string
  type: string
  isActive: boolean
  isRestricted: boolean
  supportsVolume: boolean
  volumePercent: number | null
}

/**
 * The machine's Spotify connection (app-level, not part of the show), as main knows it.
 * 'no-client-id': nothing set up yet. 'disconnected': a Client ID but no sign-in. 'connecting':
 * waiting for the browser sign-in. 'connected': signed in (tokens are held by main only).
 */
export interface SpotifyStatus {
  state: 'no-client-id' | 'disconnected' | 'connecting' | 'connected'
  clientId: string | null
  /** The exact URI to add to the Spotify app's Redirect URIs. */
  redirectUri: string
  /** The signed-in account; null until known. `premium` is from `product`. */
  account: { displayName: string | null; product: string | null; premium: boolean } | null
  /**
   * True when the sign-in is kept across restarts (encrypted with the system's keychain). False:
   * the system offers no encryption here, so the sign-in lives in memory only and Connect is
   * needed again after Cue Control restarts.
   */
  persistent: boolean
  /** The last connection problem (sign-in failed, the sign-in expired). */
  error: string | null
  /** Devices from the last refresh, null when never listed. */
  devices: SpotifyDevice[] | null
  devicesError: string | null
}

/** `spotify.test` / `spotify.testStop`. */
export type SpotifyTestResult = { ok: true; message: string } | { ok: false; error: string }
export type SpotifyConnectResult = { ok: true; status: SpotifyStatus } | { ok: false; error: string; status: SpotifyStatus }
