import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { errorForStatus, REFRESH_MARGIN_MS, retryAfterMs, SERVER_RETRY_MS, SPOTIFY_URLS, SpotifyError, SpotifySession, spotifyUrls, type FetchLike } from '../../../src/main/spotify/api'
import { authorizeUrl, challengeFor, createVerifier } from '../../../src/main/spotify/auth'
import { FakeSpotify } from '../../support/fakeSpotify'

let fake: FakeSpotify
let now = 1_000_000
const saved: Array<string | null> = []

const nodeFetch: FetchLike = (url, init) => fetch(url, init)

function session(f: FetchLike = nodeFetch): SpotifySession {
  return new SpotifySession({ fetch: f, urls: { accounts: fake.accountsUrl, api: fake.apiUrl }, now: () => now, onRefreshToken: (t) => saved.push(t) })
}

beforeEach(async () => {
  fake = new FakeSpotify()
  await fake.start()
  now = 1_000_000
  saved.length = 0
})
afterEach(async () => {
  await fake.stop()
})

describe('test servers', () => {
  it('honours override URLs only for http://127.0.0.1', () => {
    const warnings: string[] = []
    expect(spotifyUrls({}).api).toBe('https://api.spotify.com/v1')
    expect(spotifyUrls({ CUE_SPOTIFY_API_URL: 'http://127.0.0.1:5000/v1/', CUE_SPOTIFY_ACCOUNTS_URL: 'http://127.0.0.1:5000' })).toEqual({ api: 'http://127.0.0.1:5000/v1', accounts: 'http://127.0.0.1:5000' })
    const bad = spotifyUrls({ CUE_SPOTIFY_API_URL: 'https://evil.example/v1', CUE_SPOTIFY_ACCOUNTS_URL: 'http://localhost:1' }, (m) => warnings.push(m))
    expect(bad).toEqual({ api: 'https://api.spotify.com/v1', accounts: 'https://accounts.spotify.com' })
    expect(warnings).toHaveLength(2)
  })
})

describe('packaged builds', () => {
  it('ignore the test server overrides altogether', () => {
    const warnings: string[] = []
    const urls = spotifyUrls({ CUE_SPOTIFY_API_URL: 'http://127.0.0.1:9/v1', CUE_SPOTIFY_ACCOUNTS_URL: 'http://127.0.0.1:9' }, (m) => warnings.push(m), true)
    expect(urls).toEqual(SPOTIFY_URLS)
    expect(warnings).toHaveLength(2)
  })
})

describe('tokens', () => {
  it('restores from a refresh token, refreshes on first use, and keeps a rotated refresh token', async () => {
    const { refreshToken } = fake.issue()
    const s = session()
    s.restore(fake.clientId, refreshToken)
    const me = await s.call<{ display_name: string }>({ method: 'GET', path: '/me' })
    expect(me?.display_name).toBe('Test Listener')
    expect(fake.tokenCalls).toEqual([{ grant: 'refresh_token' }])
    expect(saved).toHaveLength(1)
    expect(saved[0]).not.toBe(refreshToken) // rotated
    expect(fake.refresh.has(saved[0] as string)).toBe(true)
    expect(fake.refresh.has(refreshToken)).toBe(false)
    // The new one is used for the next refresh (the old one would now be refused).
    now += 3600_000
    await s.call({ method: 'GET', path: '/me' })
    expect(fake.tokenCalls).toHaveLength(2)
  })

  it('refreshes proactively before the token runs out, not on every call, and only once for parallel calls', async () => {
    const s = session()
    s.restore(fake.clientId, fake.issue().refreshToken)
    await Promise.all([s.call({ method: 'GET', path: '/me' }), s.call({ method: 'GET', path: '/me' }), s.call({ method: 'GET', path: '/me' })])
    expect(fake.tokenCalls).toHaveLength(1)
    now += 3600_000 - REFRESH_MARGIN_MS - 1
    await s.call({ method: 'GET', path: '/me' })
    expect(fake.tokenCalls).toHaveLength(1)
    now += 2
    await s.call({ method: 'GET', path: '/me' })
    expect(fake.tokenCalls).toHaveLength(2)
  })

  it('without rotation keeps the refresh token it has and saves nothing new', async () => {
    fake.rotateRefresh = false
    const { refreshToken } = fake.issue()
    const s = session()
    s.restore(fake.clientId, refreshToken)
    await s.call({ method: 'GET', path: '/me' })
    expect(saved).toEqual([])
    now += 3600_000
    await s.call({ method: 'GET', path: '/me' })
    expect(fake.tokenCalls).toHaveLength(2)
  })

  it('a 401 (token revoked early) refreshes once and retries', async () => {
    const s = session()
    s.restore(fake.clientId, fake.issue().refreshToken)
    await s.call({ method: 'GET', path: '/me' })
    fake.access.clear()
    const me = await s.call<{ product: string }>({ method: 'GET', path: '/me' })
    expect(me?.product).toBe('premium')
    expect(fake.tokenCalls).toHaveLength(2)
  })

  it('a refused refresh (revoked sign-in) disconnects and says to connect again', async () => {
    const s = session()
    s.restore(fake.clientId, fake.issue().refreshToken)
    fake.refreshFails = true
    const err = await s.call({ method: 'GET', path: '/me' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SpotifyError)
    expect((err as SpotifyError).code).toBe('auth')
    expect((err as SpotifyError).message).toMatch(/Connect again/)
    expect(s.connected).toBe(false)
    expect(saved).toEqual([null])
    const next = await s.call({ method: 'GET', path: '/me' }).catch((e: unknown) => e)
    expect((next as SpotifyError).code).toBe('not-connected')
  })

  it('a 5xx to a GET or PUT is tried once more after a short wait; a second one fails', async () => {
    const waits: number[] = []
    const s = new SpotifySession({ fetch: nodeFetch, urls: { accounts: fake.accountsUrl, api: fake.apiUrl }, now: () => now, onRefreshToken: () => undefined, sleep: (ms) => (waits.push(ms), Promise.resolve()) })
    s.restore(fake.clientId, fake.issue().refreshToken)
    fake.serverErrors = { count: 1, status: 503 }
    expect(await s.call({ method: 'GET', path: '/me/player/devices' })).toMatchObject({ devices: expect.any(Array) })
    expect(waits).toEqual([SERVER_RETRY_MS])
    fake.serverErrors = { count: 2, status: 502 }
    const err = (await s.call({ method: 'PUT', path: '/me/player/pause' }).catch((e: unknown) => e)) as SpotifyError
    expect(err.code).toBe('server')
    expect(fake.calls((r) => r.path === '/v1/me/player/pause')).toHaveLength(2)
  })

  it('a 5xx to play is never tried again: the first may have taken effect, and a second would restart the playlist', async () => {
    const waits: number[] = []
    const s = new SpotifySession({ fetch: nodeFetch, urls: { accounts: fake.accountsUrl, api: fake.apiUrl }, now: () => now, onRefreshToken: () => undefined, sleep: (ms) => (waits.push(ms), Promise.resolve()) })
    s.restore(fake.clientId, fake.issue().refreshToken)
    fake.serverErrors = { count: 1, status: 502 }
    const err = (await s.call({ method: 'PUT', path: '/me/player/play', query: { device_id: 'dev-laptop' }, body: { context_uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' } }).catch((e: unknown) => e)) as SpotifyError
    expect(err.code).toBe('server')
    expect(fake.calls((r) => r.path === '/v1/me/player/play')).toHaveLength(1)
    expect(waits).toEqual([])
  })

  it('a newer command waiting ends the 5xx retry wait, and the retry is skipped', async () => {
    const ctrl = new AbortController()
    const s = new SpotifySession({
      fetch: nodeFetch,
      urls: { accounts: fake.accountsUrl, api: fake.apiUrl },
      now: () => now,
      onRefreshToken: () => undefined,
      // A pause is queued while the retry waits.
      sleep: (_ms, signal) => {
        ctrl.abort()
        expect(signal).toBe(ctrl.signal)
        return Promise.resolve()
      },
    })
    s.restore(fake.clientId, fake.issue().refreshToken)
    fake.serverErrors = { count: 1, status: 503 }
    const err = (await s.call({ method: 'PUT', path: '/me/player/shuffle', query: { state: true } }, ctrl.signal).catch((e: unknown) => e)) as SpotifyError
    expect(err.code).toBe('server')
    expect(fake.calls((r) => r.path === '/v1/me/player/shuffle')).toHaveLength(1)
    // Already cancelled before the 5xx: no wait at all.
    fake.serverErrors = { count: 1, status: 503 }
    await s.call({ method: 'GET', path: '/me/player/devices' }, ctrl.signal).catch(() => undefined)
    expect(fake.calls((r) => r.path === '/v1/me/player/devices')).toHaveLength(1)
  })

  it('a Disconnect during the 5xx retry wait: the retry is not sent with the old token', async () => {
    let s: SpotifySession | null = null
    s = new SpotifySession({ fetch: nodeFetch, urls: { accounts: fake.accountsUrl, api: fake.apiUrl }, now: () => now, onRefreshToken: () => undefined, sleep: () => (s?.clear(), Promise.resolve()) })
    s.restore(fake.clientId, fake.issue().refreshToken)
    fake.serverErrors = { count: 1, status: 503 }
    const err = (await s.call({ method: 'GET', path: '/me/player/devices' }).catch((e: unknown) => e)) as SpotifyError
    expect(err.code).toBe('not-connected')
    expect(fake.calls((r) => r.path === '/v1/me/player/devices')).toHaveLength(1)
  })

  it('a refresh answer cut off mid-body is a network error: the saved sign-in is kept', async () => {
    const cut: FetchLike = async (url, init) => {
      const res = await fetch(url, init)
      if (!url.endsWith('/api/token')) return res
      return { status: res.status, headers: res.headers, text: () => Promise.reject(new TypeError('terminated')) }
    }
    const s = session(cut)
    s.restore(fake.clientId, fake.issue().refreshToken)
    const err = (await s.call({ method: 'GET', path: '/me' }).catch((e: unknown) => e)) as SpotifyError
    expect(err.code).toBe('network')
    expect(s.connected).toBe(true)
    expect(saved).toEqual([])
  })

  it('a Disconnect while the sign-in code is being exchanged wins: no tokens are kept or saved', async () => {
    let s: SpotifySession | null = null
    const slow: FetchLike = async (url, init) => {
      const res = await fetch(url, init)
      if (url.endsWith('/api/token')) s?.clear() // the operator pressed Disconnect meanwhile
      return res
    }
    s = session(slow)
    const verifier = createVerifier()
    const redirect = 'http://127.0.0.1:1/callback'
    const auth = await fetch(authorizeUrl(fake.accountsUrl, { clientId: fake.clientId, redirectUri: redirect, challenge: challengeFor(verifier), state: 's' }), { redirect: 'manual' })
    const code = new URL(auth.headers.get('location') ?? '').searchParams.get('code') ?? ''
    expect(code).not.toBe('')
    const err = (await s.exchangeCode(fake.clientId, code, verifier, redirect).catch((e: unknown) => e)) as SpotifyError
    expect(err.code).toBe('not-connected')
    expect(s.connected).toBe(false)
    expect(saved).toEqual([])
  })

  it('a 429 blocks the shared rate gate for its Retry-After', async () => {
    const s = session()
    s.restore(fake.clientId, fake.issue().refreshToken)
    fake.rateLimit = { count: 1, retryAfterS: 7 }
    await s.call({ method: 'PUT', path: '/me/player/volume', query: { volume_percent: 10 } }).catch(() => undefined)
    expect(s.rate.remaining()).toBe(7_000)
  })

  it('no network keeps the sign-in (it is not the sign-in that failed)', async () => {
    const s = session(() => Promise.reject(new TypeError('fetch failed')))
    s.restore(fake.clientId, 'r')
    const err = (await s.call({ method: 'GET', path: '/me' }).catch((e: unknown) => e)) as SpotifyError
    expect(err.code).toBe('network')
    expect(err.message).toBe('Cannot reach Spotify (check the network).')
    expect(s.connected).toBe(true)
  })

  it('exchanges an authorization code only with the matching verifier and redirect', async () => {
    const s = session()
    await expect(s.exchangeCode(fake.clientId, 'nope', 'v', 'http://127.0.0.1:1/callback')).rejects.toMatchObject({ code: 'auth' })
    expect(s.connected).toBe(false)
  })
})

describe('errors', () => {
  it('maps Spotify answers to messages an operator can act on', () => {
    expect(errorForStatus(403, JSON.stringify({ error: { status: 403, message: 'Player command failed: Premium required', reason: 'PREMIUM_REQUIRED' } }), null).code).toBe('premium')
    expect(errorForStatus(404, JSON.stringify({ error: { status: 404, message: 'Player command failed: No active device found', reason: 'NO_ACTIVE_DEVICE' } }), null)).toMatchObject({
      code: 'no-device',
      message: 'No active Spotify device: open Spotify on the device and play something once, or choose a device for the cue.',
    })
    expect(errorForStatus(429, '', 3000)).toMatchObject({ code: 'rate-limited', retryAfterMs: 3000, message: 'Spotify is limiting requests (try again in 3 s).' })
    expect(errorForStatus(502, 'bad gateway', null).code).toBe('server')
    expect(retryAfterMs('2', 0)).toBe(2000)
    expect(retryAfterMs(null, 0)).toBeNull()
  })

  it('Premium required and no device come through from the API', async () => {
    const s = session()
    s.restore(fake.clientId, fake.issue().refreshToken)
    fake.premium = false
    await expect(s.call({ method: 'PUT', path: '/me/player/play' })).rejects.toMatchObject({ code: 'premium' })
    fake.premium = true
    fake.player.deviceId = null
    await expect(s.call({ method: 'PUT', path: '/me/player/pause' })).rejects.toMatchObject({ code: 'no-device' })
  })
})

describe('a request in flight across Disconnect and a new sign-in', () => {
  it('a 401 to it does not refresh and resend it under the new sign-in', async () => {
    const tokenBodies: string[] = []
    const apiCalls: string[] = []
    let s: SpotifySession | null = null
    const answer = (status: number, body: unknown) => ({ status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(body)) })
    const f: FetchLike = (url, init) => {
      if (url.endsWith('/api/token')) {
        tokenBodies.push(init.body ?? '')
        return Promise.resolve(answer(200, { access_token: `at-${tokenBodies.length}`, expires_in: 3600, refresh_token: 'rt' }))
      }
      apiCalls.push(`${init.method} ${url} ${init.headers?.['Authorization'] ?? ''}`)
      // While this request is out, the operator disconnects and signs in with another account.
      s?.clear()
      s?.restore('client-two', 'refresh-two')
      return Promise.resolve(answer(401, { error: { status: 401, message: 'The access token expired' } }))
    }
    s = new SpotifySession({ fetch: f, urls: { accounts: 'http://127.0.0.1:1/accounts', api: 'http://127.0.0.1:1/v1' }, now: () => now, onRefreshToken: () => undefined })
    s.restore('client-one', 'refresh-one')
    const err = (await s.call({ method: 'PUT', path: '/me/player/play', query: { device_id: 'dev-laptop' } }).catch((e: unknown) => e)) as SpotifyError
    expect(err).toBeInstanceOf(SpotifyError)
    expect(err.code).toBe('not-connected')
    expect(apiCalls).toHaveLength(1) // never sent again
    expect(tokenBodies.some((b) => b.includes('refresh-two'))).toBe(false) // the new sign-in was not touched
  })
})

describe('a command tried again after a 5xx', () => {
  it('stays a 5xx when the second try is refused: the first may have taken effect', async () => {
    let n = 0
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, text: () => Promise.resolve(JSON.stringify(body)) })
    const f: FetchLike = (url) => {
      if (url.endsWith('/api/token')) return Promise.resolve(answer(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt' }))
      n++
      return Promise.resolve(n === 1 ? answer(503, { error: { status: 503, message: 'Service unavailable' } }) : answer(429, { error: { status: 429, message: 'API rate limit exceeded' } }, { 'retry-after': '8' }))
    }
    const s = new SpotifySession({ fetch: f, urls: { accounts: 'http://127.0.0.1:1/accounts', api: 'http://127.0.0.1:1/v1' }, now: () => now, onRefreshToken: () => undefined, sleep: () => Promise.resolve() })
    s.restore('client', 'refresh')
    const err = (await s.call({ method: 'PUT', path: '/me/player', body: { device_ids: ['dev-speaker'], play: false } }).catch((e: unknown) => e)) as SpotifyError
    expect(n).toBe(2)
    expect(err.code).toBe('server')
    expect(s.rate.remaining()).toBeGreaterThan(7_000) // the 429 still holds every request off
  })
})
