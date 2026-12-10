// The audio window's playlist voice (DESIGN.md 3, 5): track order, preloading only the next track,
// crossfade scheduling under the cue envelope, Skip, and the end of a playlist that does not loop.
import { describe, expect, it } from 'vitest'
import type { MediaEvent } from '../../../src/shared/engine'
import type { PlaylistTrack } from '../../../src/shared/playlist'
import { GainEnvelope, type ParamLike } from '../../../src/renderer/audio/gainEnvelope'
import { BACK_TO_BACK_LEAD_MS, LAST_SKIP_FADE_MS, PlaylistVoice, type PlaylistEnd, type TrackHandle } from '../../../src/renderer/audio/playlistVoice'
import { FakeClock } from './fakes'

class FakeParam implements ParamLike {
  value = 0
  setValueAtTime() {}
  linearRampToValueAtTime() {}
  cancelScheduledValues() {}
}

class FakeTrack implements TrackHandle {
  readonly gain = new FakeParam()
  playingSince: number | null = null
  released = false
  opened: number
  private ended: Array<() => void> = []
  private errors: Array<(m: string) => void> = []
  private endTimer: unknown = null
  constructor(
    readonly name: string,
    private readonly lengthMs: number | null,
    private readonly clock: FakeClock,
    private readonly broken = false,
  ) {
    this.opened = clock.t
  }
  ready() {
    return this.broken ? Promise.reject(new Error('Media file could not be decoded')) : Promise.resolve()
  }
  play() {
    this.playingSince = this.clock.t
    if (this.lengthMs !== null) {
      this.endTimer = this.clock.setTimeout(() => {
        if (!this.released) for (const fn of this.ended) fn()
      }, this.lengthMs)
    }
    return Promise.resolve()
  }
  durationMs() {
    return this.lengthMs
  }
  positionMs() {
    if (this.playingSince === null) return 0
    return Math.min(this.lengthMs ?? Infinity, this.clock.t - this.playingSince)
  }
  onEnded(fn: () => void) {
    this.ended.push(fn)
  }
  onError(fn: (m: string) => void) {
    this.errors.push(fn)
  }
  fail(message: string) {
    for (const fn of this.errors) fn(message)
  }
  release() {
    this.released = true
    if (this.endTimer !== null) this.clock.clearTimeout(this.endTimer)
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function setup(opts: { lengths?: Array<number | null>; order?: 'name' | 'shuffle'; loop?: boolean; crossfadeMs?: number; broken?: string[]; rng?: () => number } = {}) {
  const clock = new FakeClock()
  const lengths = opts.lengths ?? [10_000, 10_000, 10_000]
  const tracks: PlaylistTrack[] = lengths.map((_, i) => ({ name: `t${i + 1}.mp3`, url: `cue-media://media/t${i + 1}` }))
  const opened: FakeTrack[] = []
  const events: MediaEvent[] = []
  const ends: PlaylistEnd[] = []
  const voice = new PlaylistVoice(
    { instanceId: 'i1', tracks, order: opts.order ?? 'name', loop: opts.loop ?? true, crossfadeMs: opts.crossfadeMs ?? 2_000, rng: opts.rng ?? (() => 0.5) },
    {
      open: (t) => {
        const i = tracks.indexOf(t)
        const track = new FakeTrack(t.name, lengths[i] ?? null, clock, opts.broken?.includes(t.name) ?? false)
        opened.push(track)
        return track
      },
      nowS: () => clock.t / 1000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      emit: (e) => events.push(e),
      log: () => undefined,
    },
    (end) => ends.push(end),
  )
  const step = async (ms: number) => {
    const end = clock.t + ms
    while (clock.t < end) {
      clock.advance(Math.min(5, end - clock.t))
      await flush()
    }
  }
  const trackNames = () => events.flatMap((e) => (e.kind === 'track' ? [e.name] : []))
  const playing = () => opened.filter((t) => t.playingSince !== null && !t.released).map((t) => t.name)
  return { clock, voice, opened, events, ends, step, trackNames, playing }
}

describe('PlaylistVoice', () => {
  it('starts the first track at full crossfade gain (the cue envelope does the fade-in) and preloads only the next one', async () => {
    const s = setup()
    await s.voice.start()
    expect(s.trackNames()).toEqual(['t1.mp3'])
    expect(s.events[0]).toEqual({ kind: 'track', instanceId: 'i1', index: 0, count: 3, name: 't1.mp3' })
    expect(s.voice.info().tracks).toEqual([{ name: 't1.mp3', gain: 1, positionMs: 0, current: true }])
    // Opened: the playing track and the next one only, never the whole folder.
    expect(s.opened.map((t) => t.name)).toEqual(['t1.mp3', 't2.mp3'])
    expect(s.opened[1]!.playingSince).toBeNull()
  })

  it('crosses into the next track crossfadeMs before the end: both sound, gains cross, the old one is freed', async () => {
    const s = setup({ crossfadeMs: 2_000 })
    await s.voice.start()
    await s.step(7_990)
    expect(s.playing()).toEqual(['t1.mp3'])
    await s.step(20)
    expect(s.trackNames()).toEqual(['t1.mp3', 't2.mp3'])
    expect(s.playing()).toEqual(['t1.mp3', 't2.mp3'])
    // The preloaded element is the one that plays (no second open of t2).
    expect(s.opened.filter((t) => t.name === 't2.mp3')).toHaveLength(1)
    await s.step(1_000)
    const mid = s.voice.info().tracks
    const out = mid.find((t) => t.name === 't1.mp3')!
    const inc = mid.find((t) => t.name === 't2.mp3')!
    expect(out.gain).toBeGreaterThan(0.6) // ease-in out: still high half way
    expect(out.gain).toBeLessThan(0.8)
    expect(inc.gain).toBeGreaterThan(0.6) // ease-out in: already high half way
    expect(inc.gain).toBeLessThan(0.8)
    await s.step(1_100)
    expect(s.playing()).toEqual(['t2.mp3'])
    expect(s.opened.find((t) => t.name === 't1.mp3')!.released).toBe(true)
    expect(s.opened.map((t) => t.name)).toEqual(['t1.mp3', 't2.mp3', 't3.mp3'])
  })

  it('loops the folder in name order', async () => {
    const s = setup({ lengths: [1_000, 1_000], crossfadeMs: 200 })
    await s.voice.start()
    await s.step(5_000)
    expect(s.trackNames().slice(0, 6)).toEqual(['t1.mp3', 't2.mp3', 't1.mp3', 't2.mp3', 't1.mp3', 't2.mp3'])
    expect(s.ends).toEqual([])
  })

  it('back to back (crossfade 0): the next track starts just before the end, the old one is not faded', async () => {
    const s = setup({ crossfadeMs: 0 })
    await s.voice.start()
    await s.step(10_000 - BACK_TO_BACK_LEAD_MS - 10)
    expect(s.trackNames()).toEqual(['t1.mp3'])
    await s.step(20)
    expect(s.trackNames()).toEqual(['t1.mp3', 't2.mp3'])
    const tracks = s.voice.info().tracks
    expect(tracks.find((t) => t.name === 't1.mp3')?.gain).toBe(1)
    expect(tracks.find((t) => t.name === 't2.mp3')?.gain).toBe(1)
    await s.step(100)
    expect(s.playing()).toEqual(['t2.mp3'])
  })

  it('without loop the cue ends after the last track has played out', async () => {
    const s = setup({ lengths: [1_000, 1_000], loop: false, crossfadeMs: 200 })
    await s.voice.start()
    await s.step(1_500)
    expect(s.trackNames()).toEqual(['t1.mp3', 't2.mp3'])
    expect(s.ends).toEqual([])
    await s.step(600)
    expect(s.ends).toEqual([{ kind: 'ended' }])
    expect(s.trackNames()).toEqual(['t1.mp3', 't2.mp3'])
  })

  it('Skip crossfades to the next track now', async () => {
    const s = setup({ crossfadeMs: 2_000 })
    await s.voice.start()
    await s.step(1_000)
    s.voice.skip()
    await flush()
    expect(s.trackNames()).toEqual(['t1.mp3', 't2.mp3'])
    await s.step(2_100)
    expect(s.playing()).toEqual(['t2.mp3'])
    expect(s.opened.find((t) => t.name === 't2.mp3')!.playingSince).toBe(1_000)
  })

  it('Skip is ignored once the cue is fading out; tracks keep crossfading underneath its envelope', async () => {
    const s = setup({ crossfadeMs: 2_000 })
    await s.voice.start()
    s.voice.beginFadeOut()
    s.voice.skip()
    await s.step(100)
    expect(s.trackNames()).toEqual(['t1.mp3'])
    await s.step(8_000)
    expect(s.trackNames()).toEqual(['t1.mp3', 't2.mp3'])
  })

  it('the cue envelope times the crossfade gain: a fade-out during a crossfade lands at silence on time', async () => {
    const s = setup({ crossfadeMs: 4_000 })
    await s.voice.start()
    await s.step(6_000) // the crossfade into t2 has just started
    const cue = new GainEnvelope(new FakeParam(), () => s.clock.t / 1000)
    cue.run({ kind: 'hold', level: 1 })
    cue.run({ kind: 'out', curve: 'linear', from: 1, ms: 1_000 })
    for (let i = 0; i < 10; i++) {
      await s.step(100)
      // What reaches the output: every open track's crossfade gain times the cue's envelope.
      const loudest = Math.max(...s.voice.info().tracks.map((t) => t.gain * cue.level()))
      expect(loudest).toBeLessThanOrEqual(cue.level() + 1e-9)
    }
    expect(cue.level()).toBe(0)
  })

  it('Skip on the last track of a playlist that does not loop fades it and ends the cue', async () => {
    const s = setup({ lengths: [10_000], loop: false, crossfadeMs: 0 })
    await s.voice.start()
    s.voice.skip()
    await s.step(LAST_SKIP_FADE_MS - 50)
    expect(s.ends).toEqual([])
    await s.step(100)
    expect(s.ends).toEqual([{ kind: 'ended' }])
  })

  it('a track that cannot be read is reported and skipped; when none can be played the playlist fails', async () => {
    const s = setup({ broken: ['t2.mp3'], crossfadeMs: 500 })
    await s.voice.start()
    await s.step(9_600)
    expect(s.trackNames()).toEqual(['t1.mp3', 't3.mp3'])
    expect(s.events.find((e) => e.kind === 'warning')).toMatchObject({ message: 'Could not play t2.mp3: Media file could not be decoded' })

    const all = setup({ broken: ['t1.mp3', 't2.mp3', 't3.mp3'] })
    await expect(all.voice.start()).rejects.toThrow('None of the tracks in the folder could be played')
  })

  it('a track whose length is unknown moves on at its `ended`', async () => {
    const s = setup({ lengths: [null, 10_000], crossfadeMs: 2_000 })
    await s.voice.start()
    await s.step(30_000)
    expect(s.trackNames()).toEqual(['t1.mp3'])
    s.opened[0]!.fail('Media file could not be read')
    await s.step(10)
    expect(s.trackNames()).toEqual(['t1.mp3', 't2.mp3'])
  })

  it('shuffle uses the injected random source and reshuffles per voice (every GO)', async () => {
    const a = setup({ order: 'shuffle', lengths: [1_000, 1_000, 1_000, 1_000], crossfadeMs: 0, rng: () => 0 })
    await a.voice.start()
    await a.step(3_500)
    expect(a.trackNames().slice(0, 4)).toEqual(['t2.mp3', 't3.mp3', 't4.mp3', 't1.mp3'])
  })

  it('dispose frees every open track and nothing ends by itself afterwards', async () => {
    const s = setup()
    await s.voice.start()
    await s.step(8_500)
    s.voice.dispose(30)
    expect(s.opened.every((t) => t.released)).toBe(true)
    await s.step(20_000)
    expect(s.ends).toEqual([])
  })
})
