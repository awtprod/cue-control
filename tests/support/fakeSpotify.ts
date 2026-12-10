// A fake Spotify accounts service and Web API for the tests, on 127.0.0.1. It behaves like the
// real one where Cue Control depends on it (developer.spotify.com, checked Dec 2026): PKCE with S256
// and any loopback port for the redirect, refresh tokens that may rotate, Premium-only player
// commands (403 PREMIUM_REQUIRED), 404 without an active device, 429 with Retry-After, 204 answers.
// It records every request so tests can check what was sent and when.
//
// The app is pointed at it with CUE_SPOTIFY_ACCOUNTS_URL / CUE_SPOTIFY_API_URL (main honours them
// only for http://127.0.0.1).

import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface FakeDevice {
  id: string
  name: string
  type: string
  supportsVolume: boolean
  volume: number
  restricted?: boolean
}

export interface Recorded {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
  /** ms since the server started (wall clock), for pacing checks. */
  at: number
  status: number
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const token = (prefix: string) => `${prefix}-${b64url(randomBytes(12))}`

export class FakeSpotify {
  url = ''
  get accountsUrl(): string {
    return this.url
  }
  get apiUrl(): string {
    return `${this.url}/v1`
  }
  readonly requests: Recorded[] = []
  devices: FakeDevice[] = [
    { id: 'dev-laptop', name: 'Booth Laptop', type: 'Computer', supportsVolume: true, volume: 55 },
    { id: 'dev-speaker', name: 'Lobby Speaker', type: 'Speaker', supportsVolume: false, volume: 100 },
  ]
  premium = true
  /** Refresh answers carry a new refresh token (the old one stops working). */
  rotateRefresh = true
  expiresIn = 3600
  /** The next `count` volume requests answer 429 with this Retry-After (seconds). */
  rateLimit = { count: 0, retryAfterS: 1 }
  /** Every refresh fails with invalid_grant (a revoked sign-in). */
  refreshFails = false
  /** The next `count` Web API requests answer this 5xx. */
  serverErrors = { count: 0, status: 503 }
  /** The next `count` playlist/album name lookups answer 429 with this Retry-After (seconds). */
  lookupRateLimit = { count: 0, retryAfterS: 30 }
  player: { deviceId: string | null; contextUri: string | null; playing: boolean; shuffle: boolean; repeat: string } = {
    deviceId: 'dev-laptop',
    contextUri: null,
    playing: false,
    shuffle: false,
    repeat: 'off',
  }
  readonly access = new Set<string>()
  readonly refresh = new Set<string>()
  tokenCalls: Array<{ grant: string }> = []
  private readonly codes = new Map<string, { clientId: string; challenge: string; redirectUri: string }>()
  private server: Server | null = null
  private t0 = Date.now()

  constructor(readonly clientId = 'abcdef0123456789abcdef0123456789') {}

  async start(): Promise<void> {
    this.t0 = Date.now()
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => this.json(res, 500, { error: { status: 500, message: String(err) } }))
    })
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    const s = this.server
    this.server = null
    if (!s) return
    s.closeAllConnections()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  /** Give the app tokens without a browser (as if it had signed in before). */
  issue(): { accessToken: string; refreshToken: string } {
    const a = token('access')
    const r = token('refresh')
    this.access.add(a)
    this.refresh.add(r)
    return { accessToken: a, refreshToken: r }
  }

  /** Requests to the Web API (not the accounts service), as "METHOD /path?query". */
  calls(filter?: (r: Recorded) => boolean): string[] {
    return this.requests
      .filter((r) => r.path.startsWith('/v1/') && (filter?.(r) ?? true))
      .map((r) => {
        const q = new URLSearchParams(r.query).toString()
        return `${r.method} ${r.path.slice(3)}${q ? `?${q}` : ''}`
      })
  }

  private json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }

  private empty(res: ServerResponse, status = 204): void {
    res.writeHead(status)
    res.end()
  }

  private apiError(res: ServerResponse, status: number, message: string, reason?: string, headers: Record<string, string> = {}): void {
    this.json(res, status, { error: { status, message, ...(reason ? { reason } : {}) } }, headers)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body: unknown = raw === '' ? undefined : raw
    if ((req.headers['content-type'] ?? '').includes('application/json') && raw !== '') body = JSON.parse(raw) as unknown
    if ((req.headers['content-type'] ?? '').includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw))
    const rec: Recorded = { method: req.method ?? 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams), body, at: Date.now() - this.t0, status: 0 }
    this.requests.push(rec)
    const origEnd = res.end.bind(res)
    res.end = ((...args: Parameters<ServerResponse['end']>) => {
      rec.status = res.statusCode
      return origEnd(...args)
    }) as ServerResponse['end']

    if (url.pathname === '/authorize') return this.authorize(url, res)
    if (url.pathname === '/api/token' && req.method === 'POST') return this.token(body as Record<string, string>, res)
    if (!url.pathname.startsWith('/v1/')) return this.apiError(res, 404, 'Not found')

    const auth = req.headers.authorization ?? ''
    if (!auth.startsWith('Bearer ') || !this.access.has(auth.slice(7))) return this.apiError(res, 401, 'The access token expired')
    return this.api(req.method ?? 'GET', url, body, res)
  }

  private authorize(url: URL, res: ServerResponse): void {
    const p = url.searchParams
    const redirect = p.get('redirect_uri') ?? ''
    let ok = p.get('client_id') === this.clientId && p.get('response_type') === 'code' && p.get('code_challenge_method') === 'S256' && (p.get('code_challenge') ?? '') !== ''
    try {
      const r = new URL(redirect)
      // Spotify: loopback IP literal only (no "localhost"); any port for PKCE when the path matches.
      ok &&= r.protocol === 'http:' && r.hostname === '127.0.0.1' && r.pathname === '/callback'
    } catch {
      ok = false
    }
    if (!ok) return this.apiError(res, 400, 'INVALID_CLIENT: Invalid redirect URI or client')
    const code = token('code')
    this.codes.set(code, { clientId: p.get('client_id') ?? '', challenge: p.get('code_challenge') ?? '', redirectUri: redirect })
    const to = new URL(redirect)
    to.searchParams.set('code', code)
    to.searchParams.set('state', p.get('state') ?? '')
    res.writeHead(302, { Location: to.toString() })
    res.end()
  }

  private token(form: Record<string, string>, res: ServerResponse): void {
    this.tokenCalls.push({ grant: form['grant_type'] ?? '' })
    if (form['client_id'] !== this.clientId) return this.json(res, 400, { error: 'invalid_client', error_description: 'Invalid client' })
    if (form['grant_type'] === 'authorization_code') {
      const entry = this.codes.get(form['code'] ?? '')
      this.codes.delete(form['code'] ?? '')
      const challenge = b64url(createHash('sha256').update(form['code_verifier'] ?? '').digest())
      if (!entry || entry.redirectUri !== form['redirect_uri'] || entry.challenge !== challenge) {
        return this.json(res, 400, { error: 'invalid_grant', error_description: 'Invalid authorization code' })
      }
      const t = this.issue()
      return this.json(res, 200, { access_token: t.accessToken, token_type: 'Bearer', scope: 'user-read-playback-state user-modify-playback-state', expires_in: this.expiresIn, refresh_token: t.refreshToken })
    }
    if (form['grant_type'] === 'refresh_token') {
      const old = form['refresh_token'] ?? ''
      if (this.refreshFails || !this.refresh.has(old)) return this.json(res, 400, { error: 'invalid_grant', error_description: 'Refresh token revoked' })
      const a = token('access')
      this.access.add(a)
      const answer: Record<string, unknown> = { access_token: a, token_type: 'Bearer', scope: 'user-read-playback-state user-modify-playback-state', expires_in: this.expiresIn }
      if (this.rotateRefresh) {
        this.refresh.delete(old)
        const r = token('refresh')
        this.refresh.add(r)
        answer['refresh_token'] = r
      }
      return this.json(res, 200, answer)
    }
    return this.json(res, 400, { error: 'unsupported_grant_type' })
  }

  private device(id: string | null): FakeDevice | undefined {
    return this.devices.find((d) => d.id === (id ?? this.player.deviceId))
  }

  private api(method: string, url: URL, body: unknown, res: ServerResponse): void {
    const path = url.pathname.slice(3)
    const q = url.searchParams
    if (this.serverErrors.count > 0) {
      this.serverErrors.count--
      return this.apiError(res, this.serverErrors.status, 'Service unavailable')
    }
    if (method === 'GET' && path === '/me') return this.json(res, 200, { id: 'listener', display_name: 'Test Listener', product: this.premium ? 'premium' : 'free' })
    if (method === 'GET' && path === '/me/player/devices') {
      return this.json(res, 200, {
        devices: this.devices.map((d) => ({
          id: d.id,
          name: d.name,
          type: d.type,
          is_active: d.id === this.player.deviceId,
          is_private_session: false,
          is_restricted: d.restricted === true,
          supports_volume: d.supportsVolume,
          volume_percent: d.supportsVolume ? d.volume : null,
        })),
      })
    }
    if (method === 'GET' && path === '/me/player') {
      const d = this.device(null)
      if (!d) return this.empty(res)
      return this.json(res, 200, { device: { id: d.id, name: d.name, volume_percent: d.volume }, is_playing: this.player.playing, shuffle_state: this.player.shuffle, repeat_state: this.player.repeat, context: this.player.contextUri ? { uri: this.player.contextUri } : null })
    }
    const playlist = /^\/(playlists|albums)\/([A-Za-z0-9]{22})$/.exec(path)
    if (method === 'GET' && playlist && this.lookupRateLimit.count > 0) {
      this.lookupRateLimit.count--
      return this.apiError(res, 429, 'API rate limit exceeded', undefined, { 'Retry-After': String(this.lookupRateLimit.retryAfterS) })
    }
    if (method === 'GET' && playlist) return this.json(res, 200, { name: `${playlist[1] === 'albums' ? 'Album' : 'Playlist'} ${playlist[2]?.slice(0, 4) ?? ''}` })

    if (method !== 'PUT' || !path.startsWith('/me/player')) return this.apiError(res, 404, 'Not found')
    if (!this.premium) return this.apiError(res, 403, 'Player command failed: Premium required', 'PREMIUM_REQUIRED')
    if (path === '/me/player') {
      const ids = (body as { device_ids?: string[] } | undefined)?.device_ids ?? []
      const d = this.device(ids[0] ?? '__none')
      if (ids.length !== 1 || !d) return this.apiError(res, 404, 'Device not found')
      this.player.deviceId = d.id
      if ((body as { play?: boolean }).play === true) this.player.playing = true
      return this.empty(res)
    }
    const d = this.device(q.get('device_id'))
    if (!d) return this.apiError(res, 404, 'Player command failed: No active device found', 'NO_ACTIVE_DEVICE')
    if (d.restricted) return this.apiError(res, 403, 'Player command failed: Restriction violated', 'UNKNOWN')
    switch (path) {
      case '/me/player/shuffle':
        this.player.shuffle = q.get('state') === 'true'
        return this.empty(res)
      case '/me/player/repeat':
        this.player.repeat = q.get('state') ?? 'off'
        return this.empty(res)
      case '/me/player/volume': {
        if (this.rateLimit.count > 0) {
          this.rateLimit.count--
          return this.apiError(res, 429, 'API rate limit exceeded', undefined, { 'Retry-After': String(this.rateLimit.retryAfterS) })
        }
        if (!d.supportsVolume) return this.apiError(res, 403, 'Player command failed: Cannot control device volume', 'VOLUME_CONTROL_DISALLOW')
        const v = Number(q.get('volume_percent'))
        if (!Number.isInteger(v) || v < 0 || v > 100) return this.apiError(res, 400, 'Invalid volume')
        d.volume = v
        return this.empty(res)
      }
      case '/me/player/play': {
        const b = body as { context_uri?: string } | undefined
        if (b?.context_uri) this.player.contextUri = b.context_uri
        this.player.deviceId = d.id
        this.player.playing = true
        return this.empty(res)
      }
      case '/me/player/pause':
        if (!this.player.playing) return this.apiError(res, 403, 'Player command failed: Restriction violated', 'UNKNOWN')
        this.player.playing = false
        return this.empty(res)
    }
    return this.apiError(res, 404, 'Not found')
  }
}
