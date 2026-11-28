import { describe, expect, it } from 'vitest'
import { light, look, makeShow, rig } from './harness'

const TICK = 10

describe('floors (4.5): always exactly what was on stage', () => {
  it('a floor is mixed in start order, not firing order (a pre-wait made the older-fired cue start later)', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1 }), timing: { preWaitMs: 1_000, fadeInMs: 0 } }),
          light('X', { release: { on: 'none' }, look: look({ f1: 0.2 }), timing: { fadeInMs: 0 } }),
          light('C', { look: look({ f1: 0.5 }), timing: { fadeInMs: 2_000 } }),
        ],
      },
    ])
    const r = rig(show, 0)
    r.engine.fire('A') // starts at 1 s
    r.advance(500)
    r.engine.fire('X') // starts at 0.5 s, so it is under A
    r.advance(1_000)
    expect(r.frame('f1').intensity).toBe(1)
    r.engine.fire('C')
    expect(r.frame('f1').intensity).toBeCloseTo(1, 9)
    r.advance(TICK)
    expect(Math.abs(r.frame('f1').intensity - 1)).toBeLessThan((Math.PI / 2 / 2_000) * TICK)
  })

  it('stopAll restarting a longer fade-out continues the floor from its current weight', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('A', { look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          light('B', { look: look({ f1: 0 }), timing: { fadeInMs: 3_000, fadeOutMs: 6_000, fadeOutCurve: 'linear' } }),
        ],
      },
    ])
    const r = rig(show, 0)
    r.engine.fire('A')
    r.advance(100)
    r.engine.fire('B')
    r.advance(1_000)
    r.engine.release(r.instance('B')?.instanceId as string)
    r.advance(4_000)
    const before = r.frame('f1').intensity
    expect(before).toBeGreaterThan(0.2)
    expect(before).toBeLessThan(0.4)
    r.engine.stopAll()
    expect(r.frame('f1').intensity).toBeCloseTo(before, 9)
    let prev = before
    r.run(1_600, TICK, () => {
      const v = r.frame('f1').intensity
      expect(Math.abs(v - prev)).toBeLessThan(0.02)
      prev = v
    })
    expect(r.frame('f1').intensity).toBe(0)
    expect(r.live()).toEqual([])
  })
})
