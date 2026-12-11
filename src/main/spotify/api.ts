// The Spotify Web API and accounts service, as main uses them (DESIGN.md 4.9). No Electron here:
// index.ts passes Electron's `net.fetch`; tests pass a fetch aimed at a fake server.
//
// Tokens never leave main. An access token is refreshed before it runs out (REFRESH_MARGIN_MS),
// one refresh at a time; a refresh answer that carries a new refresh token replaces the old one
// (Spotify rotates them, and the old one stops working). A 401 from the API forces one refresh and
// one retry. Every failure becomes a SpotifyError with a message an operator can act on.

/** Where the accounts service and the Web API live. Only tests point them elsewhere (spotifyUrls). */
export interface SpotifyUrls {
  accounts: string
  api: string
}

export const SPOTIFY_URLS: Readonly<SpotifyUrls> = Object.freeze({ accounts: 'https://accounts.spotify.com', api: 'https://api.spotify.com/v1' })

/**
 * The URLs to use. `CUE_SPOTIFY_ACCOUNTS_URL` / `CUE_SPOTIFY_API_URL` exist for the tests' fake
 * server and are honoured only in an unpackaged (development or test) build, and only when they
 * point at this computer (http://127.0.0.1:<port>), so an environment variable can never send
 * tokens anywhere else.
 */
export function spotifyUrls(env: Record<string, string | undefined>, warn: (m: string) => void = () => undefined, packaged = false): SpotifyUrls {
  const pick = (name: string, fallback: string): string => {
    const v = env[name]
    if (v === undefined || v === '') return fallback
    if (packaged) {
      warn(`${name} ignored: test servers are only for development builds`)
      return fallback
    }
    try {
      const u = new URL(v)
      if (u.protocol === 'http:' && u.hostname === '127.0.0.1') return v.replace(/\/+$/, '')
    } catch {
      // fall through
    }
    warn(`${name} ignored: only http://127.0.0.1 test servers are allowed`)
    return fallback
  }
  return { accounts: pick('CUE_SPOTIFY_ACCOUNTS_URL', SPOTIFY_URLS.accounts), api: pick('CUE_SPOTIFY_API_URL', SPOTIFY_URLS.api) }
}

/** Refresh an access token this long before Spotify says it expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000
/** One HTTP request to Spotify, at most. */
export const REQUEST_TIMEOUT_MS = 8_000
/** A 5xx answer to a GET or PUT (but play) is tried once more after this long. */
export const SERVER_RETRY_MS = 500

/** Requests whose second try could do something the first already did: never retried on a 5xx. */
function retryable(req: ApiRequest): boolean {
  // A play that took effect before its 5xx would start the playlist again (or reshuffle it).
  return req.method !== 'POST' && req.path !== '/me/player/play'
}

/** `setTimeout` that ends early when `signal` aborts. */
function timer(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * Spotify's rate limit for this account: a 429's Retry-After, shared by everything that calls
 * Spotify (the player's commands and volume steps, the cue list's name lookups).
 */
export class RateGate {
  private until = Number.NEGATIVE_INFINITY
  constructor(private readonly now: () => number) {}
  /** Spotify asked us to wait `ms` from now. */
  block(ms: number): void {
    this.until = Math.max(this.until, this.now() + ms)
  }
  /** How long Spotify still asks us to wait (0 when it does not). */
  remaining(): number {
    return Math.max(0, this.until - this.now())
  }
}

export type SpotifyErrorCode = 'network' | 'not-connected' | 'auth' | 'premium' | 'no-device' | 'rate-limited' | 'forbidden' | 'not-found' | 'bad-request' | 'server'

export class SpotifyError extends Error {
  constructor(
    readonly code: SpotifyErrorCode,
    message: string,
    readonly status: number | null = null,
    /** 429: how long Spotify asked us to wait (Retry-After), in ms. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message)
    this.name = 'SpotifyError'
  }
}

export type FetchLike = (url: string, init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}>

export interface TokenSet {
  accessToken: string
  /** Clock time (ms) when the access token stops working. */
  expiresAt: number
  refreshToken: string
  scope: string
}

/** What the accounts service answers to /api/token. */
interface TokenAnswer {
  access_token?: unknown
  expires_in?: unknown
  refresh_token?: unknown
  scope?: unknown
  error?: unknown
  error_description?: unknown
}

export interface SpotifySessionDeps {
  fetch: FetchLike
  urls: SpotifyUrls
  /** Wall-clock ms (token expiry is wall-clock time). */
  now: () => number
  /** A new refresh token to keep (rotation, or a fresh sign-in); null when the sign-in is gone. */
  onRefreshToken: (refreshToken: string | null) => void
  log?: { warn(m: string): void }
  /** Waits before a 5xx is tried again, ending early when `signal` aborts (tests). Default: a timer. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
}

/** Read Retry-After (seconds, or an HTTP date) as ms; Spotify sends seconds. */
export function retryAfterMs(header: string | null, now: number): number | null {
  if (header === null) return null
  const secs = Number(header)
  if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000)
  const date = Date.parse(header)
  return Number.isFinite(date) ? Math.max(0, date - now) : null
}

/** The `error` of a Web API error body: `{ error: { status, message, reason } }`. */
function apiErrorOf(text: string): { message: string | null; reason: string | null } {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; reason?: unknown } | string; error_description?: unknown }
    if (typeof body.error === 'string') return { message: typeof body.error_description === 'string' ? body.error_description : body.error, reason: body.error }
    const message = typeof body.error?.message === 'string' ? body.error.message : null
    const reason = typeof body.error?.reason === 'string' ? body.error.reason : null
    return { message, reason }
  } catch {
    return { message: null, reason: null }
  }
}

/** Turn a non-2xx Web API answer into an error an operator can act on. */
export function errorForStatus(status: number, text: string, retryAfter: number | null): SpotifyError {
  const { message, reason } = apiErrorOf(text)
  const detail = message ? `: ${message}` : ''
  if (status === 401) return new SpotifyError('auth', 'Spotify did not accept the sign-in: Connect again in Setup > Spotify.', status)
  if (status === 403 && (reason === 'PREMIUM_REQUIRED' || /premium/i.test(message ?? ''))) {
    return new SpotifyError('premium', 'Spotify Premium is required to control playback from Cue Control.', status)
  }
  if (status === 403) return new SpotifyError('forbidden', `Spotify refused the command${detail}.`, status)
  if (status === 404 && (reason === 'NO_ACTIVE_DEVICE' || /device/i.test(message ?? ''))) {
    return new SpotifyError('no-device', 'No active Spotify device: open Spotify on the device and play something once, or choose a device for the cue.', status)
  }
  if (status === 404) return new SpotifyError('not-found', `Spotify could not find it${detail}.`, status)
  if (status === 429) {
    const wait = retryAfter === null ? '' : ` (try again in ${Math.ceil(retryAfter / 1000)} s)`
    return new SpotifyError('rate-limited', `Spotify is limiting requests${wait}.`, status, retryAfter)
  }
  if (status >= 500) return new SpotifyError('server', `Spotify had a problem (HTTP ${status}). Try again.`, status)
  return new SpotifyError('bad-request', `Spotify refused the request (HTTP ${status})${detail}.`, status)
}

function networkError(err: unknown): SpotifyError {
  const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
  return new SpotifyError('network', timeout ? 'Spotify did not answer in time (check the network).' : 'Cannot reach Spotify (check the network).')
}

export interface ApiRequest {
  method: 'GET' | 'PUT' | 'POST'
  path: string
  query?: Record<string, string | number | boolean | null | undefined>
  body?: unknown
}

/**
 * One signed-in Spotify account: its tokens and calls to the Web API. Holds no Electron state; the
 * owner persists refresh tokens through `onRefreshToken`.
 */
export class SpotifySession {
  private clientId: string | null = null
  private tokens: TokenSet | null = null
  private refreshing: Promise<TokenSet> | null = null
  private generation = 0
  /** Every 429 the Web API answers blocks this gate for its Retry-After. */
  readonly rate: RateGate

  constructor(private readonly deps: SpotifySessionDeps) {
    this.rate = new RateGate(() => deps.now())
  }

  get connected(): boolean {
    return this.clientId !== null && this.tokens !== null
  }

  /** Adopt a refresh token from storage (the access token is fetched on first use). */
  restore(clientId: string, refreshToken: string): void {
    this.generation++
    this.clientId = clientId
    this.tokens = { accessToken: '', expiresAt: 0, refreshToken, scope: '' }
  }

  /** Forget the sign-in (Disconnect, a new Client ID). Requests in flight are not retried. */
  clear(): void {
    this.generation++
    this.clientId = null
    this.tokens = null
    this.refreshing = null
  }

  /** Exchange an authorization code from the browser sign-in for tokens (PKCE: no client secret). */
  async exchangeCode(clientId: string, code: string, verifier: string, redirectUri: string): Promise<void> {
    const generation = this.generation
    const answer = await this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }, null)
    // Disconnect or a new Client ID while the code was being exchanged: that wins, keep nothing.
    if (generation !== this.generation) throw new SpotifyError('not-connected', 'Spotify was disconnected during the sign-in.')
    this.generation++
    this.clientId = clientId
    this.tokens = answer
    this.deps.onRefreshToken(answer.refreshToken)
  }

  /** A valid access token, refreshed first when it is within REFRESH_MARGIN_MS of running out. */
  async accessToken(force = false): Promise<string> {
    const tokens = this.tokens
    if (this.clientId === null || tokens === null) throw new SpotifyError('not-connected', 'Spotify is not connected on this computer: Connect in Setup > Spotify.')
    if (!force && tokens.accessToken !== '' && tokens.expiresAt - this.deps.now() > REFRESH_MARGIN_MS) return tokens.accessToken
    return (await this.refresh()).accessToken
  }

  private refresh(): Promise<TokenSet> {
    if (this.refreshing !== null) return this.refreshing
    const clientId = this.clientId
    const tokens = this.tokens
    if (clientId === null || tokens === null) return Promise.reject(new SpotifyError('not-connected', 'Spotify is not connected on this computer: Connect in Setup > Spotify.'))
    const generation = this.generation
    const run: Promise<TokenSet> = this.refreshOnce(clientId, tokens, generation).finally(() => {
      if (this.refreshing === run) this.refreshing = null
    })
    this.refreshing = run
    return run
  }

  private async refreshOnce(clientId: string, tokens: TokenSet, generation: number): Promise<TokenSet> {
    try {
      const answer = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: clientId }, tokens.refreshToken)
      if (generation !== this.generation) throw new SpotifyError('not-connected', 'Spotify was disconnected.')
      this.tokens = answer
      if (answer.refreshToken !== tokens.refreshToken) this.deps.onRefreshToken(answer.refreshToken)
      return answer
    } catch (err) {
      if (err instanceof SpotifyError && err.code === 'auth' && generation === this.generation) {
        // The refresh token was revoked or has expired (180 days): the sign-in is gone.
        this.tokens = null
        this.deps.onRefreshToken(null)
      }
      throw err
    }
  }

  /** POST /api/token. `previousRefresh` is kept when the answer carries no new refresh token. */
  private async tokenRequest(form: Record<string, string>, previousRefresh: string | null): Promise<TokenSet> {
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.deps.fetch(`${this.deps.urls.accounts}/api/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (err) {
      throw networkError(err)
    }
    let text: string
    try {
      text = await res.text()
    } catch (err) {
      // The answer was cut off: a network problem, not a refused sign-in (which would forget it).
      throw networkError(err)
    }
    let body: TokenAnswer = {}
    try {
      body = JSON.parse(text) as TokenAnswer
    } catch {
      // not JSON
    }
    if (res.status === 400 || res.status === 401) {
      const what = typeof body.error_description === 'string' ? `: ${body.error_description}` : typeof body.error === 'string' ? `: ${body.error}` : ''
      throw new SpotifyError('auth', `Spotify sign-in is no longer valid${what}. Connect again in Setup > Spotify.`, res.status)
    }
    if (res.status < 200 || res.status >= 300) throw errorForStatus(res.status, text, retryAfterMs(res.headers.get('retry-after'), this.deps.now()))
    const access = typeof body.access_token === 'string' ? body.access_token : ''
    const refresh = typeof body.refresh_token === 'string' && body.refresh_token !== '' ? body.refresh_token : previousRefresh
    if (access === '' || refresh === null) throw new SpotifyError('auth', 'Spotify answered the sign-in without tokens. Connect again in Setup > Spotify.', res.status)
    const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600
    return { accessToken: access, expiresAt: this.deps.now() + expiresIn * 1000, refreshToken: refresh, scope: typeof body.scope === 'string' ? body.scope : '' }
  }

  /**
   * One Web API call. Answers parsed JSON, or null for an empty answer (204). A 401 refreshes the
   * token once and tries again; a 5xx to an idempotent request (a GET or PUT, but not play) is
   * tried once more after SERVER_RETRY_MS, unless `signal` aborts first (a newer command, such as a
   * pause, is waiting): then the 5xx is the answer. Nothing else is retried here: a 429 blocks
   * `rate` for its Retry-After and the caller decides (the error carries `retryAfterMs`).
   */
  async call<T = unknown>(req: ApiRequest, signal?: AbortSignal): Promise<T | null> {
    const generation = this.generation
    let token = await this.accessToken()
    let refreshed = false
    /** The 5xx that was tried again (the first try may still have taken effect). */
    let first: SpotifyError | null = null
    for (;;) {
      const res = await this.send(req, token)
      if (res.status === 401 && !refreshed) {
        // Disconnected (or signed in again) while this was in flight: it was the old sign-in's
        // command, and must never be sent again under the new one.
        if (generation !== this.generation) throw new SpotifyError('not-connected', 'Spotify was disconnected.')
        refreshed = true
        token = await this.accessToken(true)
        if (generation !== this.generation) throw new SpotifyError('not-connected', 'Spotify was disconnected.')
        continue
      }
      let text: string
      try {
        text = await res.text()
      } catch (err) {
        throw networkError(err)
      }
      if (res.status >= 500 && first === null && retryable(req) && !signal?.aborted) {
        first = errorForStatus(res.status, text, null)
        this.deps.log?.warn(`spotify: HTTP ${res.status} on ${req.method} ${req.path}; trying once more`)
        await (this.deps.sleep ?? timer)(SERVER_RETRY_MS, signal)
        // Disconnected (or another Client ID) meanwhile: never send the old token again.
        if (generation !== this.generation) throw new SpotifyError('not-connected', 'Spotify was disconnected.')
        if (!signal?.aborted) continue
      }
      if (res.status >= 200 && res.status < 300) {
        if (text.trim() === '') return null
        try {
          return JSON.parse(text) as T
        } catch {
          return null
        }
      }
      const err = errorForStatus(res.status, text, retryAfterMs(res.headers.get('retry-after'), this.deps.now()))
      if (err.code === 'rate-limited') this.rate.block(err.retryAfterMs ?? 1_000)
      // A command whose first try met a 5xx may have taken effect then: a refusal of the second try
      // (a 429, a 403, ...) does not say it did not, so the answer stays the 5xx.
      if (first !== null && req.method !== 'GET' && err.code !== 'server') throw first
      throw err
    }
  }

  private async send(req: ApiRequest, token: string): Promise<Awaited<ReturnType<FetchLike>>> {
    const url = new URL(`${this.deps.urls.api}${req.path}`)
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== null && v !== undefined) url.searchParams.set(k, String(v))
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
    // Spotify answers 411 to a PUT without a body length: always send one.
    let body: string | undefined
    if (req.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(req.body)
    } else if (req.method !== 'GET') body = ''
    try {
      return await this.deps.fetch(url.toString(), { method: req.method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (err) {
      throw networkError(err)
    }
  }
}
