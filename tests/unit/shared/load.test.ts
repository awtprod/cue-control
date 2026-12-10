import { describe, expect, it } from 'vitest'
import { createAudioCue, createLightCue, createPlaylistCue, createShow, createVideoCue } from '../../../src/shared/defaults'
import { applyCurve } from '../../../src/shared/curves'
import { parseShow, parseShowJson, serializeShow, ShowFormatError } from '../../../src/shared/load'
import { findProblems } from '../../../src/shared/problems'
import { ShowSchema, type Show } from '../../../src/shared/schema'

function demo(): Show {
  const show = createShow('Demo')
  const out = show.videoOutputs[0]!.id
  show.lighting.outputs.push({ id: 'dmx', name: 'Art-Net', kind: 'artnet', enabled: true, host: '10.0.0.255', universe: 0, interfaceAddress: null })
  show.lighting.fixtures.push({ id: 'fx', name: 'Front', kind: 'dmx', outputId: 'dmx', address: 1, profileId: 'dimmer' })
  show.scenes[0]!.cues.push(
    createAudioCue({ media: { path: 'a.wav', kind: 'audio', durationMs: 1_000, width: null, height: null } }),
    createVideoCue(out, { media: { path: 'v.mp4', kind: 'video', durationMs: 1_000, width: 640, height: 360 } }),
    createLightCue({ look: { fx: { intensity: 1, color: null, cctK: null } } }),
    createPlaylistCue({ folder: 'music/walk-in', order: 'name', loop: false, crossfadeMs: 0 }),
  )
  return show
}

describe('show model and load-time normalisation (section 3)', () => {
  it('a new show and every cue factory round-trip through the schema unchanged', () => {
    const show = demo()
    expect(parseShow(JSON.parse(serializeShow(show)))).toEqual(show)
    expect(findProblems(show)).toEqual([])
  })

  it('new cues get the documented defaults', () => {
    const a = createAudioCue()
    const v = createVideoCue('o')
    const l = createLightCue()
    expect([a.release, a.timing.fadeInMs, a.timing.fadeOutMs]).toEqual([{ on: 'none' }, 0, 0])
    expect([v.release, v.timing.fadeInMs, v.layer, v.fit]).toEqual([{ on: 'replaced' }, 0, 0, 'contain'])
    expect([l.release, l.timing.fadeInMs, l.timing.fadeOutMs, l.timing.fadeInCurve, l.timing.durationMs]).toEqual([
      { on: 'replaced' },
      2_000,
      2_000,
      's-curve',
      null,
    ])
  })

  it('refuses unknown versions with a clear message instead of half-loading', () => {
    const raw = { ...demo(), version: 2 }
    expect(() => parseShow(raw)).toThrow(ShowFormatError)
    expect(() => parseShow(raw)).toThrow(/Unsupported show file version 2.*newer version/)
    expect(() => parseShow({ name: 'x' })).toThrow(/no "version" field/)
    expect(() => parseShowJson('{oops')).toThrow(/not valid JSON/)
  })

  it('clamps numeric fields into range instead of rejecting them', () => {
    const raw = JSON.parse(serializeShow(demo()))
    const [audio, video, light] = raw.scenes[0].cues
    audio.volumeDb = 40
    audio.pan = -3
    audio.timing.fadeInMs = -5
    video.layer = 2.6
    video.opacity = 1.2
    light.look.fx.intensity = 1.0001
    raw.lighting.fixtures[0].address = 600
    raw.lighting.outputs[0].universe = 40_000
    const show = parseShow(raw)
    const [a, v, l] = show.scenes[0]!.cues
    expect(a?.type === 'audio' && [a.volumeDb, a.pan, a.timing.fadeInMs]).toEqual([12, -1, 0])
    expect(v?.type === 'video' && [v.layer, v.opacity]).toEqual([3, 1])
    expect(l?.type === 'light' && l.look.fx?.intensity).toBe(1)
    expect(show.lighting.fixtures[0]?.kind === 'dmx' && show.lighting.fixtures[0].address).toBe(512)
    expect(show.lighting.outputs[0]?.kind === 'artnet' && show.lighting.outputs[0].universe).toBe(32_767)
  })

  it('fills defaults for fields a hand-written file may omit', () => {
    const show = parseShow({ version: 1, id: 'x' })
    expect(show.settings).toEqual({ goDebounceMs: 250, panicFadeMs: 1_500, audioOutputDeviceId: null, autoAdvanceScenes: true, midiOutputName: null })
    expect(show.scenes).toEqual([])
  })

  it('rejects duplicate ids anywhere in the show and lists them', () => {
    const raw = demo()
    raw.lighting.fixtures[0]!.id = raw.scenes[0]!.id
    expect(() => parseShow(raw)).toThrow(/ids must be unique[\s\S]*used more than once/)
  })

  it('rejects structurally wrong payloads with a path to the problem', () => {
    const raw = JSON.parse(serializeShow(demo()))
    raw.scenes[0].cues[0].start.trigger = 'whenever'
    expect(() => parseShow(raw)).toThrow(/scenes\.0\.cues\.0\.start\.trigger/)
  })

  it('dangling references still load, and findProblems reports them against the cue', () => {
    const raw = demo()
    const [a, v, l] = raw.scenes[0]!.cues
    if (a?.type !== 'audio' || v?.type !== 'video' || l?.type !== 'light') throw new Error('fixture')
    a.release = { on: 'cue-start', cueId: 'gone' }
    v.outputId = 'no-such-output'
    l.look['ghost'] = { intensity: 1, color: null, cctK: null }
    raw.lighting.fixtures.push({ id: 'fx2', name: 'Side', kind: 'dmx', outputId: 'nowhere', address: 511, profileId: 'rgb' })
    const show = parseShow(raw)
    const problems = findProblems(show)
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cueId: a.id, message: 'Released by a cue that does not exist.' }),
        expect.objectContaining({ cueId: v.id, message: 'Its video output does not exist.' }),
        expect.objectContaining({ cueId: l.id, fixtureId: 'ghost' }),
        expect.objectContaining({ cueId: null, fixtureId: 'fx2', message: expect.stringContaining('DMX output that does not exist') }),
        expect.objectContaining({ cueId: null, fixtureId: 'fx2', message: expect.stringContaining('runs past channel 512') }),
      ]),
    )
    expect(problems).toHaveLength(5)
  })

  it('findProblems flags a light cue with an empty look', () => {
    const raw = demo()
    raw.scenes[0]!.cues.push(createLightCue({ id: 'empty-look' }))
    expect(findProblems(raw)).toEqual([
      expect.objectContaining({ cueId: 'empty-look', severity: 'warning', message: expect.stringContaining('look is empty') }),
    ])
  })

  it('the schema output type is the show type (no transforms leak into saved files)', () => {
    const show = demo()
    expect(ShowSchema.parse(show)).toEqual(show)
  })
})

describe('curves', () => {
  it('every curve runs monotonically from 0 to 1 and clamps outside', () => {
    for (const c of ['linear', 's-curve', 'ease-in', 'ease-out'] as const) {
      let prev = -1
      for (let i = 0; i <= 100; i++) {
        const v = applyCurve(c, i / 100)
        expect(v).toBeGreaterThanOrEqual(prev)
        prev = v
      }
      expect([applyCurve(c, 0), applyCurve(c, 1), applyCurve(c, -1), applyCurve(c, 2)]).toEqual([0, 1, 0, 1])
    }
    expect(applyCurve('ease-in', 0.5)).toBeLessThan(0.5)
    expect(applyCurve('ease-out', 0.5)).toBeGreaterThan(0.5)
  })
})
