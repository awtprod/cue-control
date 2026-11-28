import { describe, expect, it } from 'vitest'
import { audio, light, look, makeShow, rig, video } from './harness'

describe('instance lifecycle and natural end (4.2, 4.3)', () => {
  it('level follows the fade-in curve, holds at 1, and the state moves prewait -> fading-in -> running', () => {
    const show = makeShow([
      { id: 's1', cues: [light('q', { look: look({ f1: 1 }), timing: { preWaitMs: 100, fadeInMs: 1_000, fadeInCurve: 's-curve' } })] },
    ])
    const r = rig(show)
    r.engine.go()
    expect(r.instance('q')?.state).toBe('prewait')
    r.advance(100)
    expect(r.instance('q')?.state).toBe('fading-in')
    expect(r.instance('q')?.level).toBe(0)
    r.advance(250)
    expect(r.instance('q')?.level).toBeCloseTo((1 - Math.cos(Math.PI * 0.25)) / 2, 6)
    r.advance(250)
    expect(r.instance('q')?.level).toBeCloseTo(0.5, 6)
    r.advance(500)
    expect(r.instance('q')?.state).toBe('running')
    expect(r.instance('q')?.level).toBe(1)
    r.advance(60_000)
    expect(r.instance('q')?.state).toBe('running') // light with duration null lives until released
  })

  it('a fade-out that starts during a fade-in starts from the level reached, not from 1', () => {
    const show = makeShow([
      { id: 's1', cues: [light('q', { look: look({ f1: 1 }), timing: { fadeInMs: 1_000, fadeInCurve: 'linear', fadeOutMs: 1_000, fadeOutCurve: 'linear' } })] },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(250)
    const id = r.instance('q')?.instanceId as string
    r.engine.release(id)
    expect(r.instance('q')?.state).toBe('fading-out')
    expect(r.frame('f1').intensity).toBeCloseTo(0.25, 6)
    r.advance(500)
    expect(r.frame('f1').intensity).toBeCloseTo(0.125, 6)
    r.advance(500)
    expect(r.live()).toEqual([])
  })

  it('the natural fade-out is timed to finish at the media end', () => {
    const show = makeShow([
      { id: 's1', cues: [audio('a', { timing: { fadeOutMs: 2_000 } })] }, // 10 s file
    ])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('a')?.instanceId as string
    r.advance(7_999)
    expect(r.instance('a')?.state).toBe('running')
    expect(r.instance('a')?.remainingMs).toBe(2_001)
    r.advance(1)
    expect(r.instance('a')?.state).toBe('fading-out')
    expect(r.commands.find((c) => c.kind === 'fade-out')).toEqual({ kind: 'fade-out', instanceId: id, fadeOutMs: 2_000, curve: 'linear' })
    r.advance(1_000)
    expect(r.instance('a')?.level).toBeCloseTo(0.5, 6)
    r.advance(1_000)
    expect(r.live()).toEqual([])
    expect(r.commandsFor(id)).toEqual(['play', 'fade-out'])
  })

  it('the natural length is the trimmed media length; durationMs wins over it', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          audio('trimmed', { inMs: 2_000, outMs: 5_000 }),
          audio('timed', { timing: { durationMs: 1_500 } }),
          audio('looped', { loop: true }),
        ],
      },
    ])
    const r = rig(show, 0)
    r.engine.fire('trimmed')
    r.engine.fire('timed')
    r.engine.fire('looped')
    r.advance(1_500)
    expect(r.live()).toEqual(['trimmed', 'looped'])
    const timedId = r.commands.find((c) => c.kind === 'play' && c.cue.id === 'timed')
    expect(timedId && 'instanceId' in timedId && r.commandsFor(timedId.instanceId)).toEqual(['play', 'stop'])
    r.advance(1_500)
    expect(r.live()).toEqual(['looped'])
    expect(r.instance('looped')?.remainingMs).toBeNull()
  })

  it('fade-in plus fade-out longer than the live time are both scaled down proportionally', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [audio('a', { media: { path: 'a.wav', kind: 'audio', durationMs: 1_000, width: null, height: null }, timing: { fadeInMs: 1_500, fadeOutMs: 500 } })],
      },
    ])
    const r = rig(show, 0)
    r.engine.go()
    const play = r.commands.find((c) => c.kind === 'play')
    expect(play && play.kind === 'play' && play.fadeInMs).toBe(750)
    r.advance(375)
    expect(r.instance('a')?.level).toBeCloseTo(0.5, 6)
    r.advance(375)
    expect(r.instance('a')?.level).toBe(1)
    expect(r.instance('a')?.state).toBe('fading-out')
    const fade = r.commands.find((c) => c.kind === 'fade-out')
    expect(fade && fade.kind === 'fade-out' && fade.fadeOutMs).toBe(250)
    r.advance(250)
    expect(r.live()).toEqual([])
  })

  it('with an unprobed duration the cue lives until the player reports ended, and then ends with a cut', () => {
    const show = makeShow([
      { id: 's1', cues: [audio('a', { media: { path: 'a.wav', kind: 'audio', durationMs: null, width: null, height: null }, timing: { fadeOutMs: 2_000 } })] },
    ])
    const r = rig(show)
    r.engine.go()
    const id = r.instance('a')?.instanceId as string
    r.advance(60_000)
    expect(r.instance('a')?.remainingMs).toBeNull()
    r.engine.handleMediaEvent({ kind: 'ended', instanceId: id })
    expect(r.live()).toEqual([])
    expect(r.commandsFor(id)).toEqual(['play'])
  })

  it('video with holdLastFrame and images have no natural end', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          video('held', { holdLastFrame: true, layer: 1 }),
          video('still', { media: { path: 'logo.png', kind: 'image', durationMs: null, width: 100, height: 100 }, layer: 2 }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.fire('held')
    r.engine.fire('still')
    r.engine.handleMediaEvent({ kind: 'ended', instanceId: r.instance('held')?.instanceId as string })
    r.advance(60_000)
    expect(r.live()).toEqual(['held', 'still'])
  })

  it('editing the show does not mutate a running instance', () => {
    const show = makeShow([
      { id: 's1', cues: [light('q', { look: look({ f1: 0.8 }), timing: { fadeInMs: 0, fadeOutMs: 1_000, fadeOutCurve: 'linear' } })] },
    ])
    const r = rig(show)
    r.engine.go()
    const edited = structuredClone(show)
    const q = edited.scenes[0]?.cues[0]
    if (q?.type !== 'light') throw new Error('fixture')
    q.look = look({ f1: 0.2, f2: 1 })
    q.timing.fadeOutMs = 0
    q.name = 'renamed'
    r.engine.setShow(edited)
    expect(r.frame('f1').intensity).toBeCloseTo(0.8, 6)
    expect(r.frame('f2').intensity).toBe(0)
    expect(r.instance('q')?.name).toBe('q')
    r.engine.release(r.instance('q')?.instanceId as string)
    r.advance(500)
    expect(r.frame('f1').intensity).toBeCloseTo(0.4, 6) // still the frozen 1 s fade
    // and mutating the caller's object after setShow does not reach the instance either
    q.look = look({ f1: 0 })
    expect(r.frame('f1').intensity).toBeCloseTo(0.4, 6)
  })

  it('setShow keeps the playhead when its cue still exists, and resets it when it was deleted', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a'), audio('b'), audio('c')] }])
    const r = rig(show)
    r.engine.setPlayhead('b')
    const moved = structuredClone(show)
    moved.scenes[0]?.cues.reverse()
    r.engine.setShow(moved)
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: 'b' })
    const deleted = structuredClone(moved)
    deleted.scenes[0]!.cues = deleted.scenes[0]!.cues.filter((c) => c.id !== 'b')
    r.engine.setShow(deleted)
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: 'c' })
  })
})
