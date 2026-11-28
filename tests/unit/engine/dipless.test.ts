import { describe, expect, it } from 'vitest'
import { audio, light, look, makeShow, OUT, rig, video, withPrev } from './harness'

const TICK = 10

describe('dipless replacement (4.5)', () => {
  it('a fixture at full in look A and full in look B stays at full for the entire crossfade', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1, f2: 1 }), timing: { fadeInMs: 0, fadeOutMs: 3_000 } }),
          light('B', { look: look({ f1: 1, f3: 1 }), timing: { fadeInMs: 3_000 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(500)
    r.engine.go()
    const f1: number[] = []
    r.run(4_000, TICK, () => f1.push(r.frame('f1').intensity))
    expect(Math.min(...f1)).toBe(1)
    expect(Math.max(...f1)).toBe(1)
  })

  it('tracking: fixtures A sets that B does not set stay live on A, untouched', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1, f2: 1 }), timing: { fadeInMs: 0, fadeOutMs: 2_000, fadeOutCurve: 'linear' } }),
          light('B', { look: look({ f1: 0.5 }), timing: { preWaitMs: 100, fadeInMs: 1_000 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    r.run(5_000, TICK, () => expect(r.frame('f2').intensity).toBe(1))
    expect(r.frame('f1').intensity).toBeCloseTo(0.5, 6)
    expect(r.live()).toEqual(['A', 'B'])
    expect(r.instance('A')?.state).toBe('running')
  })

  it('a wash and a with-previous special from the same GO: the special wins its fixture, the wash keeps the rest', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('wash', { look: look({ f1: 1, f2: 1 }), timing: { fadeInMs: 2_000 } }),
          light('special', { start: withPrev, look: look({ f2: 0.5 }) }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    const f2: number[] = []
    r.run(3_000, TICK, () => f2.push(r.frame('f2').intensity))
    expect(r.frame('f1').intensity).toBe(1)
    expect(r.frame('f2').intensity).toBeCloseTo(0.5, 6)
    expect(Math.max(...f2)).toBeLessThanOrEqual(0.5 + 1e-9)
    expect(r.live()).toEqual(['wash', 'special'])
  })

  it('a light cue whose every fixture was taken over finishes; an empty look finishes at once', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          light('after-A', { start: { trigger: 'after-previous' }, look: look({}) }),
          light('B', { look: look({ f1: 1 }), timing: { fadeInMs: 500 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.fire('A')
    r.engine.fire('B')
    r.advance(499)
    expect(r.live()).toEqual(['A', 'B'])
    r.advance(1)
    expect(r.live()).toEqual(['B']) // A finished; its empty-look follower started and finished at once
  })

  it('a release of a partly taken-over light fades its own fixtures and its held ones from where they are', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { release: { on: 'next-go' }, look: look({ f1: 1, f2: 1 }), timing: { fadeInMs: 0, fadeOutMs: 1_000, fadeOutCurve: 'linear' } }),
          light('B', { start: withPrev, look: look({ f2: 0 }), timing: { preWaitMs: 100, fadeInMs: 4_000, fadeInCurve: 'linear' } }),
          light('C', { look: look({ f3: 1 }) }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(1_100) // B 25% in: f2 = 1 + (0 - 1) * 0.25
    expect(r.frame('f2').intensity).toBeCloseTo(0.75, 6)
    r.engine.go() // releases A
    r.advance(500)
    expect(r.frame('f1').intensity).toBeCloseTo(0.5, 6)
    const a = 0.5 // A's held f2 halfway down its 1 s fade
    const w = 1_500 / 4_000 // B started at 100 ms
    expect(r.frame('f2').intensity).toBeCloseTo(a + (0 - a) * w, 6)
  })

  it('A drops the shared fixture once B is at full, and is done when nothing is left', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          light('B', { look: look({ f1: 0.3 }), timing: { fadeInMs: 2_000, fadeInCurve: 'linear' } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    expect(r.instance('A')?.state).toBe('fading-out')
    r.advance(1_000)
    expect(r.frame('f1').intensity).toBeCloseTo(1 + (0.3 - 1) * 0.5, 6)
    r.advance(1_000)
    expect(r.live()).toEqual(['B'])
    expect(r.frame('f1').intensity).toBeCloseTo(0.3, 6)
  })

  it('releasing B mid fade-in produces no jump larger than one tick\'s worth of change', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1 }), timing: { fadeInMs: 0, fadeOutMs: 2_000, fadeOutCurve: 'linear' } }),
          light('B', { look: look({ f1: 0 }), timing: { fadeInMs: 2_000, fadeInCurve: 'linear', fadeOutMs: 2_000, fadeOutCurve: 'linear' } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    const samples: number[] = []
    r.run(1_000, TICK, () => samples.push(r.frame('f1').intensity))
    r.engine.release(r.instance('B')?.instanceId as string)
    samples.push(r.frame('f1').intensity)
    r.run(3_000, TICK, () => samples.push(r.frame('f1').intensity))
    // steepest legitimate slope here: A falls 1/2000 per ms and B's weight 0.5/2000 per ms
    const maxStep = TICK * (1 / 2_000 + 0.5 / 2_000) + 1e-9
    const steps = samples.slice(1).map((v, i) => Math.abs(v - (samples[i] as number)))
    expect(Math.max(...steps)).toBeLessThanOrEqual(maxStep)
    expect(samples.at(-1)).toBe(0)
    expect(r.live()).toEqual([])
  })

  it('stopping B mid fade-in hands A\'s held fixtures to A\'s own fade-out from the held level', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 0.8 }), timing: { fadeInMs: 0, fadeOutMs: 1_000, fadeOutCurve: 'linear' } }),
          light('B', { look: look({ f1: 0.2 }), timing: { fadeInMs: 4_000 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    r.advance(1_000)
    r.engine.stop(r.instance('B')?.instanceId as string)
    expect(r.frame('f1').intensity).toBeCloseTo(0.8, 6)
    r.advance(500)
    expect(r.frame('f1').intensity).toBeCloseTo(0.4, 6)
  })

  it('a chain of replacements A -> B -> C never dips on a fixture all three set to full', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          light('B', { look: look({ f1: 1 }), timing: { fadeInMs: 3_000 } }),
          light('C', { look: look({ f1: 1 }), timing: { fadeInMs: 3_000 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    r.advance(1_000)
    r.engine.go()
    const f1: number[] = []
    r.run(5_000, TICK, () => f1.push(r.frame('f1').intensity))
    expect(Math.min(...f1)).toBe(1)
    expect(r.live()).toEqual(['C'])
  })

  it('a cue that does not share any fixture does not replace', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [light('A', { look: look({ f1: 1 }), timing: { fadeInMs: 0 } }), light('B', { look: look({ f2: 1 }), timing: { fadeInMs: 0 } })],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    expect(r.instance('A')?.state).toBe('running')
    expect(r.frame('f1').intensity).toBe(1)
  })

  it('video layer 0: play B names A in replaces, and A stays until the player reports stopped', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [video('A', { timing: { fadeOutMs: 1_000 } }), video('B', { timing: { fadeInMs: 2_000 } }), video('other-output', { outputId: 'out-2' })],
      },
    ])
    const r = rig(show)
    r.engine.go()
    const a = r.instance('A')?.instanceId as string
    r.advance(300)
    r.engine.go()
    const b = r.instance('B')?.instanceId as string
    expect(r.commands.find((c) => c.kind === 'play' && c.instanceId === b)).toMatchObject({ replaces: [a] })
    expect(r.instance('A')?.level).toBe(1)
    r.advance(3_000) // B is at full: the engine does not cut A itself
    expect(r.live()).toEqual(['A', 'B'])
    expect(r.commandsFor(a)).toEqual(['play'])
    r.engine.handleMediaEvent({ kind: 'stopped', instanceId: a })
    expect(r.live()).toEqual(['B'])
    expect(r.commandsFor(a)).toEqual(['play'])
    r.advance(300)
    r.engine.go() // a cue on another output does not replace B
    expect(r.instance('B')?.state).toBe('running')
    expect(show.videoOutputs[0]?.id).toBe(OUT)
  })

  it('video layer 0: if the player never confirms the handoff, A is cut fadeInMs + 5 s after B started', () => {
    const show = makeShow([{ id: 's1', cues: [video('A'), video('B', { timing: { fadeInMs: 1_000 } })] }])
    const r = rig(show)
    r.engine.go()
    const a = r.instance('A')?.instanceId as string
    r.advance(300)
    r.engine.go()
    r.advance(5_999)
    expect(r.commandsFor(a)).toEqual(['play'])
    r.advance(1)
    expect(r.commandsFor(a)).toEqual(['play', 'stop'])
    expect(r.live()).toEqual(['B'])
  })

  it('a 0 ms layer-0 video cut does not send play B and stop A in the same flush', () => {
    const show = makeShow([{ id: 's1', cues: [video('A'), video('B')] }])
    const r = rig(show)
    r.engine.go()
    const a = r.instance('A')?.instanceId as string
    r.advance(300)
    const before = r.commands.length
    r.engine.go()
    const flushed = r.commands.slice(before).map((c) => `${c.kind}${'instanceId' in c ? `:${c.instanceId === a ? 'A' : 'B'}` : ''}`)
    expect(flushed).toEqual(['preload', 'play:B'])
  })

  it('media launched by one GO never replace each other; a later GO or fire() does', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          video('base', {}),
          video('base2', { start: withPrev }),
          audio('m1', { start: withPrev, release: { on: 'replaced' }, timing: { durationMs: 1_000 } }),
          audio('m2', { start: { trigger: 'after-previous' }, release: { on: 'replaced' }, timing: { preWaitMs: 500, fadeOutMs: 1_000 } }),
          audio('m3', { release: { on: 'replaced' } }),
          video('v3', {}),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(2_000) // m1 ended at 1 s; m2 started at 1.5 s: same launch, so nothing was replaced
    expect(r.engine.status().instances.map((i) => [i.cueId, i.state])).toEqual([
      ['base', 'running'],
      ['base2', 'running'],
      ['m2', 'running'],
    ])
    r.engine.go()
    expect(r.instance('m2')?.state).toBe('fading-out')
    r.engine.fire('v3')
    expect(r.instance('base')?.state).toBe('fading-out')
    expect(r.instance('base2')?.state).toBe('fading-out')
  })

  it('video layer 0: if B is released before full, A fades over its own fade-out from that moment', () => {
    const show = makeShow([{ id: 's1', cues: [video('A', { timing: { fadeOutMs: 1_000 } }), video('B', { timing: { fadeInMs: 2_000, fadeOutMs: 500 } })] }])
    const r = rig(show)
    r.engine.go()
    const a = r.instance('A')?.instanceId as string
    r.advance(300)
    r.engine.go()
    r.advance(500)
    r.engine.release(r.instance('B')?.instanceId as string)
    expect(r.commands.filter((c) => c.kind === 'fade-out' && c.instanceId === a)).toEqual([
      { kind: 'fade-out', instanceId: a, fadeOutMs: 1_000, curve: 'linear' },
    ])
    r.advance(1_000)
    expect(r.live()).toEqual([])
  })

  it('video overlays and audio crossfade: A fades over its own fade-out from the moment B starts', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          video('logoA', { layer: 2, timing: { fadeOutMs: 800 } }),
          audio('musicA', { start: { trigger: 'with-previous' }, release: { on: 'replaced' }, timing: { fadeOutMs: 1_200 } }),
          video('logoB', { layer: 2, timing: { fadeInMs: 800 } }),
          audio('musicB', { start: { trigger: 'with-previous' }, release: { on: 'replaced' }, timing: { fadeInMs: 1_200 } }),
          audio('sfx', { timing: { fadeInMs: 0 } }), // release none: not in the audio slot
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    expect(r.instance('logoA')?.state).toBe('fading-out')
    expect(r.instance('musicA')?.state).toBe('fading-out')
    r.advance(800)
    expect(r.live()).toEqual(['musicA', 'logoB', 'musicB'])
    r.advance(400)
    expect(r.live()).toEqual(['logoB', 'musicB'])
    r.advance(300)
    r.engine.go()
    expect(r.instance('musicB')?.state).toBe('running')
  })
})
