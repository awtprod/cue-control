import { describe, expect, it } from 'vitest'
import { applyCurve, fadeOutLevel } from '../../../src/shared/curves'
import { VOLUME_DB_MIN } from '../../../src/shared/schema'
import { SILENT_DB, dbToGain, fadeIn, fadeOut, lateOffsetMs, levelAt, regionEndMs, samplePoints, startOffsetSec } from '../../../src/renderer/audio/envelope'
import { GainEnvelope, type ParamLike } from '../../../src/renderer/audio/gainEnvelope'

class FakeParam implements ParamLike {
  value = 1
  calls: string[] = []
  setValueAtTime(v: number, t: number) {
    this.calls.push(`set ${v.toFixed(3)}@${t}`)
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.calls.push(`ramp ${v.toFixed(3)}@${t.toFixed(3)}`)
  }
  cancelScheduledValues(t: number) {
    this.calls.push(`cancel@${t}`)
  }
  cancelAndHoldAtTime(t: number) {
    this.calls.push(`hold@${t}`)
  }
}

describe('envelopes', () => {
  it('follow the engine curves exactly (fade-in, and fade-out from a level)', () => {
    for (const curve of ['linear', 's-curve', 'ease-in', 'ease-out'] as const) {
      const inn = fadeIn(curve, 2_000)
      const out = fadeOut(curve, 0.6, 1_000)
      for (const t of [0, 250, 1_000, 1_750, 2_000]) expect(levelAt(inn, t)).toBeCloseTo(applyCurve(curve, t / 2_000), 10)
      for (const t of [0, 300, 1_000]) expect(levelAt(out, t)).toBeCloseTo(fadeOutLevel(curve, 0.6, t, 1_000), 10)
    }
  })

  it('sample curved fades into piecewise-linear points within 0.5 % of the curve', () => {
    const seg = fadeIn('s-curve', 1_000)
    const pts = samplePoints(seg)
    expect(pts[0]).toEqual({ t: 0, v: 0 })
    expect(pts.at(-1)).toEqual({ t: 1_000, v: 1 })
    for (let t = 0; t <= 1_000; t += 7) {
      const i = pts.findIndex((p) => p.t >= t)
      const a = pts[Math.max(0, i - 1)]!
      const b = pts[i]!
      const lin = b.t === a.t ? b.v : a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t)
      expect(Math.abs(lin - applyCurve('s-curve', t / 1_000))).toBeLessThan(0.005)
    }
    expect(samplePoints(fadeIn('linear', 1_000))).toHaveLength(2)
  })

  it('zero-length fades and late starts past the fade are holds', () => {
    expect(fadeIn('linear', 0)).toEqual({ kind: 'hold', level: 1 })
    expect(fadeIn('linear', 500, 600)).toEqual({ kind: 'hold', level: 1 })
    expect(fadeOut('linear', 0.5, 0)).toEqual({ kind: 'hold', level: 0 })
  })

  it('-60 dB is silence; 0 dB is unity; +6 dB about doubles', () => {
    expect(SILENT_DB).toBe(VOLUME_DB_MIN)
    expect(dbToGain(-60)).toBe(0)
    expect(dbToGain(0)).toBe(1)
    expect(dbToGain(6)).toBeCloseTo(1.995, 3)
    expect(dbToGain(-20)).toBeCloseTo(0.1, 6)
  })

  it('late starts: ignored up to 50 ms, else seek forward (wrapping inside a loop region)', () => {
    expect(lateOffsetMs(50)).toBe(0)
    expect(lateOffsetMs(51)).toBe(51)
    expect(startOffsetSec({ inMs: 1_000, outMs: null, loop: false, lateMs: 30, mediaMs: 5_000 })).toBe(1)
    expect(startOffsetSec({ inMs: 1_000, outMs: null, loop: false, lateMs: 300, mediaMs: 5_000 })).toBe(1.3)
    expect(startOffsetSec({ inMs: 1_000, outMs: 2_000, loop: true, lateMs: 2_300, mediaMs: 5_000 })).toBeCloseTo(1.3, 9)
    expect(regionEndMs(0, 9_000, 4_000)).toBe(4_000)
    expect(regionEndMs(0, null, null)).toBeNull()
  })
})

describe('GainEnvelope', () => {
  it('schedules a fade as automation and restarts from the reached level', () => {
    let now = 10
    const p = new FakeParam()
    const env = new GainEnvelope(p, () => now)
    expect(p.value).toBe(0)
    env.run(fadeIn('linear', 1_000))
    expect(p.calls).toEqual(['hold@10', 'set 0.000@10', 'ramp 1.000@11.000'])
    now = 10.25
    expect(env.level()).toBeCloseTo(0.25)
    p.calls = []
    env.run(fadeOut('linear', env.level(), 500))
    expect(p.calls).toEqual(['hold@10.25', 'set 0.250@10.25', 'ramp 0.000@10.750'])
    expect(env.endsAt()).toBeCloseTo(10.75)
    now = 10.5
    expect(env.hold()).toBeCloseTo(0.125)
    now = 20
    expect(env.level()).toBeCloseTo(0.125)
  })
})
