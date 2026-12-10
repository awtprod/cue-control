import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SpotifyError, type ApiRequest } from '../../../src/main/spotify/api'
import { abortableSleep, SpotifyPlayer, VOLUME_STEP_MS } from '../../../src/main/spotify/player'
import { createSpotifyCue } from '../../../src/shared/defaults'
import type { SpotifyCommand } from '../../../src/shared/engine'
import type { SpotifyCue } from '../../../src/shared/schema'

const LIST = 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'
const OTHER = 'spotify:playlist:4aawyAB9vmqN3uQ7FjRGTy'

interface Call {
  at: number
  method: string
  path: string
  query: Record<string, string>
  body: unknown
}

interface Device {
  id: string
  name: string
  is_active: boolean
  is_restricted?: boolean
  supports_volume: boolean
  volume_percent: number | null
}

function setup(devices: Device[] = [{ id: 'd1', name: 'Booth Laptop', is_active: true, supports_volume: true, volume_percent: 50 }]) {
  const t0 = Date.now()
  const calls: Call[] = []
  const reports: Array<{ id: string; message: string; severity: string }> = []
  const state = { context: null as string | null }
  let fail: (req: ApiRequest) => Error | null = () => null
  const player = new SpotifyPlayer({
    api: {
      call: <T>(req: ApiRequest): Promise<T | null> => {
        const query = Object.fromEntries(Object.entries(req.query ?? {}).map(([k, v]) => [k, String(v)]))
        calls.push({ at: Date.now() - t0, method: req.method, path: req.path, query, body: req.body })
        const err = fail(req)
        if (err) return Promise.reject(err)
        if (req.path === '/me/player/devices') return Promise.resolve({ devices } as T)
        if (req.method === 'GET' && req.path === '/me/player') return Promise.resolve({ context: state.context ? { uri: state.context } : null } as T)
        if (req.path === '/me/player/play') state.context = (req.body as { context_uri?: string } | undefined)?.context_uri ?? state.context
        return Promise.resolve(null)
      },
    },
    report: (id, message, severity) => reports.push({ id, message, severity }),
    now: () => Date.now(),
    sleep: abortableSleep,
    log: { info: () => undefined, warn: () => undefined },
  })
  const volumes = () => calls.filter((c) => c.path === '/me/player/volume').map((c) => ({ at: c.at, v: Number(c.query['volume_percent']) }))
  const names = () => calls.map((c) => `${c.method} ${c.path}`)
  return { player, calls, reports, volumes, names, setFail: (f: typeof fail) => (fail = f), devices, state }
}

function cue(o: Partial<SpotifyCue> = {}): SpotifyCue {
  return createSpotifyCue({ id: 'q1', playlist: LIST, volumePercent: 60, ...o })
}

const start = (id: string, c: SpotifyCue, fadeInMs = 0, takesOver: string[] = []): SpotifyCommand => ({ kind: 'start', instanceId: id, cue: c, fadeInMs, fadeInCurve: 'linear', takesOver })

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('starting', () => {
  it('selects the device, sets shuffle and repeat, starts at volume 0, plays the context, then steps up at most 4 times a second', async () => {
    const r = setup()
    r.player.handle(start('i1', cue(), 1_000))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.names().slice(0, 5)).toEqual(['GET /me/player/devices', 'PUT /me/player/shuffle', 'PUT /me/player/repeat', 'PUT /me/player/volume', 'PUT /me/player/play'])
    expect(r.calls[1]?.query).toEqual({ state: 'false', device_id: 'd1' })
    expect(r.calls[2]?.query).toEqual({ state: 'context', device_id: 'd1' })
    expect(r.calls[3]?.query).toEqual({ volume_percent: '0', device_id: 'd1' })
    expect(r.calls[4]).toMatchObject({ query: { device_id: 'd1' }, body: { context_uri: LIST, offset: { position: 0 }, position_ms: 0 } })
    await vi.advanceTimersByTimeAsync(1_500)
    const v = r.volumes()
    expect(v[0]?.v).toBe(0)
    expect(v.at(-1)?.v).toBe(60)
    for (let i = 1; i < v.length; i++) {
      expect(v[i]!.at - v[i - 1]!.at).toBeGreaterThanOrEqual(VOLUME_STEP_MS)
      expect(v[i]!.v).toBeGreaterThan(v[i - 1]!.v)
    }
    expect(v.length).toBeLessThanOrEqual(1 + 1_000 / VOLUME_STEP_MS + 1)
    expect(v.length).toBeGreaterThanOrEqual(4)
    expect(r.reports).toEqual([])
  })

  it('with no fade-in it sets the cue volume before playing and sends nothing after', async () => {
    const r = setup()
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.volumes().map((x) => x.v)).toEqual([60])
    expect(r.names().at(-1)).toBe('PUT /me/player/play')
  })

  it('a named device that is not active is transferred to first; shuffle omits the start offset', async () => {
    const r = setup([
      { id: 'd1', name: 'Booth Laptop', is_active: true, supports_volume: true, volume_percent: 50 },
      { id: 'd2', name: 'Lobby Speaker', is_active: false, supports_volume: true, volume_percent: 30 },
    ])
    r.player.handle(start('i1', cue({ deviceName: 'lobby speaker', shuffle: true })))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.calls[1]).toMatchObject({ method: 'PUT', path: '/me/player', body: { device_ids: ['d2'], play: false } })
    expect(r.calls.find((c) => c.path === '/me/player/shuffle')?.query).toEqual({ state: 'true', device_id: 'd2' })
    expect(r.calls.find((c) => c.path === '/me/player/play')?.body).toEqual({ context_uri: LIST })
  })

  it('resume carries on when Spotify is already on that playlist (play with no body), else starts it', async () => {
    const r = setup()
    r.state.context = LIST
    r.player.handle(start('i1', cue({ startFrom: 'resume' })))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.calls.find((c) => c.path === '/me/player/play')?.body).toBeUndefined()
    r.state.context = OTHER
    r.player.handle(start('i2', cue({ startFrom: 'resume' }), 0, ['i1']))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.calls.filter((c) => c.path === '/me/player/play').at(-1)?.body).toEqual({ context_uri: LIST })
  })
})

describe('fading out', () => {
  it('a release during the fade-in cancels it: the volume only goes down from there, then it pauses and puts the volume back', async () => {
    const r = setup()
    r.player.handle(start('i1', cue({ volumePercent: 80 }), 4_000))
    await vi.advanceTimersByTimeAsync(1_100)
    const before = r.volumes().at(-1)?.v ?? 0
    expect(before).toBeGreaterThan(0)
    expect(before).toBeLessThan(80)
    const n = r.volumes().length
    r.player.handle({ kind: 'fade-out', instanceId: 'i1', fadeOutMs: 1_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(3_000)
    const after = r.volumes().slice(n)
    const ramp = after.slice(0, -1) // the last one restores the level after the pause
    expect(ramp.length).toBeGreaterThan(1)
    for (const x of ramp) expect(x.v).toBeLessThanOrEqual(before)
    expect(ramp.at(-1)?.v).toBe(0)
    for (let i = 1; i < ramp.length; i++) expect(ramp[i]!.v).toBeLessThan(ramp[i - 1]!.v)
    const tail = r.names().slice(-2)
    expect(tail).toEqual(['PUT /me/player/pause', 'PUT /me/player/volume'])
    expect(after.at(-1)?.v).toBe(80)
  })

  it('a stop pauses at once and puts the volume back; commands for an instance that no longer plays are ignored', async () => {
    const r = setup()
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(0)
    r.player.handle({ kind: 'fade-out', instanceId: 'other', fadeOutMs: 1_000, curve: 'linear' })
    r.player.handle({ kind: 'stop', instanceId: 'other' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.names().filter((x) => x.includes('pause'))).toEqual([])
    r.player.handle({ kind: 'stop', instanceId: 'i1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(r.names().slice(-2)).toEqual(['PUT /me/player/pause', 'PUT /me/player/volume'])
  })

  it('panic pauses whatever plays', async () => {
    const r = setup()
    r.player.handle(start('i1', cue(), 5_000))
    await vi.advanceTimersByTimeAsync(600)
    r.player.handle({ kind: 'stop-all' })
    await vi.advanceTimersByTimeAsync(0)
    const after = r.calls.findIndex((c) => c.path === '/me/player/pause')
    expect(after).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(5_000)
    // Nothing more after the restore: the fade-in was cancelled.
    expect(r.calls.length).toBe(after + 2)
  })
})

describe('rate limits', () => {
  it('a 429 on a volume step holds the steps for its Retry-After', async () => {
    const r = setup()
    let limited = 0
    r.setFail((req) => {
      if (req.path === '/me/player/volume' && req.query?.['volume_percent'] !== 0 && limited++ === 0) return new SpotifyError('rate-limited', 'limited', 429, 2_000)
      return null
    })
    r.player.handle(start('i1', cue(), 4_000))
    await vi.advanceTimersByTimeAsync(5_000)
    const v = r.calls.filter((c) => c.path === '/me/player/volume')
    // 0 (start), the refused step, then nothing for 2 s.
    expect(v[2]!.at - v[1]!.at).toBeGreaterThanOrEqual(2_000)
    expect(Number(v.at(-1)?.query['volume_percent'])).toBe(60)
  })

  it('a long Retry-After on a command fails the cue at once instead of hanging it', async () => {
    const r = setup()
    r.setFail((req) => (req.path === '/me/player/play' ? new SpotifyError('rate-limited', 'Spotify is limiting requests (try again in 30 s).', 429, 30_000) : null))
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.reports).toEqual([{ id: 'i1', message: 'Spotify is limiting requests (try again in 30 s).', severity: 'error' }])
  })

  it('a short Retry-After on a command waits and tries once more', async () => {
    const r = setup()
    let n = 0
    r.setFail((req) => (req.path === '/me/player/play' && n++ === 0 ? new SpotifyError('rate-limited', 'limited', 429, 1_000) : null))
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(999)
    expect(r.calls.filter((c) => c.path === '/me/player/play')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(r.calls.filter((c) => c.path === '/me/player/play')).toHaveLength(2)
    expect(r.reports).toEqual([])
  })
})

describe('devices without volume control', () => {
  it('no volume requests, a warning, and the pause comes at the end of the fade time', async () => {
    const r = setup([{ id: 'd9', name: 'Lobby Speaker', is_active: true, supports_volume: false, volume_percent: null }])
    r.player.handle(start('i1', cue(), 2_000))
    await vi.advanceTimersByTimeAsync(2_500)
    expect(r.volumes()).toEqual([])
    expect(r.reports).toEqual([{ id: 'i1', message: expect.stringMatching(/does not allow volume control/), severity: 'warning' }])
    const t = Date.now()
    r.player.handle({ kind: 'fade-out', instanceId: 'i1', fadeOutMs: 3_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(2_999)
    expect(r.names()).not.toContain('PUT /me/player/pause')
    await vi.advanceTimersByTimeAsync(1)
    const pause = r.calls.find((c) => c.path === '/me/player/pause')
    expect(pause).toBeDefined()
    expect(Date.now() - t).toBe(3_000)
    expect(r.volumes()).toEqual([])
  })
})

describe('failures end the cue cleanly', () => {
  it('Premium required: one clear error, nothing more is sent, and a later stop does not pause', async () => {
    const r = setup()
    r.setFail((req) => (req.method === 'PUT' ? new SpotifyError('premium', 'Spotify Premium is required to control playback from Cue Control.', 403) : null))
    r.player.handle(start('i1', cue(), 1_000))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.reports).toEqual([{ id: 'i1', message: 'Spotify Premium is required to control playback from Cue Control.', severity: 'error' }])
    expect(r.names()).toEqual(['GET /me/player/devices', 'PUT /me/player/shuffle'])
    r.player.handle({ kind: 'stop', instanceId: 'i1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(r.names()).toHaveLength(2)
  })

  it('no active device: an error that says what to do, and nothing is sent', async () => {
    const r = setup([{ id: 'd1', name: 'Booth Laptop', is_active: false, supports_volume: true, volume_percent: 50 }])
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.reports[0]?.message).toBe('No active Spotify device: open Spotify on the device and play something once, or choose a device for the cue.')
    expect(r.names()).toEqual(['GET /me/player/devices'])
  })

  it('a named device that is not there, and a restricted one', async () => {
    const r = setup([{ id: 'd1', name: 'Booth Laptop', is_active: true, is_restricted: true, supports_volume: true, volume_percent: 50 }])
    r.player.handle(start('i1', cue({ deviceName: 'Stage Left' })))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.reports[0]?.message).toMatch(/“Stage Left” is not available/)
    r.player.handle(start('i2', cue()))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.reports[1]?.message).toMatch(/does not accept remote control/)
  })

  it('no network: an error, never a throw', async () => {
    const r = setup()
    r.setFail(() => new SpotifyError('network', 'Cannot reach Spotify (check the network).'))
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.reports).toEqual([{ id: 'i1', message: 'Cannot reach Spotify (check the network).', severity: 'error' }])
  })

  it('an unparseable playlist fails before anything is sent', async () => {
    const r = setup()
    r.player.handle(start('i1', cue({ playlist: 'my favourite songs' })))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.reports[0]?.message).toBe('This is not a Spotify playlist or album link.')
    expect(r.calls).toEqual([])
  })
})

describe('taking over', () => {
  it('a cue that takes over the playing one switches the context without a pause, fading from the current volume', async () => {
    const r = setup()
    r.player.handle(start('i1', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(0)
    // The first cue starts fading out; the next GO's cue takes over straight away.
    r.player.handle({ kind: 'fade-out', instanceId: 'i1', fadeOutMs: 5_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(1_100)
    const mid = r.volumes().at(-1)?.v ?? 0
    expect(mid).toBeLessThan(70)
    const n = r.calls.length
    r.player.handle(start('i2', cue({ id: 'q2', playlist: OTHER, volumePercent: 40 }), 1_000, ['i1']))
    await vi.advanceTimersByTimeAsync(6_000)
    const after = r.calls.slice(n)
    expect(after.map((c) => `${c.method} ${c.path}`)).not.toContain('PUT /me/player/pause')
    expect(after.find((c) => c.path === '/me/player/play')?.body).toMatchObject({ context_uri: OTHER })
    const steps = after.filter((c) => c.path === '/me/player/volume').map((c) => Number(c.query['volume_percent']))
    expect(steps).not.toContain(0) // never dropped to silence in between
    expect(steps.at(-1)).toBe(40)
  })
})

describe('the Inspector test', () => {
  it('plays at the cue volume and stops on request', async () => {
    const r = setup()
    const result = r.player.test(cue())
    await vi.advanceTimersByTimeAsync(0)
    expect(await result).toEqual({ ok: true, message: 'Playing on “Booth Laptop”.' })
    expect(r.player.testing).toBe(true)
    const stopped = r.player.testStop()
    await vi.advanceTimersByTimeAsync(0)
    expect(await stopped).toEqual({ ok: true, message: 'Paused.' })
    expect(r.names().slice(-2)).toEqual(['PUT /me/player/pause', 'PUT /me/player/volume'])
  })

  it('reports why it could not play, without touching the engine', async () => {
    const r = setup([])
    const result = r.player.test(cue())
    await vi.advanceTimersByTimeAsync(0)
    expect(await result).toMatchObject({ ok: false, error: expect.stringMatching(/No active Spotify device/) })
    expect(r.reports).toEqual([])
  })
})
