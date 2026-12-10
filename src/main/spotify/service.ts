// This computer's Spotify connection (DESIGN.md 4.9): the Client ID, the sign-in, the account and
// its devices, and what the control window may ask about them. No Electron here: index.ts passes
// the browser, the file and the fetch.

import type { SpotifyConnectResult, SpotifyDevice, SpotifyStatus } from '../../shared/spotify'
import { parseSpotifyLink, SPOTIFY_REDIRECT_PORT, SPOTIFY_REDIRECT_URI } from '../../shared/spotify'
import { SpotifyError, SpotifySession, type FetchLike, type SpotifyUrls } from './api'
import { authorize, type AuthorizeOptions } from './auth'
import { toDevice } from './player'
import type { SpotifyStore } from './store'

/** Failures that say nothing about the playlist itself. */
const TRANSIENT: ReadonlySet<string> = new Set(['network', 'not-connected', 'auth', 'rate-limited', 'server'])

export interface SpotifyServiceDeps {
  fetch: FetchLike
  urls: SpotifyUrls
  store: SpotifyStore
  /** Opens a URL in the system browser. */
  openExternal(url: string): Promise<void>
  publish(status: SpotifyStatus): void
  now(): number
  log: { info(m: string): void; warn(m: string): void }
  /** Tests: the port to wait for the sign-in on, and a hook once it listens. */
  auth?: Pick<AuthorizeOptions, 'port' | 'onListening' | 'timeoutMs'>
}

export class SpotifyService {
  readonly session: SpotifySession
  private status: SpotifyStatus
  private connecting: AbortController | null = null
  private readonly names = new Map<string, string>()

  constructor(private readonly deps: SpotifyServiceDeps) {
    this.session = new SpotifySession({
      fetch: deps.fetch,
      urls: deps.urls,
      now: () => deps.now(),
      log: deps.log,
      onRefreshToken: (token) => {
        void deps.store.setRefreshToken(token)
        if (token === null) this.update({ state: this.status.clientId === null ? 'no-client-id' : 'disconnected', account: null, error: 'The Spotify sign-in has expired or was revoked: Connect again.' })
      },
    })
    this.status = {
      state: 'no-client-id',
      clientId: null,
      redirectUri: SPOTIFY_REDIRECT_URI,
      account: null,
      persistent: deps.store.persistent,
      error: null,
      devices: null,
      devicesError: null,
    }
  }

  /** Read the saved setup and, when signed in, the account (in the background). */
  start(): void {
    const saved = this.deps.store.load()
    if (saved.clientId === null) {
      this.update({ state: 'no-client-id' })
      return
    }
    if (saved.refreshToken === null) {
      this.update({ state: 'disconnected', clientId: saved.clientId })
      return
    }
    this.session.restore(saved.clientId, saved.refreshToken)
    this.update({ state: 'connected', clientId: saved.clientId })
    void this.loadAccount()
  }

  current(): SpotifyStatus {
    return this.status
  }

  private update(patch: Partial<SpotifyStatus>): SpotifyStatus {
    this.status = { ...this.status, ...patch, persistent: this.deps.store.persistent }
    this.deps.publish(this.status)
    return this.status
  }

  async setClientId(clientId: string): Promise<SpotifyStatus> {
    const id = clientId.trim() === '' ? null : clientId.trim()
    if (id === this.status.clientId) return this.status
    this.connecting?.abort()
    this.session.clear()
    await this.deps.store.setClientId(id)
    await this.deps.store.setRefreshToken(null)
    return this.update({ state: id === null ? 'no-client-id' : 'disconnected', clientId: id, account: null, error: null, devices: null, devicesError: null })
  }

  /** The browser sign-in, then the account and its devices. One at a time: a second Connect replaces the first. */
  async connect(): Promise<SpotifyConnectResult> {
    const clientId = this.status.clientId
    if (clientId === null) return { ok: false, error: 'Add the Client ID of your Spotify app first.', status: this.status }
    this.connecting?.abort()
    const ctrl = new AbortController()
    this.connecting = ctrl
    this.update({ state: 'connecting', error: null })
    const outcome = await authorize({
      accounts: this.deps.urls.accounts,
      clientId,
      open: (url) => this.deps.openExternal(url),
      signal: ctrl.signal,
      port: this.deps.auth?.port ?? SPOTIFY_REDIRECT_PORT,
      ...(this.deps.auth?.onListening ? { onListening: this.deps.auth.onListening } : {}),
      ...(this.deps.auth?.timeoutMs !== undefined ? { timeoutMs: this.deps.auth.timeoutMs } : {}),
    })
    const stale = () => this.connecting !== ctrl || this.status.clientId !== clientId
    const fail = (error: string): SpotifyConnectResult => {
      if (stale()) return { ok: false, error, status: this.status }
      this.connecting = null
      const signedIn = this.session.connected
      return { ok: false, error, status: this.update({ state: signedIn ? 'connected' : 'disconnected', error }) }
    }
    if (!outcome.ok) return fail(outcome.error)
    if (stale()) return { ok: false, error: 'Connect was replaced.', status: this.status }
    try {
      await this.session.exchangeCode(clientId, outcome.code, outcome.verifier, outcome.redirectUri)
    } catch (err) {
      return fail(err instanceof SpotifyError ? err.message : `Spotify sign-in failed: ${(err as Error).message}`)
    }
    if (stale()) return { ok: false, error: 'Connect was replaced.', status: this.status }
    this.connecting = null
    this.update({ state: 'connected', error: null })
    this.deps.log.info('spotify: connected')
    await this.loadAccount()
    await this.refreshDevices()
    return { ok: true, status: this.status }
  }

  cancelConnect(): void {
    this.connecting?.abort()
  }

  async disconnect(): Promise<SpotifyStatus> {
    this.connecting?.abort()
    this.connecting = null
    this.session.clear()
    await this.deps.store.setRefreshToken(null)
    return this.update({ state: this.status.clientId === null ? 'no-client-id' : 'disconnected', account: null, error: null, devices: null, devicesError: null })
  }

  private async loadAccount(): Promise<void> {
    try {
      const me = await this.session.call<{ display_name?: unknown; product?: unknown }>({ method: 'GET', path: '/me' })
      const product = typeof me?.product === 'string' ? me.product : null
      this.update({ account: { displayName: typeof me?.display_name === 'string' ? me.display_name : null, product, premium: product === 'premium' }, error: null })
    } catch (err) {
      this.deps.log.warn(`spotify: could not read the account: ${(err as Error).message}`)
      if (this.session.connected) this.update({ error: (err as Error).message })
    }
  }

  async refreshDevices(): Promise<SpotifyStatus> {
    if (!this.session.connected) return this.update({ devices: null, devicesError: 'Spotify is not connected.' })
    try {
      const answer = await this.session.call<{ devices?: unknown[] }>({ method: 'GET', path: '/me/player/devices' })
      return this.setDevices((answer?.devices ?? []).map((d) => toDevice(d as Parameters<typeof toDevice>[0])))
    } catch (err) {
      return this.update({ devicesError: (err as Error).message })
    }
  }

  /** A cue listed the devices while it started: keep Setup's list current. */
  setDevices(devices: SpotifyDevice[]): SpotifyStatus {
    return this.update({ devices, devicesError: null })
  }

  /**
   * Playlist and album names for the cue list (cached for this run). Unknown: null. A name that
   * could not be asked for now (no network, rate limit) is left out, so it is asked again later.
   * Names are nice to have: nothing is asked while Spotify's rate limit runs (it is shared with the
   * player, whose cues matter more), and the first 429 ends the lookup.
   */
  async lookup(uris: readonly string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {}
    for (const uri of new Set(uris)) {
      const link = parseSpotifyLink(uri)
      if (link === null || link.uri !== uri) continue
      const known = this.names.get(uri)
      if (known !== undefined) {
        out[uri] = known
        continue
      }
      if (!this.session.connected || this.session.rate.remaining() > 0) break
      out[uri] = null
      try {
        const path = link.kind === 'playlist' ? `/playlists/${link.id}` : `/albums/${link.id}`
        const answer = await this.session.call<{ name?: unknown }>({ method: 'GET', path, query: link.kind === 'playlist' ? { fields: 'name' } : {} })
        if (typeof answer?.name === 'string') {
          this.names.set(uri, answer.name)
          out[uri] = answer.name
        }
      } catch (err) {
        this.deps.log.warn(`spotify: no name for ${uri}: ${(err as Error).message}`)
        // A passing failure is not an answer: leave the name out, so it is asked again later.
        if (err instanceof SpotifyError && TRANSIENT.has(err.code)) {
          delete out[uri]
          if (err.code !== 'server') break
        }
      }
    }
    return out
  }

  dispose(): void {
    this.connecting?.abort()
  }
}
