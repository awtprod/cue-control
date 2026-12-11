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

/**
 * A fake Web API. `delayMs`: how long every request takes (the real one takes ~100-200 ms), so
 * commands overlap the way they do in a show. `state` is what Spotify would be doing: whether it
 * plays, on which device, and each device's volume.
 */
function setup(
  devices: Device[] = [{ id: 'd1', name: 'Booth Laptop', is_active: true, supports_volume: true, volume_percent: 50 }],
  opts: { delayMs?: number; volumeNeedsActive?: boolean } = {},
) {
  const t0 = Date.now()
  const calls: Call[] = []
  const reports: Array<{ id: string; message: string; severity: string }> = []
  const state = {
    context: null as string | null,
    playing: false,
    device: devices.find((d) => d.is_active)?.id ?? null,
    volume: Object.fromEntries(devices.map((d) => [d.id, d.volume_percent])) as Record<string, number | null>,
  }
  /** What is heard after every change while Spotify plays: on which device, how loud, which playlist. */
  const audible: Array<{ at: number; device: string | null; volume: number | null; context: string | null }> = []
  let fail: (req: ApiRequest) => Error | null = () => null
  /** Fails a request after it took effect (the answer is lost: a 5xx, a dropped connection). */
  let failAfter: (req: ApiRequest) => Error | null = () => null
  const answer = (req: ApiRequest): unknown => {
    const r = mutate(req)
    const lost = failAfter(req)
    if (state.playing) audible.push({ at: Date.now() - t0, device: state.device, volume: state.device === null ? null : (state.volume[state.device] ?? null), context: state.context })
    if (lost) throw lost
    return r
  }
  const mutate = (req: ApiRequest): unknown => {
    const err = fail(req)
    if (err) throw err
    const dev = typeof req.query?.['device_id'] === 'string' ? req.query['device_id'] : state.device
    // Some devices take no volume until they are the active one (the Web API answers 404).
    if (opts.volumeNeedsActive && req.path === '/me/player/volume' && dev !== state.device) throw new SpotifyError('no-device', 'Device not found', 404)
    if (req.path === '/me/player/devices') return { devices: devices.map((d) => ({ ...d, is_active: d.id === state.device, volume_percent: state.volume[d.id] ?? null })) }
    if (req.method === 'GET' && req.path === '/me/player') return { context: state.context ? { uri: state.context } : null }
    // A transfer keeps playback going (play: false only means "do not start it").
    if (req.path === '/me/player') state.device = (req.body as { device_ids: string[] }).device_ids[0] ?? state.device
    if (req.path === '/me/player/play') {
      state.context = (req.body as { context_uri?: string } | undefined)?.context_uri ?? state.context
      state.device = dev
      state.playing = true
    }
    if (req.path === '/me/player/pause') state.playing = false
    if (req.path === '/me/player/volume' && dev !== null) state.volume[dev] = Number(req.query?.['volume_percent'])
    return null
  }
  const player = new SpotifyPlayer({
    api: {
      call: async <T>(req: ApiRequest): Promise<T | null> => {
        const query = Object.fromEntries(Object.entries(req.query ?? {}).map(([k, v]) => [k, String(v)]))
        calls.push({ at: Date.now() - t0, method: req.method, path: req.path, query, body: req.body })
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs))
        return answer(req) as T | null
      },
    },
    report: (id, message, severity) => reports.push({ id, message, severity }),
    now: () => Date.now(),
    sleep: abortableSleep,
    log: { info: () => undefined, warn: () => undefined },
  })
  const volumes = () => calls.filter((c) => c.path === '/me/player/volume').map((c) => ({ at: c.at, v: Number(c.query['volume_percent']) }))
  const names = () => calls.map((c) => `${c.method} ${c.path}`)
  return { player, calls, reports, volumes, names, setFail: (f: typeof fail) => (fail = f), setFailAfter: (f: typeof failAfter) => (failAfter = f), devices, state, t0, audible }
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

  it('a named device that is not active gets its start volume, then playback is transferred to it; shuffle omits the start offset', async () => {
    const r = setup([
      { id: 'd1', name: 'Booth Laptop', is_active: true, supports_volume: true, volume_percent: 50 },
      { id: 'd2', name: 'Lobby Speaker', is_active: false, supports_volume: true, volume_percent: 30 },
    ])
    r.player.handle(start('i1', cue({ deviceName: 'lobby speaker', shuffle: true })))
    await vi.advanceTimersByTimeAsync(0)
    expect(r.calls[1]).toMatchObject({ method: 'PUT', path: '/me/player/volume', query: { volume_percent: '60', device_id: 'd2' } })
    expect(r.calls[2]).toMatchObject({ method: 'PUT', path: '/me/player', body: { device_ids: ['d2'], play: false } })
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

// Review round 1: a slow Spotify (150 ms a request) lets commands overlap the way they do in a show.
const SLOW = { delayMs: 150 }
const TWO_DEVICES: Device[] = [
  { id: 'd1', name: 'Booth Laptop', is_active: true, supports_volume: true, volume_percent: 50 },
  { id: 'd2', name: 'Lobby Speaker', is_active: false, supports_volume: true, volume_percent: 30 },
]

describe('whatever ends the last Spotify instance silences the device', () => {
  it('a takeover released before its music began (GO on a light cue) fades out and pauses the music it took over', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.state.playing).toBe(true)
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40 }), 1_000, ['A']))
    await vi.advanceTimersByTimeAsync(200) // B is still listing the devices
    r.player.handle({ kind: 'fade-out', instanceId: 'B', fadeOutMs: 1_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(r.state.playing).toBe(false)
    expect(r.player.playing).toBe(false)
    // It faded (from where A was) rather than cutting, and the level is back for the next manual play.
    const pauseAt = r.calls.findIndex((c) => c.path === '/me/player/pause')
    const steps = r.calls.slice(0, pauseAt).filter((c) => c.path === '/me/player/volume').map((c) => Number(c.query['volume_percent']))
    expect(steps.at(-1)).toBe(0)
    // Back to the device's own level from before any cue (50), not A's 70.
    expect(r.state.volume['d1']).toBe(50)
  })

  it('at any moment of a takeover, a Stop or a release of the new cue leaves nothing playing', async () => {
    for (const end of ['stop', 'fade-out'] as const) {
      for (const at of [0, 100, 200, 350, 500, 650, 800, 1_000, 1_500]) {
        const r = setup(undefined, SLOW)
        r.player.handle(start('A', cue({ volumePercent: 70 })))
        await vi.advanceTimersByTimeAsync(2_000)
        r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40 }), 1_000, ['A']))
        await vi.advanceTimersByTimeAsync(at)
        r.player.handle(end === 'stop' ? { kind: 'stop', instanceId: 'B' } : { kind: 'fade-out', instanceId: 'B', fadeOutMs: 500, curve: 'linear' })
        await vi.advanceTimersByTimeAsync(5_000)
        expect({ end, at, playing: r.state.playing }).toEqual({ end, at, playing: false })
        expect(r.player.playing).toBe(false)
      }
    }
  })

  it('a takeover that fails pauses what it took over', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue()))
    await vi.advanceTimersByTimeAsync(2_000)
    r.setFail((req) => (req.path === '/me/player/play' ? new SpotifyError('not-found', 'Spotify could not find it.', 404) : null))
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER }), 0, ['A']))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.reports).toEqual([{ id: 'B', message: 'Spotify could not find it.', severity: 'error' }])
    expect(r.state.playing).toBe(false)
  })
})

describe('a long Retry-After never holds a pause', () => {
  it('a fade-out ends on time: steps a 60 s Retry-After would hold are skipped and it pauses at the fade end', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 80 })))
    await vi.advanceTimersByTimeAsync(2_000)
    let limited = 0
    r.setFail((req) => (req.path === '/me/player/volume' && limited++ === 0 ? new SpotifyError('rate-limited', 'limited', 429, 60_000) : null))
    const t = Date.now() - r.t0
    r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 3_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(4_000)
    const pause = r.calls.find((c) => c.path === '/me/player/pause')
    expect(pause).toBeDefined()
    expect(pause!.at - t).toBeLessThanOrEqual(3_000 + VOLUME_STEP_MS)
    expect(r.state.playing).toBe(false)
  })

  it('a Stop and a panic during a long Retry-After still try the pause at once', async () => {
    for (const cmd of [{ kind: 'stop', instanceId: 'A' }, { kind: 'stop-all' }] as const) {
      const r = setup(undefined, SLOW)
      r.player.handle(start('A', cue({ volumePercent: 80 })))
      await vi.advanceTimersByTimeAsync(2_000)
      let limited = 0
      r.setFail((req) => (req.path === '/me/player/volume' && limited++ === 0 ? new SpotifyError('rate-limited', 'limited', 429, 60_000) : null))
      r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 10_000, curve: 'linear' })
      await vi.advanceTimersByTimeAsync(1_000) // the first step was refused: blocked for 60 s
      r.player.handle(cmd)
      await vi.advanceTimersByTimeAsync(400)
      expect(r.state.playing).toBe(false)
    }
  })
})

describe('the device volume is put back on every way out', () => {
  it('a fade-in start cancelled after it set the volume to 0 but before play puts the device level back and does not play', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('i1', cue({ volumePercent: 60 }), 2_000))
    // devices, shuffle, repeat, then volume 0 (in flight from 450 to 600 ms), then play.
    await vi.advanceTimersByTimeAsync(500)
    expect(r.calls.at(-1)?.query).toMatchObject({ volume_percent: '0' })
    r.player.handle({ kind: 'stop', instanceId: 'i1' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.names()).not.toContain('PUT /me/player/play')
    expect(r.state.playing).toBe(false)
    expect(r.state.volume['d1']).toBe(50) // the device's own level from before the cue
  })

  it('a fade-out cut short by a new cue on another device puts the old device back to its level', async () => {
    const r = setup(TWO_DEVICES, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 4_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(r.state.volume['d1']).toBeLessThan(70)
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40, deviceName: 'Lobby Speaker' })))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(r.state).toMatchObject({ playing: true, device: 'd2', context: OTHER })
    expect(r.state.volume).toEqual({ d1: 50, d2: 40 }) // d1 back to its own level, as before A
  })
})

describe('shuffle and repeat are best effort', () => {
  it('a refused shuffle does not fail the cue: it is tried again after play, then a warning', async () => {
    const r = setup(undefined, SLOW)
    r.setFail((req) => (req.path === '/me/player/shuffle' ? new SpotifyError('server', 'Spotify had a problem (HTTP 502). Try again.', 502) : null))
    r.player.handle(start('i1', cue({ shuffle: true })))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.state.playing).toBe(true)
    expect(r.names().filter((n) => n === 'PUT /me/player/shuffle')).toHaveLength(2)
    expect(r.reports).toEqual([{ id: 'i1', message: 'Spotify did not take shuffle; the playlist plays anyway.', severity: 'warning' }])
  })

  it('a repeat refused before play and taken after it: no warning', async () => {
    const r = setup(undefined, SLOW)
    let n = 0
    r.setFail((req) => (req.path === '/me/player/repeat' && n++ === 0 ? new SpotifyError('no-device', 'No active Spotify device.', 404) : null))
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.state.playing).toBe(true)
    const names = r.names()
    expect(names.lastIndexOf('PUT /me/player/repeat')).toBeGreaterThan(names.indexOf('PUT /me/player/play'))
    expect(r.reports).toEqual([])
  })
})

describe('quitting', () => {
  it('quitting before the first cue’s play goes out cancels it (nothing plays); until then the player counts as playing', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('i1', cue()))
    await vi.advanceTimersByTimeAsync(400)
    expect(r.player.playing).toBe(true) // index.ts only waits for the pause when this is true
    const done = r.player.shutdown()
    await vi.advanceTimersByTimeAsync(2_000)
    await done
    expect(r.state.playing).toBe(false)
  })

  it('a pause waiting out a Retry-After does not hold the queue once the player is disposed', async () => {
    const r = setup()
    r.player.handle(start('A', cue()))
    await vi.advanceTimersByTimeAsync(0)
    let n = 0
    r.setFail((req) => (req.path === '/me/player/pause' && n++ === 0 ? new SpotifyError('rate-limited', 'limited', 429, 4_000) : null))
    r.player.handle({ kind: 'stop', instanceId: 'A' })
    await vi.advanceTimersByTimeAsync(100)
    let idle = false
    void r.player.idle().then(() => (idle = true))
    r.player.dispose()
    await vi.advanceTimersByTimeAsync(100)
    expect(idle).toBe(true)
  })
})

// Review round 2.
const THIRD = 'spotify:album:4aawyAB9vmqN3uQ7FjRGTy'

describe('moving playback to another device', () => {
  it('a takeover onto another device never lets the old music be heard there above the start level', async () => {
    const r = setup(TWO_DEVICES, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    const mark = r.audible.length
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40, deviceName: 'Lobby Speaker' }), 1_000, ['A']))
    await vi.advanceTimersByTimeAsync(4_000)
    const onSpeaker = r.audible.slice(mark).filter((a) => a.device === 'd2')
    // A's playlist did reach the speaker (the transfer keeps playing), but only at 0.
    expect(onSpeaker.filter((a) => a.context === LIST).map((a) => a.volume)).toEqual(expect.arrayContaining([0]))
    expect(onSpeaker.filter((a) => a.context === LIST && (a.volume ?? 0) > 0)).toEqual([])
    const b = onSpeaker.filter((a) => a.context === OTHER).map((a) => a.volume ?? 0)
    expect(b[0]).toBe(0)
    expect(b.at(-1)).toBe(40)
    for (let i = 1; i < b.length; i++) expect(b[i]!).toBeGreaterThanOrEqual(b[i - 1]!)
    const names = r.names()
    expect(names.indexOf('PUT /me/player/volume', names.lastIndexOf('GET /me/player/devices'))).toBeLessThan(names.lastIndexOf('PUT /me/player'))
  })

  it('when Spotify will not set the volume of a device that is not active, it pauses before the transfer', async () => {
    const r = setup(TWO_DEVICES, { ...SLOW, volumeNeedsActive: true })
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    const mark = r.audible.length
    const n = r.calls.length
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40, deviceName: 'Lobby Speaker' }), 1_000, ['A']))
    await vi.advanceTimersByTimeAsync(4_000)
    const after = r.calls.slice(n).map((c) => `${c.method} ${c.path}`)
    expect(after.indexOf('PUT /me/player/pause')).toBeGreaterThan(-1)
    expect(after.indexOf('PUT /me/player/pause')).toBeLessThan(after.indexOf('PUT /me/player'))
    const onSpeaker = r.audible.slice(mark).filter((a) => a.device === 'd2')
    expect(onSpeaker.filter((a) => a.context === LIST)).toEqual([])
    expect(onSpeaker.filter((a) => a.context === OTHER).map((a) => a.volume)[0]).toBe(0)
    expect(r.state).toMatchObject({ playing: true, device: 'd2', context: OTHER })
    expect(r.state.volume['d2']).toBe(40)
  })

  it('the old device gets its level back as soon as the music has moved, not after the fade-in', async () => {
    const r = setup(TWO_DEVICES, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40, deviceName: 'Lobby Speaker' }), 4_000, ['A']))
    const plays = () => r.calls.filter((c) => c.path === '/me/player/play').length
    for (let i = 0; i < 40 && plays() < 2; i++) await vi.advanceTimersByTimeAsync(50) // until B's play is sent
    await vi.advanceTimersByTimeAsync(400) // it lands, then the old device's restore
    expect(r.state.volume['d2']).toBeLessThan(40) // still fading in
    expect(r.state.volume['d1']).toBe(50) // the booth laptop is back to its own level already
  })

  it('a takeover stopped after the move but before play leaves both devices at their own levels and nothing playing', async () => {
    const r = setup(TWO_DEVICES, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    const n = r.calls.length
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40, deviceName: 'Lobby Speaker' }), 1_000, ['A']))
    await vi.advanceTimersByTimeAsync(500) // devices, volume, transfer done; shuffle in flight
    expect(r.state.device).toBe('d2')
    r.player.handle({ kind: 'stop', instanceId: 'B' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.names().slice(n)).not.toContain('PUT /me/player/play')
    expect(r.state.playing).toBe(false)
    expect(r.state.volume).toEqual({ d1: 50, d2: 30 })
  })
})

describe('a start cancelled while its request is in flight', () => {
  it('does not pause the music a newer start has taken over when that request then fails', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    r.setFail((req) => (req.path === '/me/player/play' && (req.body as { context_uri?: string } | undefined)?.context_uri === OTHER ? new SpotifyError('not-found', 'Spotify could not find it.', 404) : null))
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER }), 0, ['A']))
    await vi.advanceTimersByTimeAsync(500) // B's play is in flight (450-600 ms)
    expect(r.calls.at(-1)?.path).toBe('/me/player/play')
    r.player.handle(start('C', cue({ id: 'q3', playlist: THIRD }), 0, ['B']))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.names()).not.toContain('PUT /me/player/pause')
    expect(r.state).toMatchObject({ playing: true, context: THIRD })
  })

  it('sends no volume step once it was cancelled, even with no wait before it', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('i1', cue(), 1_000))
    await vi.advanceTimersByTimeAsync(350) // devices, shuffle; repeat in flight (300-450 ms) on the active device
    expect(r.calls.at(-1)?.path).toBe('/me/player/repeat')
    r.player.handle({ kind: 'stop', instanceId: 'i1' })
    await vi.advanceTimersByTimeAsync(2_000)
    // The start volume (0, for the fade-in) would come next, with no wait before it: it must not go out.
    expect(r.names()).toEqual(['GET /me/player/devices', 'PUT /me/player/shuffle', 'PUT /me/player/repeat'])
    expect(r.state.volume).toEqual({ d1: 50 })
  })
})

describe('quitting while play is in flight', () => {
  it('pauses once the play has gone out', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('i1', cue(), 1_000))
    await vi.advanceTimersByTimeAsync(650) // devices, shuffle, repeat, volume 0; play in flight (600-750 ms)
    expect(r.calls.at(-1)?.path).toBe('/me/player/play')
    expect(r.player.playing).toBe(true)
    const done = r.player.shutdown()
    await vi.advanceTimersByTimeAsync(2_000)
    await done
    const names = r.names()
    expect(names.indexOf('PUT /me/player/pause')).toBeGreaterThan(names.indexOf('PUT /me/player/play'))
    expect(r.state.playing).toBe(false)
  })
})

describe('a pause that fails', () => {
  it('keeps the music tracked: no volume restore (the faded-out cue stays quiet), and Panic tries the pause again', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    let n = 0
    r.setFail((req) => (req.path === '/me/player/pause' && n++ === 0 ? new SpotifyError('network', 'Cannot reach Spotify (check the network).') : null))
    r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 1_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.state).toMatchObject({ playing: true })
    expect(r.state.volume['d1']).toBe(0) // not turned back up while it still plays
    expect(r.reports).toEqual([{ id: 'A', message: 'Spotify did not pause: Cannot reach Spotify (check the network).', severity: 'error' }])
    expect(r.player.playing).toBe(true)
    r.player.handle({ kind: 'stop-all' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.state.playing).toBe(false)
    expect(r.state.volume['d1']).toBe(70) // paused now: the level is back for the next manual play
    expect(r.player.playing).toBe(false)
  })

  it('a Stop whose pause fails leaves it to Panic, which pauses it', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue()))
    await vi.advanceTimersByTimeAsync(2_000)
    let n = 0
    r.setFail((req) => (req.path === '/me/player/pause' && n++ === 0 ? new SpotifyError('server', 'Spotify had a problem (HTTP 503). Try again.', 503) : null))
    r.player.handle({ kind: 'stop', instanceId: 'A' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(r.state.playing).toBe(true)
    r.player.handle({ kind: 'stop-all' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(r.state.playing).toBe(false)
  })
})

describe('a play whose answer is lost may have started the music', () => {
  const lost502 = (req: ApiRequest) => (req.path === '/me/player/play' ? new SpotifyError('server', 'Spotify had a problem (HTTP 502). Try again.', 502) : null)

  it('tracks it: the cue fails, the music is paused, and no volume is turned up under it', async () => {
    const r = setup(undefined, SLOW)
    r.setFailAfter(lost502) // it did start: only the answer was a 502
    r.player.handle(start('A', cue(), 2_000))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(r.reports).toEqual([{ id: 'A', message: 'Spotify had a problem (HTTP 502). Try again.', severity: 'error' }])
    r.player.handle({ kind: 'stop', instanceId: 'A' }) // the engine ends the failed cue
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.state.playing).toBe(false)
    // Heard only at the start level (0) until the pause: never turned back up while it played.
    expect(r.audible.every((a) => a.volume === 0)).toBe(true)
    expect(r.state.volume['d1']).toBe(50) // paused: the device's own level is back
    r.player.handle({ kind: 'stop-all' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(r.state.playing).toBe(false)
  })

  it('when the pause fails too, it stays tracked and Panic pauses it', async () => {
    const r = setup(undefined, SLOW)
    r.setFailAfter((req) => (req.path === '/me/player/play' ? new SpotifyError('network', 'Spotify did not answer in time (check the network).') : null))
    let pauses = 0
    r.setFail((req) => (req.path === '/me/player/pause' && pauses++ < 2 ? new SpotifyError('server', 'Spotify had a problem (HTTP 503). Try again.', 503) : null))
    r.player.handle(start('A', cue(), 2_000))
    await vi.advanceTimersByTimeAsync(1_000)
    r.player.handle({ kind: 'stop', instanceId: 'A' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(r.state.playing).toBe(true)
    expect(r.state.volume['d1']).toBe(0) // still playing: left at the start level
    expect(r.player.playing).toBe(true)
    r.player.handle({ kind: 'stop-all' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(r.state.playing).toBe(false)
    expect(r.player.playing).toBe(false)
  })

  it('a definite refusal (4xx) means it did not start: no pause, the volume goes back', async () => {
    const r = setup(undefined, SLOW)
    r.setFail((req) => (req.path === '/me/player/play' ? new SpotifyError('not-found', 'Spotify could not find it.', 404) : null))
    r.player.handle(start('A', cue(), 2_000))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.names()).not.toContain('PUT /me/player/pause')
    expect(r.state.volume['d1']).toBe(50)
    expect(r.player.playing).toBe(false)
  })
})

describe('moving playback after a pause', () => {
  it('puts the old device back while it is still active, before the transfer', async () => {
    const r = setup(TWO_DEVICES, { ...SLOW, volumeNeedsActive: true })
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.state.volume['d1']).toBe(70)
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40, deviceName: 'Lobby Speaker' }), 1_000, ['A']))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(r.state).toMatchObject({ playing: true, device: 'd2', context: OTHER })
    expect(r.state.volume).toEqual({ d1: 50, d2: 40 })
  })

  it('a pause before the move that fails ends the start: no transfer, and the music is paused where it is', async () => {
    const r = setup(TWO_DEVICES, { ...SLOW, volumeNeedsActive: true })
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    const n = r.calls.length
    let pauses = 0
    r.setFail((req) => (req.path === '/me/player/pause' && pauses++ === 0 ? new SpotifyError('server', 'Spotify had a problem (HTTP 503). Try again.', 503) : null))
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40, deviceName: 'Lobby Speaker' }), 1_000, ['A']))
    await vi.advanceTimersByTimeAsync(4_000)
    const after = r.calls.slice(n).map((c) => `${c.method} ${c.path}`)
    expect(after).not.toContain('PUT /me/player')
    expect(after).not.toContain('PUT /me/player/play')
    expect(r.reports.map((x) => [x.id, x.severity])).toEqual([['B', 'error']])
    expect(r.state).toMatchObject({ playing: false, device: 'd1' })
    expect(r.audible.filter((a) => a.device === 'd2')).toEqual([])
  })
})

describe('a device’s own level', () => {
  it('is never taken from a 0 that a failed restore left behind', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    let restores = 0
    r.setFail((req) => (req.path === '/me/player/volume' && r.state.playing === false && restores++ === 0 ? new SpotifyError('forbidden', 'Spotify refused the command.', 403) : null))
    r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 1_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.state).toMatchObject({ playing: false })
    expect(r.state.volume['d1']).toBe(0) // the restore after the pause was refused
    // The next cue fails before its music begins: the device goes back to its own level, not to 0.
    r.setFail((req) => (req.path === '/me/player/play' ? new SpotifyError('not-found', 'Spotify could not find it.', 404) : null))
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER }), 1_000))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.state.volume['d1']).toBe(50)
  })
})

describe('a start cancelled by a newer command reports nothing', () => {
  it('a release during a takeover’s start keeps its fade-out, even when a request then fails', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    const n = r.calls.length
    let lists = 0
    r.setFail((req) => (req.path === '/me/player/devices' && lists++ === 0 ? new SpotifyError('server', 'Spotify had a problem (HTTP 503). Try again.', 503) : null))
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER }), 0, ['A']))
    await vi.advanceTimersByTimeAsync(50) // B lists the devices (0-150 ms): the answer will be a 503
    r.player.handle({ kind: 'fade-out', instanceId: 'B', fadeOutMs: 1_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.reports).toEqual([])
    // A's music (adopted by B) fades down before the pause, not cut off.
    const steps = r.calls.slice(n).filter((c) => c.path === '/me/player/volume' && r.calls.indexOf(c) < r.calls.findIndex((x, i) => i >= n && x.path === '/me/player/pause'))
    expect(steps.length).toBeGreaterThan(1)
    expect(r.state.playing).toBe(false)
  })
})

describe('the Inspector test when quitting', () => {
  it('answers a test and a test-stop that were still waiting when the player is disposed', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue(), 2_000))
    const tested = r.player.test(cue({ id: 'q9' }))
    const stopped = r.player.testStop()
    r.player.dispose()
    const late = Symbol('late')
    const settle = <T>(x: Promise<T>) => Promise.race([x, new Promise<typeof late>((res) => setTimeout(() => res(late), 10_000))])
    const both = Promise.all([settle(tested), settle(stopped)])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await both).toEqual([
      { ok: false, error: 'Cue Control is quitting.' },
      { ok: false, error: 'Cue Control is quitting.' },
    ])
  })
})

describe('pauses name no device', () => {
  it('so they pause wherever playback is (it may have moved: a transfer whose answer was lost)', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue()))
    await vi.advanceTimersByTimeAsync(2_000)
    // A device that is not playing refuses a pause aimed at it (403 or 404, depending on Spotify).
    r.setFail((req) => (req.path === '/me/player/pause' && req.query?.['device_id'] !== undefined ? new SpotifyError('forbidden', 'Spotify refused the command: Player command failed: Restriction violated.', 403) : null))
    r.player.handle({ kind: 'stop', instanceId: 'A' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(r.state.playing).toBe(false)
    expect(r.player.playing).toBe(false)
    expect(r.calls.filter((c) => c.path === '/me/player/pause').map((c) => c.query)).toEqual([{}])
  })
})

describe('a volume set whose answer was lost', () => {
  it('a fade-out starts from the lower of the confirmed and the sent level: it never turns up first', async () => {
    const r = setup(undefined, SLOW)
    // Every "set 25" takes effect but its answer is lost: Spotify last confirmed 50 (the device list).
    r.setFailAfter((req) => (req.path === '/me/player/volume' && req.query?.['volume_percent'] === 25 ? new SpotifyError('server', 'Spotify had a problem (HTTP 502). Try again.', 502) : null))
    r.player.handle(start('A', cue({ volumePercent: 25 })))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(r.state.volume['d1']).toBe(25)
    const mark = r.volumes().length
    r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 2_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(1_000) // mid-fade
    const steps = r.volumes().slice(mark).map((v) => v.v)
    expect(steps.length).toBeGreaterThan(0)
    expect(steps[0]).toBeLessThanOrEqual(25)
    for (let i = 1; i < steps.length; i++) expect(steps[i]!).toBeLessThanOrEqual(steps[i - 1]!)
  })
})

describe('a volume restore held off by a long Retry-After', () => {
  const longLimit = () => new SpotifyError('rate-limited', 'Spotify is limiting requests (try again in 8 s).', 429, 8_000)

  it('is sent once the Retry-After is over, so the device is not left at 0', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    let limited = 0
    r.setFail((req) => (req.path === '/me/player/volume' && r.state.playing === false && limited++ === 0 ? longLimit() : null))
    r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 1_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(r.state).toMatchObject({ playing: false })
    expect(r.state.volume['d1']).toBe(0) // the restore met the 429
    await vi.advanceTimersByTimeAsync(8_000)
    expect(r.state.volume['d1']).toBe(70)
  })

  it('a newer cue’s volume on that device supersedes it', async () => {
    const r = setup(undefined, SLOW)
    r.player.handle(start('A', cue({ volumePercent: 70 })))
    await vi.advanceTimersByTimeAsync(2_000)
    let limited = 0
    r.setFail((req) => (req.path === '/me/player/volume' && r.state.playing === false && limited++ === 0 ? longLimit() : null))
    r.player.handle({ kind: 'fade-out', instanceId: 'A', fadeOutMs: 1_000, curve: 'linear' })
    await vi.advanceTimersByTimeAsync(4_500) // under 5 s of the Retry-After left: B waits it out
    r.player.handle(start('B', cue({ id: 'q2', playlist: OTHER, volumePercent: 40 }), 1_000))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(r.state).toMatchObject({ playing: true, context: OTHER })
    expect(r.state.volume['d1']).toBe(40)
    expect(r.volumes().filter((v) => v.v === 70).length).toBe(2) // A's level, the restore the 429 refused; never again
  })
})
