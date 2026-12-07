import { describe, expect, it } from 'vitest'
import { afterPrev, audio, light, look, makeShow, rig, withPrev } from './harness'

describe('release rules (4.4)', () => {
  it('uses a 750 ms fallback only when the operator explicitly asks to fade a zero-fade cue', () => {
    const r = rig(makeShow([{ id: 's1', cues: [
      audio('default'), audio('programmed', { timing: { fadeOutMs: 250 } }),
      audio('scripted'), audio('hard-cut'),
    ] }]))
    for (const id of ['default', 'programmed', 'scripted', 'hard-cut']) r.engine.fire(id)
    r.engine.release(r.instance('default')!.instanceId, true)
    r.engine.release(r.instance('programmed')!.instanceId, true)
    r.engine.release(r.instance('scripted')!.instanceId)
    r.engine.stop(r.instance('hard-cut')!.instanceId)
    expect(r.instance('default')?.state).toBe('fading-out')
    expect(r.instance('scripted')).toBeUndefined()
    expect(r.instance('hard-cut')).toBeUndefined()
    r.advance(375)
    expect(r.instance('default')?.level).toBeCloseTo(0.5, 6)
    expect(r.instance('programmed')).toBeUndefined()
    r.advance(375)
    expect(r.live()).toEqual([])
  })

  it('next-go: the next GO starts the fade-out over the cue\'s own fadeOutMs', () => {
    const show = makeShow([
      { id: 's1', cues: [audio('bed', { release: { on: 'next-go' }, timing: { fadeOutMs: 2_000 } }), audio('voice')] },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(1_000)
    r.engine.go()
    expect(r.instance('bed')?.state).toBe('fading-out')
    expect(r.instance('voice')?.state).toBe('running')
    r.advance(1_000)
    expect(r.instance('bed')?.level).toBeCloseTo(0.5, 6)
    r.advance(1_000)
    expect(r.live()).toEqual(['voice'])
  })

  it('next-go is any GO, but fire() is not a GO', () => {
    const show = makeShow([{ id: 's1', cues: [audio('bed', { release: { on: 'next-go' } }), audio('other')] }])
    const r = rig(show)
    r.engine.go()
    r.engine.fire('other')
    expect(r.instance('bed')?.state).toBe('running')
  })

  it('scene-change: released when a cue from another scene starts, not when one from its own scene starts', () => {
    const show = makeShow([
      { id: 's1', cues: [light('wash', { release: { on: 'scene-change' }, look: look({ f1: 1 }), timing: { fadeInMs: 0 } }), audio('same-scene')] },
      { id: 's2', cues: [audio('next-scene', { timing: { preWaitMs: 1_000 } })] },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    expect(r.instance('wash')?.state).toBe('running')
    r.advance(300)
    r.engine.go()
    r.advance(999)
    expect(r.instance('wash')?.state).toBe('running') // "starts" = leaves prewait
    r.advance(1)
    expect(r.instance('wash')?.state).toBe('fading-out')
  })

  it('cue-start: released when the named cue leaves its pre-wait', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [audio('loop', { loop: true, release: { on: 'cue-start', cueId: 'ender' } }), audio('ender', { timing: { preWaitMs: 500 } })],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    r.advance(499)
    expect(r.instance('loop')?.state).toBe('running')
    r.advance(1)
    expect(r.live()).toEqual(['ender']) // fadeOutMs 0 = cut
  })

  it('a release during prewait cancels the pending start, and does not chain its after-previous follower', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          audio('late', { release: { on: 'next-go' }, timing: { preWaitMs: 5_000 } }),
          audio('after-late', { start: { trigger: 'after-previous' } }),
          audio('b'),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    r.advance(6_000)
    expect(r.live()).toEqual(['b'])
    expect(r.commands.some((c) => c.kind === 'play' && c.cue.id === 'late')).toBe(false)
  })

  it('a manual stop during prewait cancels without chaining too', () => {
    const show = makeShow([{ id: 's1', cues: [audio('late', { timing: { preWaitMs: 5_000 } }), audio('after-late', { start: { trigger: 'after-previous' } })] }])
    const r = rig(show)
    r.engine.go()
    r.engine.stop(r.instance('late')?.instanceId as string)
    r.advance(6_000)
    expect(r.live()).toEqual([])
  })

  it('whichever comes first wins: a release fade that would outlast the natural end is cut at the end', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a', { timing: { fadeOutMs: 4_000 } })] }]) // 10 s file
    const r = rig(show, 0)
    r.engine.go()
    r.advance(5_000) // natural fade-out would begin at 6000
    r.engine.release(r.instance('a')?.instanceId as string)
    r.advance(4_000)
    expect(r.live()).toEqual([])
  })

  it('a manual stop cuts; a manual release fades', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a', { timing: { fadeOutMs: 1_000 } }), audio('b', { timing: { fadeOutMs: 1_000 } })] }])
    const r = rig(show)
    r.engine.fire('a')
    r.engine.fire('b')
    const [a, b] = r.engine.status().instances.map((i) => i.instanceId) as [string, string]
    r.engine.stop(a)
    r.engine.release(b)
    expect(r.live()).toEqual(['b'])
    expect(r.commandsFor(a)).toEqual(['play', 'stop'])
    expect(r.commandsFor(b)).toEqual(['play', 'fade-out'])
  })

  it('a manual stop still chains after-previous followers', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a'), audio('b', { start: afterPrev })] }])
    const r = rig(show)
    r.engine.go()
    r.engine.stop(r.instance('a')?.instanceId as string)
    expect(r.live()).toEqual(['b'])
  })

  it('stopAll fades everything over panicFadeMs, cancels pre-waits, and does not fire after-previous', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          audio('a', { timing: { fadeOutMs: 3_000 } }),
          audio('pending', { start: withPrev, timing: { preWaitMs: 5_000 } }),
          light('wash', { start: withPrev, look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          audio('after-wash', { start: afterPrev }),
        ],
      },
    ])
    show.settings.panicFadeMs = 1_000
    const r = rig(show)
    r.engine.go()
    r.advance(100)
    r.engine.stopAll()
    expect(r.live()).toEqual(['a', 'wash'])
    const aId = r.instance('a')?.instanceId as string
    expect(r.commands.filter((c) => c.kind === 'fade-out' && c.instanceId === aId)).toEqual([
      { kind: 'fade-out', instanceId: aId, fadeOutMs: 1_000, curve: 'linear' },
    ])
    r.advance(500)
    expect(r.frame('f1').intensity).toBeCloseTo(0.5, 2) // s-curve midpoint
    r.advance(500)
    expect(r.live()).toEqual([])
    r.advance(20_000)
    expect(r.live()).toEqual([])
  })

  it('stopAll does not lengthen a fade-out that would end sooner', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a', { timing: { fadeOutMs: 200 } })] }])
    show.settings.panicFadeMs = 2_000
    const r = rig(show)
    r.engine.go()
    r.engine.release(r.instance('a')?.instanceId as string)
    r.engine.stopAll()
    r.advance(200)
    expect(r.live()).toEqual([])
  })

  it('panic cuts everything at once, sends stop-all, blacks out the lights and does not fire after-previous', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('wash', { look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          audio('a', { start: withPrev }),
          audio('after', { start: afterPrev }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(10)
    r.engine.panic()
    expect(r.live()).toEqual([])
    expect(r.commands.at(-1)).toEqual({ kind: 'stop-all' })
    expect(r.panics).toBe(1)
    expect(r.frame('f1').intensity).toBe(0)
    r.advance(20_000)
    expect(r.live()).toEqual([])
  })

  it('stopAll fades a held light over panicFadeMs even when its holder is processed first and its own fade-out is 0', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('B', { look: look({ f1: 1 }), timing: { preWaitMs: 1_000, fadeInMs: 2_000 } }),
          light('A', { look: look({ f1: 1 }), timing: { fadeInMs: 0, fadeOutMs: 0 } }),
        ],
      },
    ])
    show.settings.panicFadeMs = 1_000
    const r = rig(show, 0)
    r.engine.fire('B')
    r.engine.fire('A')
    r.advance(1_500) // B took f1 over from A at 1 s and is part-way in
    expect(r.frame('f1').intensity).toBe(1)
    r.engine.stopAll()
    const f1: number[] = [r.frame('f1').intensity]
    r.run(1_000, 10, () => f1.push(r.frame('f1').intensity))
    expect(f1[0]).toBeCloseTo(1, 6)
    const steps = f1.slice(1).map((v, i) => Math.abs(v - (f1[i] as number)))
    expect(Math.max(...steps)).toBeLessThan(0.05)
    expect(f1.at(-1)).toBe(0)
    expect(r.live()).toEqual([])
  })
})
