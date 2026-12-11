import { createServer, request, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { authorize, challengeFor, createState, createVerifier } from '../../../src/main/spotify/auth'
import { FakeSpotify } from '../../support/fakeSpotify'

let fake: FakeSpotify
beforeEach(async () => {
  fake = new FakeSpotify()
  await fake.start()
})
afterEach(async () => {
  await fake.stop()
})

/** A browser: follow the fake's 302 to the app's loopback redirect and read the page. */
async function browse(url: string): Promise<{ status: number; text: string; finalUrl: string }> {
  const first = await fetch(url, { redirect: 'manual' })
  const location = first.headers.get('location')
  if (first.status !== 302 || location === null) return { status: first.status, text: await first.text(), finalUrl: url }
  const res = await fetch(location)
  return { status: res.status, text: await res.text(), finalUrl: location }
}

/** A raw GET with a chosen Host header (fetch does not let a page choose it). */
function rawGet(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { Host: host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

function freePortServer(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }))
  })
}

describe('PKCE', () => {
  it('matches the RFC 7636 appendix B example', () => {
    expect(challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  it('verifiers are 43..128 unreserved characters, fresh every time; states too', () => {
    const v = createVerifier()
    expect(v).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/)
    expect(createVerifier()).not.toBe(v)
    expect(createState()).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(createState()).not.toBe(createState())
  })
})

describe('the loopback sign-in', () => {
  it('opens the authorize page with S256 and the scopes, and accepts the redirect that carries its state', async () => {
    let opened = ''
    const outcome = await authorize({
      accounts: fake.accountsUrl,
      clientId: fake.clientId,
      port: 0,
      open: async (url) => {
        opened = url
        const page = await browse(url)
        expect(page.status).toBe(200)
        expect(page.text).toContain('You can close this tab')
      },
    })
    const u = new URL(opened)
    expect(u.pathname).toBe('/authorize')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    expect(u.searchParams.get('scope')).toBe('user-read-playback-state user-modify-playback-state')
    expect(u.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(challengeFor(outcome.verifier)).toBe(u.searchParams.get('code_challenge'))
    expect(outcome.redirectUri).toBe(u.searchParams.get('redirect_uri'))
    // The listener is gone once it has answered.
    await expect(fetch(`${outcome.redirectUri}?state=x`)).rejects.toThrow()
  })

  it('ignores a redirect with the wrong state (and other paths, methods and hosts), then takes the right one', async () => {
    const outcome = await authorize({
      accounts: fake.accountsUrl,
      clientId: fake.clientId,
      port: 0,
      open: async (url) => {
        const u = new URL(url)
        const redirect = new URL(u.searchParams.get('redirect_uri') ?? '')
        const port = Number(redirect.port)
        const wrong = await fetch(`${redirect.origin}/callback?code=stolen&state=not-yours`)
        expect(wrong.status).toBe(400)
        expect((await fetch(`${redirect.origin}/favicon.ico`)).status).toBe(404)
        expect((await fetch(`${redirect.origin}/callback?state=${u.searchParams.get('state') ?? ''}`, { method: 'POST' })).status).toBe(405)
        expect(await rawGet(port, `/callback?code=x&state=${u.searchParams.get('state') ?? ''}`, `evil.example:${port}`)).toBe(400)
        // Still waiting: the real one works.
        const page = await browse(url)
        expect(page.status).toBe(200)
      },
    })
    expect(outcome.ok).toBe(true)
  })

  it('a request target that does not parse as a URL (`GET //[`) gets a 400; nothing throws, and the real redirect still works', async () => {
    const raw = (port: number, text: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => socket.end(text))
        let got = ''
        socket.on('data', (d: Buffer) => (got += d.toString()))
        socket.on('close', () => resolve(got))
        socket.on('error', reject)
      })
    const outcome = await authorize({
      accounts: fake.accountsUrl,
      clientId: fake.clientId,
      port: 0,
      open: async (url) => {
        const redirect = new URL(new URL(url).searchParams.get('redirect_uri') ?? '')
        const port = Number(redirect.port)
        // `new URL('//[', base)` throws ERR_INVALID_URL: the listener must answer, not crash main.
        expect(await raw(port, `GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)).toMatch(/^HTTP\/1\.1 400 /)
        // Garbage the HTTP parser itself refuses.
        expect(await raw(port, 'NOT HTTP AT ALL\r\n\r\n')).toMatch(/^HTTP\/1\.1 400 /)
        expect((await browse(url)).status).toBe(200)
      },
    })
    expect(outcome.ok).toBe(true)
  })

  it('a cancelled sign-in in the browser (error=access_denied) is a failure with a clear message', async () => {
    const outcome = await authorize({
      accounts: fake.accountsUrl,
      clientId: fake.clientId,
      port: 0,
      open: async (url) => {
        const u = new URL(url)
        const res = await fetch(`${u.searchParams.get('redirect_uri') ?? ''}?error=access_denied&state=${u.searchParams.get('state') ?? ''}`)
        expect(res.status).toBe(200)
      },
    })
    expect(outcome).toEqual({ ok: false, error: 'The Spotify sign-in was cancelled.' })
  })

  it('times out, and can be cancelled; the listener is closed either way', async () => {
    let redirect = ''
    const timedOut = await authorize({ accounts: fake.accountsUrl, clientId: fake.clientId, port: 0, timeoutMs: 50, open: () => Promise.resolve(), onListening: (i) => (redirect = i.redirectUri) })
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) expect(timedOut.error).toMatch(/within 3 minutes/)
    await expect(fetch(`${redirect}?state=x`)).rejects.toThrow()
    const ctrl = new AbortController()
    const cancelled = authorize({ accounts: fake.accountsUrl, clientId: fake.clientId, port: 0, signal: ctrl.signal, open: () => Promise.resolve() })
    setTimeout(() => ctrl.abort(), 20)
    expect(await cancelled).toEqual({ ok: false, error: 'Connect was cancelled.' })
  })

  it('uses the registered port when it is free, and another loopback port when it is taken (Spotify allows any port with PKCE)', async () => {
    const { server, port } = await freePortServer()
    try {
      let seen = ''
      const outcome = await authorize({ accounts: fake.accountsUrl, clientId: fake.clientId, port, open: (url) => browse(url).then(() => undefined), onListening: (i) => (seen = i.redirectUri) })
      expect(outcome.ok).toBe(true)
      expect(seen).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      expect(seen).not.toBe(`http://127.0.0.1:${port}/callback`)
    } finally {
      server.close()
    }
    // Now free: it is used as is.
    let seen = ''
    await authorize({ accounts: fake.accountsUrl, clientId: fake.clientId, port, open: (url) => browse(url).then(() => undefined), onListening: (i) => (seen = i.redirectUri) })
    expect(seen).toBe(`http://127.0.0.1:${port}/callback`)
  })
})
