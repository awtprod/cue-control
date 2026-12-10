import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { naturalLiveMs as engineNaturalLiveMs } from '../../../src/main/engine'
import { copyCues, pasteCues, readClipboard } from '../../../src/renderer/control/model/clipboard'
import { describeEnding, describeNaturalEnd, describeRelease, describeStart, endingShort, isOpenEnded, releaseOptions } from '../../../src/renderer/control/model/describe'
import * as E from '../../../src/renderer/control/model/edits'
import { computeEnvelope, dragHandle, endsWithFile, envelopePoints, layoutEnvelope, naturalLiveMs, nudgeHandle } from '../../../src/renderer/control/model/envelope'
import { formatDb, formatMs, formatRemaining, formatSecondsField, parseTime } from '../../../src/renderer/control/model/format'
import { canRedo, canUndo, commit, createHistory, HISTORY_LIMIT, redo, undo } from '../../../src/renderer/control/model/history'
import { firstFreeAddress, newDmxFixture } from '../../../src/renderer/control/model/setup'
import { groupSteps, standbyStep, stepInfo } from '../../../src/renderer/control/model/steps'
import { createAudioCue, createLightCue, createShow, createVideoCue } from '../../../src/shared/defaults'
import { parseShowJson } from '../../../src/shared/load'
import { isMediaCue, type AudioCue, type Cue, type Show } from '../../../src/shared/schema'

const demo = (): Show => parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))
const ids = (show: Show, sceneIndex = 0) => show.scenes[sceneIndex]?.cues.map((c) => c.id) ?? []

function audio(over: Partial<AudioCue> = {}): AudioCue {
  return createAudioCue({ media: { path: 'a.wav', kind: 'audio', durationMs: 10_000, width: null, height: null }, ...over })
}

describe('format', () => {
  it('formats times for people', () => {
    expect(formatMs(0)).toBe('0 s')
    expect(formatMs(1500)).toBe('1.5 s')
    expect(formatMs(2000)).toBe('2 s')
    expect(formatMs(65_200)).toBe('1:05.2')
    expect(formatRemaining(3_420)).toBe('3.5 s')
    expect(formatDb(-60)).toBe('−∞ dB')
    expect(formatDb(-6)).toBe('−6 dB')
    expect(formatDb(3.5)).toBe('+3.5 dB')
  })

  it.each([
    { ms: 119_960, formatted: '1:59.96', rounded: 119_960 },
    { ms: 119_995, formatted: '2:00', rounded: 120_000 },
    { ms: 3_599_960, formatted: '59:59.96', rounded: 3_599_960 },
    { ms: 3_599_995, formatted: '1:00:00', rounded: 3_600_000 },
  ])('round-trips formatted clock time $formatted', ({ ms, formatted, rounded }) => {
    expect(formatMs(ms)).toBe(formatted)
    expect(parseTime(formatSecondsField(ms))).toBe(rounded)
  })

  it('parses what operators type', () => {
    expect(parseTime('1.5')).toBe(1500)
    expect(parseTime('1,5')).toBe(1500)
    expect(parseTime('2s')).toBe(2000)
    expect(parseTime('250ms')).toBe(250)
    expect(parseTime('1:30')).toBe(90_000)
    expect(parseTime('1:02:03.5')).toBe(3_723_500)
    expect(parseTime('.5')).toBe(500)
    expect(parseTime('')).toBeNull()
    expect(parseTime('abc')).toBeNull()
    expect(parseTime('1:75')).toBeNull()
    expect(parseTime('999999')).toBe(86_400_000)
  })
})

describe('steps', () => {
  it('groups a GO cue with its followers; the first cue of a scene always starts a step', () => {
    const a = createAudioCue({ start: { trigger: 'with-previous' } })
    const b = createLightCue({ start: { trigger: 'with-previous' } })
    const c = createAudioCue({ start: { trigger: 'go' } })
    const d = createAudioCue({ start: { trigger: 'after-previous' } })
    const e = createAudioCue({ start: { trigger: 'after-previous' } })
    const f = createAudioCue({ start: { trigger: 'go' } })
    const cues = [a, b, c, d, e, f]
    expect(groupSteps(cues).map((s) => [s.start, s.end])).toEqual([
      [0, 2],
      [2, 5],
      [5, 6],
    ])
    expect(stepInfo(cues).map((i) => `${i.lead ? 'L' : 'f'}:${i.position}`)).toEqual(['L:first', 'f:last', 'L:first', 'f:middle', 'f:last', 'L:only'])
  })

  it('spells out the whole standby step', () => {
    const show = demo()
    const step = standbyStep(show, 'cue-house-music')
    expect(step?.scene.id).toBe('scene-preshow')
    expect(step?.cues.map((c) => c.name)).toEqual(['House music', 'Pre-show wash', 'Logo'])
    expect(standbyStep(show, 'cue-door-chime')?.cues.map((c) => c.name)).toEqual(['Door chime'])
    expect(standbyStep(show, 'nope')).toBeNull()
  })
})

describe('envelope', () => {
  it('matches the engine’s natural live time for every kind of cue', () => {
    const show = demo()
    const variants: Cue[] = []
    for (const s of show.scenes)
      for (const c of s.cues) {
        variants.push(c)
        variants.push({ ...c, timing: { ...c.timing, durationMs: 4_000 } })
        if (isMediaCue(c)) {
          variants.push({ ...c, loop: true })
          variants.push({ ...c, inMs: 500, outMs: 2_000 })
          variants.push({ ...c, outMs: 99_999 })
          variants.push({ ...c, media: null })
          if (c.media) variants.push({ ...c, media: { ...c.media, durationMs: null } })
        }
        if (c.type === 'video') variants.push({ ...c, holdLastFrame: true })
      }
    for (const v of variants) expect(naturalLiveMs(v), `${v.name}`).toBe(engineNaturalLiveMs(v))
  })

  it('scales fades that do not fit, like the engine', () => {
    const env = computeEnvelope(audio({ timing: { preWaitMs: 0, fadeInMs: 6_000, fadeInCurve: 'linear', fadeOutMs: 6_000, fadeOutCurve: 'linear', durationMs: null } }))
    expect(env.liveMs).toBe(10_000)
    expect(env.fadeInMs).toBe(5_000)
    expect(env.fadeOutMs).toBe(5_000)
    expect(env.holdMs).toBe(0)
    expect(env.scaled).toBe(true)
  })

  it('lays out a timed cue to scale and an open-ended one with an unscaled hold', () => {
    const timed = computeEnvelope(audio({ timing: { preWaitMs: 1_000, fadeInMs: 2_000, fadeInCurve: 'linear', fadeOutMs: 3_000, fadeOutCurve: 's-curve', durationMs: null } }))
    const l = layoutEnvelope(timed, 220)
    expect(l.pxPerMs).toBeCloseTo(220 / 11_000)
    expect(l.xStart).toBeCloseTo(20)
    expect(l.xFull).toBeCloseTo(60)
    expect(l.xEnd).toBeCloseTo(220)
    expect(l.xOutStart).toBeCloseTo(160)
    const pts = envelopePoints(timed, l, 0, 100, 4)
    expect(pts[0]).toEqual([0, 100])
    expect(pts[pts.length - 1]?.[1]).toBeCloseTo(100)
    expect(Math.min(...pts.map((p) => p[1]))).toBeCloseTo(0)

    const open = computeEnvelope(createLightCue())
    expect(open.liveMs).toBeNull()
    const lo = layoutEnvelope(open, 300, { openShare: 1 / 3 })
    expect(lo.openPx).toBeCloseTo(100)
    expect(lo.xOutStart - lo.xFull).toBeCloseTo(100)
  })

  it('maps dragged handles to times, snapped and kept inside the cue', () => {
    const cue = audio({ timing: { preWaitMs: 0, fadeInMs: 1_000, fadeInCurve: 'linear', fadeOutMs: 1_000, fadeOutCurve: 'linear', durationMs: null } })
    const l = layoutEnvelope(computeEnvelope(cue), 1000) // 0.1 px per ms
    expect(dragHandle(cue, 'prewait', 50, l)).toEqual({ preWaitMs: 500 })
    expect(dragHandle(cue, 'fadein', 312, l)).toEqual({ fadeInMs: 3_100 })
    expect(dragHandle(cue, 'fadein', 990, l)).toEqual({ fadeInMs: 9_000 }) // limited by the fade-out
    expect(dragHandle(cue, 'fadeout', 700, l)).toEqual({ fadeOutMs: 3_000 })
    expect(dragHandle(cue, 'end', 500, l)).toEqual({ durationMs: 5_000 })
    expect(dragHandle(cue, 'end', 5, l)).toEqual({ durationMs: 2_000 }) // never shorter than the fades
    expect(dragHandle(cue, 'prewait', -40, l)).toEqual({ preWaitMs: 0 })

    const light = createLightCue()
    const lo = layoutEnvelope(computeEnvelope(light), 300)
    // Open-ended: the fade-out handle sits at its far end and grows to the right.
    const fo = dragHandle(light, 'fadeout', lo.xOutStart + 3_000 * lo.pxPerMs, lo)
    expect(fo).toEqual({ fadeOutMs: 3_000 })
  })

  it('nudges handles from the keyboard with the same limits', () => {
    const cue = audio()
    expect(nudgeHandle(cue, 'fadein', 100)).toEqual({ fadeInMs: 100 })
    expect(nudgeHandle(cue, 'prewait', -100)).toEqual({ preWaitMs: 0 })
    expect(nudgeHandle(cue, 'end', -1_000)).toEqual({ durationMs: 9_000 })
  })

  it('edits the shown fades when the saved fades did not fit the cue', () => {
    const cue = audio()
    cue.timing = { ...cue.timing, durationMs: 1_000, fadeInMs: 1_000, fadeOutMs: 1_000 }
    const layout = layoutEnvelope(computeEnvelope(cue), 1_000)

    expect(nudgeHandle(cue, 'fadein', -100)).toEqual({ fadeInMs: 400, fadeOutMs: 500 })
    expect(nudgeHandle(cue, 'fadeout', -100)).toEqual({ fadeInMs: 500, fadeOutMs: 400 })
    expect(dragHandle(cue, 'fadein', layout.xFull - 100 * layout.pxPerMs, layout)).toEqual({ fadeInMs: 400, fadeOutMs: 500 })
    expect(dragHandle(cue, 'fadeout', layout.xOutStart + 100 * layout.pxPerMs, layout)).toEqual({ fadeInMs: 500, fadeOutMs: 400 })
    expect(nudgeHandle(cue, 'fadein', 100)).toEqual({})
  })
})

describe('plain-language start and end', () => {
  const show = demo()
  const find = (id: string) => E.findCue(show, id) as Cue

  it('describes how a cue starts', () => {
    expect(describeStart(find('cue-opening-clip'), null, true)).toBe('Starts when GO is pressed')
    expect(describeStart(find('cue-opening-look'), find('cue-opening-clip'), false)).toBe('Starts 1 s after “10 Opening clip” starts')
    expect(describeStart(find('cue-logo'), find('cue-preshow-wash'), false)).toBe('Starts 0.2 s after “1.1 Pre-show wash” finishes')
    expect(describeStart(find('cue-preshow-wash'), find('cue-house-music'), false)).toBe('Starts together with “1 House music”')
    expect(describeStart({ ...find('cue-preshow-wash') }, null, true)).toContain('first cue of a scene always waits for GO')
  })

  it('never shows model words for endings', () => {
    for (const type of ['audio', 'video', 'light'] as const) {
      for (const o of releaseOptions(type)) {
        expect(o.label).not.toMatch(/replaced|scene-change|cue-start|next-go/)
      }
    }
    expect(describeRelease({ on: 'replaced' }, 'audio', show)).toBe('until another audio cue or playlist set to “until the next of its kind” starts')
    expect(describeRelease({ on: 'replaced' }, 'video', show)).toBe('until the next background picture on this output starts')
    expect(describeRelease({ on: 'replaced' }, 'video', show, 2)).toBe('until the next picture on overlay 2 of this output starts')
    expect(describeRelease({ on: 'replaced' }, 'light', show)).toBe('until later looks take over its lights')
    expect(describeRelease({ on: 'next-go' }, 'audio', show)).toBe('until the next GO')
    expect(describeRelease({ on: 'scene-change' }, 'audio', show)).toBe('until the scene changes')
    expect(describeRelease({ on: 'cue-start', cueId: 'cue-blackout' }, 'light', show)).toBe('until “13 Blackout” starts')
    expect(describeRelease({ on: 'cue-start', cueId: 'gone' }, 'light', show)).toBe('until a cue that no longer exists starts')
    expect(describeRelease({ on: 'none' }, 'light', show)).toBeNull()
  })

  it('states the whole ending as sentences that match the engine (item 9)', () => {
    expect(describeEnding(find('cue-house-music'), show)).toBe('Plays to the end (3.01 s), or ends earlier at the next GO. Fades out over 1 s.')
    expect(describeEnding(find('cue-door-chime'), show)).toBe('Plays to the end (1.5 s). Cuts out with no fade.')
    expect(describeEnding(find('cue-warm-special'), show)).toBe('Holds its look until “13 Blackout” starts. Fades out over 1.5 s.')
    // A light cue being taken over hands lights over one by one; its own fade-out is not used for that.
    expect(describeEnding(find('cue-bows'), show)).toBe(
      'Holds its look until later looks take over its lights: each light passes to the next look that sets it, and the lights that look leaves alone stay. Its own 2 s fade-out is used only when it ends another way.',
    )
    expect(describeEnding(find('cue-walkout-music'), show)).toBe('Loops until the next GO. Fades out over 3 s.')
    // An overlay is a true crossfade: it fades out with its own fade.
    expect(describeEnding(find('cue-logo'), show)).toBe('Lives for 1.5 s, or ends earlier when the next picture on overlay 1 of this output starts. Fades out over 0.3 s.')
    // A background picture being taken over is held under the new one and does not fade itself.
    expect(describeEnding(find('cue-opening-clip'), show)).toBe(
      'Plays to the end (3 s), or ends earlier when the next background picture on this output starts: it stays underneath until the new picture is fully in, then goes without fading itself. Its own 0.5 s fade-out is used when it ends any other way.',
    )
    expect(describeEnding(createLightCue({ release: { on: 'none' } }), show)).toBe('Holds its look until you fade it out. Fades out over 2 s.')
    expect(describeNaturalEnd(createVideoCue('x'))).toBe('has no file yet')
    expect(isOpenEnded(createLightCue())).toBe(true)
    expect(isOpenEnded(find('cue-door-chime'))).toBe(false)
    expect(endingShort(find('cue-house-music'))).toBe('until next GO')
  })

  it('media whose length was never read ends with the file, with a cut, and is not drawn open-ended (item 9)', () => {
    const unknown = audio({ media: { path: 'a.wav', kind: 'audio', durationMs: null, width: null, height: null }, timing: { preWaitMs: 0, fadeInMs: 500, fadeInCurve: 'linear', fadeOutMs: 2_000, fadeOutCurve: 'linear', durationMs: null } })
    expect(endsWithFile(unknown)).toBe(true)
    expect(isOpenEnded(unknown)).toBe(false)
    expect(describeEnding(unknown, show)).toBe('Plays to the end of the file (its length is not known yet, so it ends there with a cut).')
    expect(describeEnding({ ...unknown, release: { on: 'next-go' } }, show)).toBe(
      'Plays to the end of the file (its length is not known yet, so it ends there with a cut), or ends earlier at the next GO. Ending early, it fades out over 2 s.',
    )
    expect(describeEnding(unknown, show)).not.toMatch(/fade it out/)
    const env = computeEnvelope(unknown)
    expect(env.ending).toBe('file-end')
    const l = layoutEnvelope(env, 300)
    expect(l.xEnd).toBe(l.xOutStart) // a cut, no fade-out ramp
    expect(computeEnvelope(createLightCue()).ending).toBe('open')
    expect(computeEnvelope(find('cue-door-chime')).ending).toBe('timed')
    // A trim-out makes the length known again.
    expect(endsWithFile({ ...unknown, outMs: 1_000 })).toBe(false)
  })
})

describe('edits', () => {
  it('adds cues from the shared factories with a sensible number', () => {
    const show = demo()
    const r = E.addCue(show, 'light', { sceneId: 'scene-act1', index: 3 })
    expect(r.cue.type).toBe('light')
    expect(r.cue.timing.fadeInMs).toBe(2_000)
    expect(r.cue.release).toEqual({ on: 'replaced' })
    expect(r.cue.number).toBe('11.5')
    expect(ids(r.show, 1).indexOf(r.cue.id)).toBe(3)
    expect(show.scenes[1]?.cues).toHaveLength(5) // input untouched
    const v = E.addCue(show, 'video', { sceneId: 'scene-curtain' })
    expect(v.cue.type === 'video' && v.cue.outputId).toBe('out-main')
    expect(v.cue.number).toBe('22')
  })

  it('moves cues within and between scenes', () => {
    const show = demo()
    const within = E.moveCues(show, ['cue-blackout'], 'scene-act1', 0)
    expect(ids(within, 1)[0]).toBe('cue-blackout')
    const down = E.moveCues(show, ['cue-opening-clip', 'cue-opening-look'], 'scene-act1', 5)
    expect(ids(down, 1)).toEqual(['cue-door-chime', 'cue-warm-special', 'cue-blackout', 'cue-opening-clip', 'cue-opening-look'])
    const across = E.moveCues(show, ['cue-bows'], 'scene-preshow', 1)
    expect(ids(across, 0)).toEqual(['cue-house-music', 'cue-bows', 'cue-preshow-wash', 'cue-logo'])
    expect(ids(across, 2)).not.toContain('cue-bows')
    expect(E.moveCues(show, ['cue-door-chime'], 'scene-act1', 2)).toBe(show) // onto itself
    expect(E.moveCues(show, ['cue-door-chime'], 'scene-act1', 3)).toBe(show)
  })

  it('duplicates with fresh ids and keeps references inside the copied set', () => {
    const show = demo()
    const r = E.duplicateCues(show, ['cue-warm-special', 'cue-blackout'])
    expect(r.ids).toHaveLength(2)
    const act = ids(r.show, 1)
    expect(act.slice(5)).toEqual(r.ids)
    const copy = E.findCue(r.show, r.ids[0] as string)
    expect(copy?.release).toEqual({ on: 'cue-start', cueId: r.ids[1] })
  })

  it('edits shared timing on many cues at once and leaves untouched cues identical', () => {
    const show = demo()
    const next = E.patchTiming(show, ['cue-house-music', 'cue-bows'], { fadeOutMs: 4_000, fadeOutCurve: 'ease-in' })
    expect(E.findCue(next, 'cue-house-music')?.timing.fadeOutMs).toBe(4_000)
    expect(E.findCue(next, 'cue-bows')?.timing.fadeOutCurve).toBe('ease-in')
    expect(next.scenes[1]).toBe(show.scenes[1])
    expect(E.patchTiming(show, ['cue-house-music'], { fadeOutMs: 1_000 })).toBe(show)
    const off = E.toggleEnabled(show, ['cue-house-music', 'cue-logo'])
    expect(E.findCue(off, 'cue-logo')?.enabled).toBe(false)
    const on = E.toggleEnabled(E.setEnabled(show, ['cue-logo'], false), ['cue-house-music', 'cue-logo'])
    expect(E.findCue(on, 'cue-logo')?.enabled).toBe(false) // any enabled -> all off
  })

  it('manages scenes', () => {
    const show = demo()
    const r = E.addScene(show, 0)
    expect(r.show.scenes[1]?.id).toBe(r.scene.id)
    expect(r.scene.name).toBe('Scene 4')
    const moved = E.moveScene(r.show, r.scene.id, 3)
    expect(moved.scenes[3]?.id).toBe(r.scene.id)
    expect(E.deleteScene(moved, r.scene.id).scenes.map((s) => s.id)).toEqual(show.scenes.map((s) => s.id))
    expect(E.updateScene(show, 'scene-act1', { name: 'Act 1', color: '#000000' }).scenes[1]?.name).toBe('Act 1')
  })

  it('suggests cue numbers', () => {
    const show = createShow()
    const scene = show.scenes[0]
    expect(scene).toBeDefined()
    if (!scene) return
    expect(E.suggestNumber(scene, 0)).toBe('1')
    const s1 = { ...scene, cues: [createAudioCue({ number: '1' }), createAudioCue({ number: '2' })] }
    expect(E.suggestNumber(s1, 2)).toBe('3')
    expect(E.suggestNumber(s1, 1)).toBe('1.5')
    // A new scene carries on from the scenes before it.
    const d = demo()
    const added = E.addScene(d, 2)
    expect(E.suggestNumber(added.scene, 0, added.show)).toBe('22')
  })
})

describe('history', () => {
  it('undoes, redoes and merges quick repeats of the same edit', () => {
    let h = createHistory(0)
    h = commit(h, 1, { now: 0 })
    h = commit(h, 2, { key: 'fader', now: 100 })
    h = commit(h, 3, { key: 'fader', now: 200 })
    h = commit(h, 4, { key: 'fader', now: 2_000 }) // outside the merge window
    expect(h.past).toEqual([0, 1, 3])
    h = undo(h)
    expect(h.present).toBe(3)
    h = undo(h)
    expect(h.present).toBe(1)
    expect(canRedo(h)).toBe(true)
    h = redo(h)
    expect(h.present).toBe(3)
    h = commit(h, 9, { now: 3_000 })
    expect(canRedo(h)).toBe(false)
    expect(undo(createHistory(5))).toEqual(createHistory(5))
  })

  it('is bounded', () => {
    let h = createHistory(0)
    for (let i = 1; i <= HISTORY_LIMIT + 50; i++) h = commit(h, i, { now: i * 10_000 })
    expect(h.past).toHaveLength(HISTORY_LIMIT)
    expect(canUndo(h)).toBe(true)
    expect(h.past[0]).toBe(50)
  })
})

describe('clipboard', () => {
  it('copies cues as JSON and pastes fresh copies anywhere, repairing outputs', () => {
    const show = demo()
    const text = copyCues(show, ['cue-blackout', 'cue-warm-special'])
    expect(text).not.toBeNull()
    const other = createShow()
    const r = pasteCues(other, text as string, other.scenes[0]?.id ?? '', 0)
    expect(r?.ids).toHaveLength(2)
    const pasted = r?.show.scenes[0]?.cues ?? []
    expect(pasted.map((c) => c.name)).toEqual(['Warm special', 'Blackout']) // show order
    expect(pasted[0]?.release).toEqual({ on: 'cue-start', cueId: pasted[1]?.id })
    expect(pasted.every((c) => c.id !== 'cue-blackout' && c.id !== 'cue-warm-special')).toBe(true)

    const vid = copyCues(show, ['cue-opening-clip']) as string
    const into = pasteCues(other, vid, other.scenes[0]?.id ?? '', 0)
    const v = into?.show.scenes[0]?.cues[0]
    expect(v?.type === 'video' && v.outputId).toBe(other.videoOutputs[0]?.id)
  })

  it('refuses anything that is not a cue payload', () => {
    expect(readClipboard('hello')).toBeNull()
    expect(readClipboard('{"format":"cue-control/cues@1","cues":[{"id":"x"}]}')).toBeNull()
    expect(copyCues(demo(), [])).toBeNull()
  })
})

describe('setup helpers', () => {
  it('finds the next free address', () => {
    const show = demo()
    expect(firstFreeAddress(show, 'dmx-artnet', 1)).toBe(3)
    expect(firstFreeAddress(show, 'dmx-artnet', 6)).toBe(3)
    expect(firstFreeAddress(show, 'dmx-artnet', 8)).toBe(24)
    const f = newDmxFixture(show, 'rgbw')
    expect(f.kind === 'dmx' && f.address).toBe(3)
  })
})
