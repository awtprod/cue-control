import { describe, expect, it } from 'vitest'
import { cctToRgb } from '../../../src/shared/color'
import { mixLayers } from '../../../src/main/engine'
import { light, look, makeShow, rig, withPrev } from './harness'

const red = { r: 1, g: 0, b: 0 }
const blue = { r: 0, g: 0, b: 1 }

describe('light mixing (4.6)', () => {
  it('composites bottom to top by level, latest start on top', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('low', { release: { on: 'none' }, look: look({ f1: 0.2 }), timing: { fadeInMs: 0 } }),
          light('high', { release: { on: 'none' }, look: look({ f1: 1 }), timing: { fadeInMs: 1_000, fadeInCurve: 'linear' } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(300)
    r.engine.go()
    r.advance(250)
    expect(r.frame('f1').intensity).toBeCloseTo(0.2 + (1 - 0.2) * 0.25, 6)
  })

  it('a red look fading in from black stays red the whole way', () => {
    const show = makeShow([{ id: 's1', cues: [light('q', { look: look({ f1: { intensity: 1, color: red } }), timing: { fadeInMs: 1_000 } })] }])
    const r = rig(show)
    r.engine.go()
    r.advance(100)
    const f = r.frame('f1')
    expect(f.intensity).toBeGreaterThan(0)
    expect([f.r, f.g, f.b]).toEqual([1, 0, 0])
  })

  it('colour blends by weight between layers', () => {
    const s = mixLayers(
      [
        { entry: { intensity: 1, color: red, cctK: null }, weight: 1 },
        { entry: { intensity: 1, color: blue, cctK: null }, weight: 0.25 },
      ],
      1,
      false,
    )
    expect(s).toEqual({ intensity: 1, r: 0.75, g: 0, b: 0.25, cctK: null })
  })

  it('CCT: converted to RGB, blended between CCT entries, and dropped when the top entry is not CCT', () => {
    const warm = { intensity: 1, color: null, cctK: 3_000 }
    const cool = { intensity: 1, color: null, cctK: 6_000 }
    const both = mixLayers([{ entry: warm, weight: 1 }, { entry: cool, weight: 0.5 }], 1, false)
    expect(both.cctK).toBe(4_500)
    const only = mixLayers([{ entry: warm, weight: 1 }], 1, false)
    expect({ r: only.r, g: only.g, b: only.b }).toEqual(cctToRgb(3_000))
    const covered = mixLayers([{ entry: warm, weight: 1 }, { entry: { intensity: 1, color: red, cctK: null }, weight: 0.1 }], 1, false)
    expect(covered.cctK).toBeNull()
  })

  it('master scales and blackout zeroes intensity after mixing, without touching cues', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [light('q', { look: look({ f1: 0.8 }), timing: { fadeInMs: 0 } }), light('q2', { start: withPrev, look: look({ f2: 1 }), timing: { fadeInMs: 0 } })],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.engine.setLightMaster(0.5)
    expect(r.frame('f1').intensity).toBeCloseTo(0.4, 6)
    r.engine.setBlackout(true)
    expect(r.frame('f1').intensity).toBe(0)
    expect(r.frame('f2').intensity).toBe(0)
    r.engine.setBlackout(false)
    expect(r.frame('f2').intensity).toBe(0.5)
    expect(r.engine.status()).toMatchObject({ lightMaster: 0.5, blackout: false })
  })

  it('lightFrame is deterministic for a given time and does not advance the engine', () => {
    const show = makeShow([{ id: 's1', cues: [light('q', { look: look({ f1: 1 }), timing: { fadeInMs: 1_000, fadeInCurve: 'linear' } })] }])
    const r = rig(show, 0)
    r.engine.go()
    const a = r.engine.lightFrame(400).get('f1')
    const b = r.engine.lightFrame(400).get('f1')
    expect(a).toEqual(b)
    expect(a?.intensity).toBeCloseTo(0.4, 6)
    expect(r.engine.status().instances[0]?.elapsedMs).toBe(0)
  })

  it('fixtures in no look are dark; looks naming fixtures that no longer exist are ignored', () => {
    const show = makeShow([{ id: 's1', cues: [light('q', { look: look({ f1: 1, ghost: 1 }), timing: { fadeInMs: 0 } })] }])
    const r = rig(show)
    r.engine.go()
    const frame = r.engine.lightFrame(r.now())
    expect([...frame.keys()]).toEqual(['f1', 'f2', 'f3'])
    expect(frame.get('f2')?.intensity).toBe(0)
  })
})
