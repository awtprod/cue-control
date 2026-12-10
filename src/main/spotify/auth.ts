// Signing in to Spotify from a desktop app: Authorization Code with PKCE (RFC 7636) and a loopback
// redirect (RFC 8252). No client secret exists anywhere.
//
// This is the app's only HTTP listener, and it is kept as small as it can be: bound to 127.0.0.1
// only, alive only while a sign-in is waiting (at most AUTH_TIMEOUT_MS), it answers exactly one
// request that carries the expected `state` (anything else gets a 400 or 404 and is ignored), checks
// the Host header (no DNS rebinding through a browser), serves a fixed page with no scripts, and
// closes as soon as that one request is answered. It is not a renderer page: the renderers' CSP
// and permission policy (DESIGN.md 6) do not change.

import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SPOTIFY_REDIRECT_PATH, SPOTIFY_REDIRECT_PORT, SPOTIFY_SCOPES } from '../../shared/spotify'

/** How long Connect waits for the browser sign-in. */
export const AUTH_TIMEOUT_MS = 3 * 60_000

/** base64url without padding (RFC 4648 section 5). */
function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** A PKCE code verifier: 64 random bytes, 86 characters from the unreserved set (43..128 allowed). */
export function createVerifier(random: (n: number) => Buffer = randomBytes): string {
  return base64url(random(64))
}

/** S256 code challenge for a verifier. */
export function challengeFor(verifier: string): string {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest())
}

export function createState(random: (n: number) => Buffer = randomBytes): string {
  return base64url(random(32))
}

export function authorizeUrl(accounts: string, p: { clientId: string; redirectUri: string; challenge: string; state: string }): string {
  const u = new URL(`${accounts}/authorize`)
  u.searchParams.set('client_id', p.clientId)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('redirect_uri', p.redirectUri)
  u.searchParams.set('code_challenge_method', 'S256')
  u.searchParams.set('code_challenge', p.challenge)
  u.searchParams.set('state', p.state)
  u.searchParams.set('scope', SPOTIFY_SCOPES.join(' '))
  return u.toString()
}

export type AuthOutcome = { ok: true; code: string; verifier: string; redirectUri: string } | { ok: false; error: string }

export interface AuthorizeOptions {
  accounts: string
  clientId: string
  /** Opens the sign-in page in the system browser. */
  open: (url: string) => Promise<void>
  /** Port to try first (the one the operator registered); a free one is used when it is taken. */
  port?: number
  timeoutMs?: number
  signal?: AbortSignal
  /** Called once the listener is up, with the authorize URL (tests drive the callback from it). */
  onListening?: (info: { url: string; redirectUri: string }) => void
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="font-family:system-ui,sans-serif;margin:3rem"><h1>${title}</h1><p>${text}</p></body></html>`

function answer(res: ServerResponse, status: number, title: string, text: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    // No scripts, no subresources; the inline style attribute is the page's only styling.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  })
  res.end(PAGE(title, text))
}

async function listen(server: Server, port: number): Promise<number> {
  const tryPort = (p: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve((server.address() as AddressInfo).port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen({ port: p, host: '127.0.0.1', exclusive: true })
    })
  try {
    return await tryPort(port)
  } catch (err) {
    // Spotify accepts any loopback port for PKCE when the path matches the registered URI.
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' || (err as NodeJS.ErrnoException).code === 'EACCES') return tryPort(0)
    throw err
  }
}

/**
 * Run the browser sign-in: listen on the loopback, open Spotify's authorize page, and wait for the
 * one redirect that carries our `state`. Resolves with the code and the verifier to exchange it
 * with; never rejects (failures are `{ ok: false }`). The listener is closed whatever happens.
 */
export async function authorize(opts: AuthorizeOptions): Promise<AuthOutcome> {
  const verifier = createVerifier()
  const state = createState()
  let settle: (o: AuthOutcome) => void = () => undefined
  const outcome = new Promise<AuthOutcome>((resolve) => (settle = resolve))
  let port = 0
  let done = false

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    if (done) return answer(res, 410, 'Already done', 'This sign-in is finished. You can close this tab.')
    const host = req.headers.host ?? ''
    if (host !== `127.0.0.1:${port}`) return answer(res, 400, 'Wrong address', 'Open this page through 127.0.0.1 only.')
    if (req.method !== 'GET') return answer(res, 405, 'Not allowed', 'Only the Spotify sign-in redirect is answered here.')
    let url: URL
    try {
      // Any process on this computer can send anything here: a target such as `//[` does not parse.
      url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    } catch {
      return answer(res, 400, 'Bad request', 'Nothing here.')
    }
    if (url.pathname !== SPOTIFY_REDIRECT_PATH) return answer(res, 404, 'Not found', 'Nothing here.')
    if (url.searchParams.get('state') !== state) {
      return answer(res, 400, 'Sign-in not recognised', 'This sign-in link does not belong to the Connect you started. Press Connect in Cue Control again.')
    }
    done = true
    const error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    if (error !== null || code === null || code === '') {
      answer(res, 200, 'Not connected', 'Spotify did not connect Cue Control. You can close this tab and try again from Cue Control.')
      settle({ ok: false, error: error === 'access_denied' ? 'The Spotify sign-in was cancelled.' : `Spotify did not sign in${error ? ` (${error})` : ''}.` })
    } else {
      answer(res, 200, 'Connected', 'Cue Control is connected to Spotify. You can close this tab.')
      settle({ ok: true, code, verifier, redirectUri })
    }
  }
  // This runs in main: nothing a request does may throw out of it (an uncaught throw in an http
  // callback would take Cue Control down).
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      handle(req, res)
    } catch {
      try {
        if (!res.headersSent) answer(res, 400, 'Bad request', 'Nothing here.')
        else res.destroy()
      } catch {
        res.destroy()
      }
    }
  })
  // Malformed requests the HTTP parser itself rejects: answer 400 and close, never throw.
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    else socket.destroy()
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  server.maxRequestsPerSocket = 1

  let redirectUri = ''
  const timer = setTimeout(() => settle({ ok: false, error: 'No answer from the Spotify sign-in within 3 minutes. Press Connect to try again.' }), opts.timeoutMs ?? AUTH_TIMEOUT_MS)
  const onAbort = () => settle({ ok: false, error: 'Connect was cancelled.' })
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (opts.signal?.aborted) return { ok: false, error: 'Connect was cancelled.' }
    try {
      port = await listen(server, opts.port ?? SPOTIFY_REDIRECT_PORT)
    } catch (err) {
      return { ok: false, error: `Could not wait for the sign-in on this computer: ${(err as Error).message}` }
    }
    // A server error after listening has no other listener: never let it become an uncaught throw.
    server.on('error', () => undefined)
    redirectUri = `http://127.0.0.1:${port}${SPOTIFY_REDIRECT_PATH}`
    const url = authorizeUrl(opts.accounts, { clientId: opts.clientId, redirectUri, challenge: challengeFor(verifier), state })
    opts.onListening?.({ url, redirectUri })
    try {
      await opts.open(url)
    } catch (err) {
      return { ok: false, error: `Could not open the browser: ${(err as Error).message}` }
    }
    return await outcome
  } finally {
    done = true
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    server.close()
    // With `Connection: close` the answered socket ends by itself; browsers' spare connections go now.
    server.closeIdleConnections()
    setTimeout(() => server.closeAllConnections(), 1_000).unref()
  }
}
