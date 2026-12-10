import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SpotifyService } from '../../../src/main/spotify/service'
import { SpotifyStore, type SecretBox } from '../../../src/main/spotify/store'
import type { SpotifyStatus } from '../../../src/shared/spotify'
import { FakeSpotify } from '../../support/fakeSpotify'

let fake: FakeSpotify
beforeEach(async () => {
  fake = new FakeSpotify()
  await fake.start()
})
afterEach(async () => {
  await fake.stop()
})

/** A reversible stand-in for the system keychain. */
const box = (available = true): SecretBox => ({
  available: () => available,
  encrypt: (s) => Buffer.from(`enc:${s}`),
  decrypt: (b) => {
    const s = b.toString()
    if (!s.startsWith('enc:')) throw new Error('bad')
    return s.slice(4)
  },
})

function memoryStore(files: Map<string, string>, secrets = box()): SpotifyStore {
  return new SpotifyStore({
    filePath: '/profile/spotify.json',
    secrets,
    readFile: (p) => {
      const v = files.get(p)
      if (v === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return v
    },
    writeFile: (p, d) => {
      files.set(p, d)
      return Promise.resolve()
    },
    warn: () => undefined,
  })
}

/** A browser that follows the fake's redirect to the app's loopback listener. */
async function browser(url: string): Promise<void> {
  const res = await fetch(url, { redirect: 'manual' })
  const loc = res.headers.get('location')
  if (loc) await (await fetch(loc)).text()
}

function service(files: Map<string, string>, statuses: SpotifyStatus[], secrets = box(), open = browser) {
  return new SpotifyService({
    fetch: ((url, init) => fetch(url, init)),
    urls: { accounts: fake.accountsUrl, api: fake.apiUrl },
    store: memoryStore(files, secrets),
    openExternal: open,
    publish: (s) => statuses.push(s),
    now: () => Date.now(),
    log: { info: () => undefined, warn: () => undefined },
    auth: { port: 0 },
  })
}

describe('the Spotify connection', () => {
  it('Client ID, Connect through the browser, account and devices; the refresh token is saved encrypted, never the access token', async () => {
    const files = new Map<string, string>()
    const statuses: SpotifyStatus[] = []
    const s = service(files, statuses)
    s.start()
    expect(s.current().state).toBe('no-client-id')
    expect(s.current().redirectUri).toBe('http://127.0.0.1:43819/callback')
    await s.setClientId(fake.clientId)
    expect(s.current().state).toBe('disconnected')
    const r = await s.connect()
    expect(r.ok).toBe(true)
    expect(statuses.some((x) => x.state === 'connecting')).toBe(true)
    expect(s.current()).toMatchObject({ state: 'connected', account: { displayName: 'Test Listener', product: 'premium', premium: true }, error: null })
    expect(s.current().devices?.map((d) => d.name)).toEqual(['Booth Laptop', 'Lobby Speaker'])
    const saved = JSON.parse(files.get('/profile/spotify.json') ?? '{}') as { clientId: string; refreshToken: string }
    expect(saved.clientId).toBe(fake.clientId)
    const plain = Buffer.from(saved.refreshToken, 'base64').toString()
    expect(plain.startsWith('enc:refresh-')).toBe(true)
    expect(files.get('/profile/spotify.json')).not.toMatch(/access-/)

    // A restart: the saved sign-in is used without a browser.
    const again = service(files, [])
    again.start()
    expect(again.current().state).toBe('connected')
    await expect(again.session.call({ method: 'GET', path: '/me' })).resolves.toMatchObject({ product: 'premium' })
  })

  it('a non-Premium account is connected but says so', async () => {
    fake.premium = false
    const s = service(new Map(), [])
    s.start()
    await s.setClientId(fake.clientId)
    await s.connect()
    expect(s.current().account).toMatchObject({ product: 'free', premium: false })
  })

  it('a wrong Client ID fails at the authorize page; the error is shown and nothing is saved', async () => {
    const files = new Map<string, string>()
    const s = service(files, [], box(), async (url) => {
      const res = await fetch(url, { redirect: 'manual' })
      expect(res.status).toBe(400)
      throw new Error('the browser showed an error page')
    })
    s.start()
    await s.setClientId('0000000000000000ffffffffffffffff')
    const r = await s.connect()
    expect(r.ok).toBe(false)
    expect(s.current().state).toBe('disconnected')
    expect(JSON.parse(files.get('/profile/spotify.json') ?? '{}')).toMatchObject({ refreshToken: null })
  })

  it('without system encryption the sign-in lives in memory only and the status says so', async () => {
    const files = new Map<string, string>()
    const s = service(files, [], box(false))
    s.start()
    await s.setClientId(fake.clientId)
    await s.connect()
    expect(s.current()).toMatchObject({ state: 'connected', persistent: false })
    expect(JSON.parse(files.get('/profile/spotify.json') ?? '{}')).toMatchObject({ clientId: fake.clientId, refreshToken: null })
    const again = service(files, [], box(false))
    again.start()
    expect(again.current().state).toBe('disconnected')
  })

  it('a revoked sign-in turns into "disconnected" with a message; Disconnect and a new Client ID forget it', async () => {
    const files = new Map<string, string>()
    const s = service(files, [])
    s.start()
    await s.setClientId(fake.clientId)
    await s.connect()
    fake.refreshFails = true
    fake.access.clear()
    await expect(s.session.call({ method: 'GET', path: '/me' })).rejects.toMatchObject({ code: 'auth' })
    expect(s.current()).toMatchObject({ state: 'disconnected', error: expect.stringMatching(/expired or was revoked/) })
    fake.refreshFails = false
    await s.connect()
    expect(s.current().state).toBe('connected')
    await s.disconnect()
    expect(s.current()).toMatchObject({ state: 'disconnected', account: null })
    expect(JSON.parse(files.get('/profile/spotify.json') ?? '{}')).toMatchObject({ refreshToken: null })
    await s.setClientId('')
    expect(s.current().state).toBe('no-client-id')
  })

  it('looks up playlist and album names, and caches them', async () => {
    const s = service(new Map(), [])
    s.start()
    await s.setClientId(fake.clientId)
    await s.connect()
    const uris = ['spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', 'spotify:album:4aawyAB9vmqN3uQ7FjRGTy', 'garbage']
    expect(await s.lookup(uris)).toEqual({ 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M': 'Playlist 37i9', 'spotify:album:4aawyAB9vmqN3uQ7FjRGTy': 'Album 4aaw' })
    const before = fake.requests.length
    await s.lookup(uris)
    expect(fake.requests.length).toBe(before)
    expect(fake.requests.find((r) => r.path.startsWith('/v1/playlists/'))?.query).toEqual({ fields: 'name' })
  })

  it('name lookups stop at the first 429 and ask nothing while the rate limit (shared with cues) runs', async () => {
    const s = service(new Map(), [])
    s.start()
    await s.setClientId(fake.clientId)
    await s.connect()
    fake.lookupRateLimit = { count: 5, retryAfterS: 30 }
    const lookups = () => fake.requests.filter((r) => /^\/v1\/(playlists|albums)\//.test(r.path)).length
    const uris = ['spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', 'spotify:album:4aawyAB9vmqN3uQ7FjRGTy', 'spotify:playlist:4aawyAB9vmqN3uQ7FjRGTy']
    // Nothing answered: the names are left out (not null), so the cue list asks again later.
    expect(await s.lookup(uris)).toEqual({})
    expect(lookups()).toBe(1)
    expect(s.session.rate.remaining()).toBeGreaterThan(25_000)
    await s.lookup(uris)
    expect(lookups()).toBe(1)
  })
})
