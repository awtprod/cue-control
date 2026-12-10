/**
 * Seeded randomized stress test of the Spotify player with the real SpotifySession against an
 * in-process fake of the Web API (50-300 ms per request, on fake timers). Each seed plays a random
 * show: starts (which take over every live Spotify cue, as the engine does), fade-outs, Stops,
 * stop-all, Panic and quitting, while the fake answers with random 503s (some after the request
 * took effect), 429s (Retry-After 1 s and 8 s), dropped connections and answers that never come,
 * and, on some seeds, devices that take no volume while they are not the active one.
 *
 * Invariants:
 *  (a) whenever music is heard, a live cue owns it or the player still tracks it (so a Stop, Panic
 *      or quitting pauses it); Panic with something playing always ends in a pause attempt;
 *  (b) a volume is never turned up on music that no live cue owns;
 *  (c) on seeds without failures, no device is left at 0 or a level between the ones a cue set;
 *  (d) no unhandled rejections, no timers or requests after dispose, a bounded number of pauses.
 *
 * A failure prints its seed. Replay one with STRESS_SEED=<n>; run more with STRESS_SEEDS=<count>.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SpotifySession, type FetchLike } from '../../../src/main/spotify/api'
import { abortableSleep, SpotifyPlayer } from '../../../src/main/spotify/player'
import { createSpotifyCue } from '../../../src/shared/defaults'
import type { SpotifyCommand } from '../../../src/shared/engine'

const ACCOUNTS = 'http://127.0.0.1:1/accounts'
const API = 'http://127.0.0.1:1/v1'
const PLAYLISTS = ['spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', 'spotify:playlist:4aawyAB9vmqN3uQ7FjRGTy', 'spotify:album:1ATL5GLyefJaxhQzSPVrLX']
const DEVICES = [
  { id: 'd1', name: 'Booth Laptop', own: 50 },
  { id: 'd2', name: 'Lobby Speaker', own: 30 },
  { id: 'd3', name: 'Stage Left', own: 40 },
]

/** mulberry32: a small seeded PRNG. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

type Fault = 'none' | '503-before' | '503-after' | '429-short' | '429-long' | 'drop-before' | 'drop-after' | 'timeout-after'

/** What the seeds exercised, summed (printed once, to show the faults really happen). */
const seen: Record<string, number> = {}
const count = (k: string) => (seen[k] = (seen[k] ?? 0) + 1)

async function runSeed(seed: number): Promise<string | null> {
  const rand = rng(seed)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
  const between = (lo: number, hi: number) => Math.round(lo + rand() * (hi - lo))
  const faulty = seed % 4 !== 0 // one seed in four runs without failures, for invariant (c)
  const refusesWhenInactive = rand() < 0.5
  let faultsOn = faulty
  let violation: string | null = null
  const fail = (m: string) => {
    if (violation === null) violation = `${m} (at ${Date.now() - t0} ms)`
  }
  const t0 = Date.now()
  /** What happened, for replaying a failing seed (STRESS_SEED=<n> prints it). */
  const trace: string[] = []
  const note = (m: string) => trace.push(`${String(Date.now() - t0).padStart(6)} ${m}`)

  // ---- what Spotify does
  const state = {
    playing: false,
    device: 'd1' as string | null,
    context: null as string | null,
    volume: Object.fromEntries(DEVICES.map((d) => [d.id, d.own])) as Record<string, number>,
  }
  /** Volumes a cue set as its level (allowed to remain at the end, besides each device's own). */
  const targets = new Map<string, Set<number>>(DEVICES.map((d) => [d.id, new Set([d.own])]))

  // ---- the engine (4.9): one live Spotify instance at most; a start takes over every live one
  const live = new Set<string>()
  let disposed = false
  let requests = 0
  let requestsAtDispose = -1
  let pauses = 0
  let ops = 0
  let slowInFlight = 0

  const apiAnswer = (method: string, path: string, q: URLSearchParams, body: unknown, liveAtSend: boolean): { status: number; body?: unknown } => {
    const dev = q.get('device_id') ?? state.device
    switch (`${method} ${path}`) {
      case 'GET /me/player/devices':
        return { status: 200, body: { devices: DEVICES.map((d) => ({ id: d.id, name: d.name, type: 'Computer', is_active: d.id === state.device, is_restricted: false, supports_volume: true, volume_percent: state.volume[d.id] })) } }
      case 'GET /me/player':
        return state.context === null ? { status: 204 } : { status: 200, body: { context: { uri: state.context }, is_playing: state.playing } }
      case 'PUT /me/player': {
        const id = (body as { device_ids: string[] }).device_ids[0] ?? null
        state.device = id // a transfer keeps playback going
        return { status: 204 }
      }
      case 'PUT /me/player/play': {
        const uri = (body as { context_uri?: string } | undefined)?.context_uri
        if (uri !== undefined) state.context = uri
        state.device = dev
        state.playing = true
        return { status: 204 }
      }
      case 'PUT /me/player/pause':
        if (dev !== state.device) return { status: 404, body: { error: { status: 404, message: 'Device not found' } } }
        if (!state.playing) return { status: 403, body: { error: { status: 403, message: 'Player command failed: Restriction violated', reason: 'UNKNOWN' } } }
        state.playing = false
        return { status: 204 }
      case 'PUT /me/player/volume': {
        if (dev === null) return { status: 404, body: { error: { status: 404, message: 'Player command failed: No active device found', reason: 'NO_ACTIVE_DEVICE' } } }
        if (refusesWhenInactive && dev !== state.device) return { status: 404, body: { error: { status: 404, message: 'Device not found' } } }
        const v = Number(q.get('volume_percent'))
        const before = state.volume[dev] ?? 0
        // (b): never turned up on music no live cue owns (judged when the request was sent).
        if (state.playing && dev === state.device && v > before && !liveAtSend && !disposed) fail(`volume raised ${before} -> ${v} on ${dev} while it plays and no live cue owns it`)
        state.volume[dev] = v
        return { status: 204 }
      }
      case 'PUT /me/player/shuffle':
      case 'PUT /me/player/repeat':
        return { status: 204 }
      default:
        return { status: 404, body: { error: { status: 404, message: `no such endpoint ${method} ${path}` } } }
    }
  }

  const respond = (status: number, body?: unknown, headers: Record<string, string> = {}) => ({
    status,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    text: () => Promise.resolve(body === undefined ? '' : JSON.stringify(body)),
  })

  let pausesInFlight = 0
  const fetch: FetchLike = async (url, init) => {
    const isPause = url.includes('/me/player/pause')
    if (isPause) pausesInFlight++
    try {
      return await serve(url, init)
    } finally {
      if (isPause) pausesInFlight--
    }
  }
  const serve: FetchLike = async (url, init) => {
    if (url.startsWith(ACCOUNTS)) {
      await sleep(50)
      return respond(200, { access_token: 'at', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt', scope: '' })
    }
    if (disposed) fail(`request after dispose: ${init.method} ${url}`)
    requests++
    const u = new URL(url)
    const path = u.pathname.replace(/^\/v1/, '')
    if (path === '/me/player/pause') pauses++
    note(`> ${init.method} ${path}${u.search}${init.body ? ` ${init.body}` : ''}`)
    const liveAtSend = live.size > 0
    const total = between(50, 300)
    const effectAt = between(10, total - 10)
    const r = faultsOn ? rand() : 1
    const fault: Fault =
      r < 0.05 ? '503-before' : r < 0.09 ? '503-after' : r < 0.11 ? '429-short' : r < 0.12 ? '429-long' : r < 0.14 ? 'drop-before' : r < 0.16 ? 'drop-after' : r < 0.165 ? 'timeout-after' : 'none'
    if (fault !== 'none') count(fault)
    if (fault !== 'none' && path === '/me/player/play' && fault.endsWith('after')) count('play lost after it took effect')
    if (path === '/me/player/play') count('play')
    await sleep(effectAt)
    if (fault === '503-before') {
      await sleep(total - effectAt)
      return respond(503, { error: { status: 503, message: 'Service unavailable' } })
    }
    if (fault === '429-short' || fault === '429-long') {
      await sleep(total - effectAt)
      return respond(429, { error: { status: 429, message: 'API rate limit exceeded' } }, { 'retry-after': fault === '429-short' ? '1' : '8' })
    }
    if (fault === 'drop-before') throw new TypeError('fetch failed')
    const body = init.body === undefined || init.body === '' ? undefined : (JSON.parse(init.body) as unknown)
    const answer = apiAnswer(init.method, path, u.searchParams, body, liveAtSend)
    note(`  ${init.method} ${path} took effect: ${answer.status} (${fault}) playing=${state.playing} on ${state.device} ${JSON.stringify(state.volume)}`)
    if (fault === 'drop-after') throw new TypeError('fetch failed')
    if (fault === 'timeout-after') {
      slowInFlight++
      await sleep(8_000 - effectAt)
      slowInFlight--
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    }
    await sleep(total - effectAt)
    if (fault === '503-after') return respond(503, { error: { status: 503, message: 'Service unavailable' } })
    return respond(answer.status, answer.body)
  }

  const session = new SpotifySession({ fetch, urls: { accounts: ACCOUNTS, api: API }, now: () => Date.now(), onRefreshToken: () => undefined })
  session.restore('client', 'rt')
  const player = new SpotifyPlayer({
    api: session,
    rate: session.rate,
    report: (id, message, severity) => {
      note(`report ${id} ${severity}: ${message}`)
      // The engine fails the cue and sends its stop (it is no longer live).
      if (severity === 'error' && live.has(id)) {
        live.delete(id)
        queueMicrotask(() => handle({ kind: 'stop', instanceId: id }))
      }
    },
    now: () => Date.now(),
    sleep: abortableSleep,
    log: { info: () => undefined, warn: () => undefined },
  })

  /** Let time pass, checking (a) as it goes. */
  const handle = (cmd: SpotifyCommand) => {
    note(`engine: ${cmd.kind}${'instanceId' in cmd ? ` ${cmd.instanceId}` : ''}${cmd.kind === 'start' ? ` fade ${cmd.fadeInMs} on ${cmd.cue.deviceName ?? 'active'} at ${cmd.cue.volumePercent} takes over [${cmd.takesOver.join(',')}]` : ''}`)
    player.handle(cmd)
  }
  /** Checks due at a time (a Panic's pause may wait behind a request in flight: up to 8 s). */
  const due: Array<{ at: number; check: () => void }> = []
  const runDue = (all = false) => {
    for (const d of [...due]) {
      if (all || Date.now() >= d.at) {
        due.splice(due.indexOf(d), 1)
        d.check()
      }
    }
  }
  const pass = async (ms: number, step = 50) => {
    for (let t = 0; t < ms && violation === null; t += step) {
      await vi.advanceTimersByTimeAsync(Math.min(step, ms - t))
      if (!disposed && state.playing && live.size === 0 && !player.playing) fail(`music plays on ${state.device} with no live cue and the player does not track it`)
      runDue()
    }
  }

  /** Panic / stop-all: if music is heard then (or starts after: a play in flight), a pause must follow. */
  const panic = () => {
    const before = pauses
    const heard = state.playing && pausesInFlight === 0 // a pause on its way counts
    live.clear()
    handle({ kind: 'stop-all' })
    due.push({ at: Date.now() + 9_000, check: () => heard && pauses === before && fail('stop-all with music playing sent no pause') })
  }

  let n = 0
  let quitAt = -1
  let shutdownTimedOut = false
  const steps = between(10, 30)
  for (let s = 0; s < steps && violation === null; s++) {
    ops++
    const r = rand()
    if (r < 0.4) {
      const id = `i${++n}`
      const fadeInMs = pick([0, 0, 500, 2_000])
      const volumePercent = pick([25, 40, 60, 80])
      const deviceName = pick([null, null, 'Booth Laptop', 'Lobby Speaker', 'Stage Left'])
      const cue = createSpotifyCue({ id: `q${n}`, playlist: pick(PLAYLISTS), deviceName, volumePercent, shuffle: rand() < 0.3 })
      for (const d of DEVICES) targets.get(d.id)?.add(volumePercent)
      const takesOver = [...live]
      live.clear()
      live.add(id)
      const cmd: SpotifyCommand = { kind: 'start', instanceId: id, cue, fadeInMs, fadeInCurve: 'linear', takesOver }
      handle(cmd)
    } else if (r < 0.6) {
      const id = [...live][0]
      if (id !== undefined) {
        const ms = between(300, 3_000)
        handle({ kind: 'fade-out', instanceId: id, fadeOutMs: ms, curve: 'linear' })
        setTimeout(() => {
          if (live.delete(id)) handle({ kind: 'stop', instanceId: id }) // the fade-out is done
        }, ms)
      }
    } else if (r < 0.75) {
      const id = [...live][0]
      if (id !== undefined) {
        live.delete(id)
        handle({ kind: 'stop', instanceId: id })
      }
    } else if (r < 0.9) {
      count('stop-all')
      panic() // stop-all and Panic send the same command to the player
    } else if (r < 0.95 && s > 3) {
      // Quit: shutdown for up to 2 s, then dispose (as the app does).
      live.clear()
      const wasHeard = state.playing && pausesInFlight === 0 // a pause on its way counts
      const before = pauses
      let done = false
      note('quit')
      void player.shutdown().then(() => (done = true))
      for (let t = 0; t < 2_000 && !done; t += 50) await vi.advanceTimersByTimeAsync(50)
      shutdownTimedOut = !done
      if ((wasHeard || (state.playing && pausesInFlight === 0)) && pauses === before && slowInFlight === 0) fail('quitting with something playing sent no pause')
      player.dispose()
      disposed = true
      requestsAtDispose = requests
      quitAt = s
      count('quit')
      break
    }
    await pass(between(0, 1_500))
  }

  if (!disposed && violation === null) {
    // Settle: no more failures, Panic, and everything must end quiet.
    faultsOn = false
    await pass(9_000, 250) // answers that never come (8 s) and long Retry-Afters run out
    panic()
    await pass(12_000, 250)
    runDue(true)
    if (state.playing) fail(`still playing on ${state.device} after Panic`)
    if (player.playing) fail('the player still tracks music after Panic')
    if (!faulty) {
      for (const d of DEVICES) {
        const v = state.volume[d.id] ?? 0
        if (!(targets.get(d.id)?.has(v) ?? false)) fail(`${d.id} left at ${v} (its own level ${d.own}, or a cue's level, expected)`)
      }
    }
    player.dispose()
    disposed = true
    requestsAtDispose = requests
  } else if (!faulty && quitAt >= 0 && !shutdownTimedOut && violation === null) {
    for (const d of DEVICES) {
      const v = state.volume[d.id] ?? 0
      if (!(targets.get(d.id)?.has(v) ?? false)) fail(`${d.id} left at ${v} after quitting`)
    }
  }

  // (d): nothing after dispose.
  await vi.advanceTimersByTimeAsync(10_000)
  if (requests > requestsAtDispose && requestsAtDispose >= 0) fail(`${requests - requestsAtDispose} request(s) sent after dispose`)
  if (violation !== null && process.env['STRESS_SEED'] !== undefined) console.log(trace.join('\n'))
  if (vi.getTimerCount() > 0) fail(`${vi.getTimerCount()} timer(s) alive after dispose`)
  if (pauses > 3 * ops + 6) fail(`${pauses} pause requests for ${ops} commands`)
  return violation
}

const SEEDS = process.env['STRESS_SEED'] !== undefined ? [Number(process.env['STRESS_SEED'])] : Array.from({ length: Number(process.env['STRESS_SEEDS'] ?? 200) }, (_, i) => i + 1)

describe('Spotify player under random shows and random failures', () => {
  const rejections: unknown[] = []
  const onRejection = (err: unknown) => rejections.push(err)
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 })
    process.on('unhandledRejection', onRejection)
  })
  afterEach(() => {
    process.off('unhandledRejection', onRejection)
    vi.useRealTimers()
  })

  it(`keeps every invariant on ${SEEDS.length} seed(s)`, async () => {
    const failed: string[] = []
    for (const seed of SEEDS) {
      rejections.length = 0
      vi.clearAllTimers()
      vi.setSystemTime(1_000_000)
      let v = await runSeed(seed).catch((err: unknown) => `threw: ${err instanceof Error ? err.stack : String(err)}`)
      await Promise.resolve()
      if (v === null && rejections.length > 0) v = `unhandled rejection: ${String(rejections[0])}`
      if (v !== null) failed.push(`seed ${seed}: ${v}`)
    }
    console.log(`exercised: ${Object.entries(seen).map(([k, v]) => `${k} ${v}`).join(', ')}`)
    if (failed.length > 0) console.log(`${failed.length} of ${SEEDS.length} seeds failed (replay one with STRESS_SEED=<n>):\n${failed.join('\n')}`)
    expect(failed).toEqual([])
  }, 300_000)
})
