// Seeded randomised runs of the engine: random fires (with pre-waits, followers and restarts),
// GOs, releases, stops and stopAll over several fixtures. Bounded runtime, fixed seeds.

import { describe, expect, it } from 'vitest'
import type { Cue, LookEntry } from '../../../src/shared/schema'
import { audio, light, makeShow, rig, type Rig } from './harness'

const TICK = 10
const MIN_FADE = 500
const FIXTURES = ['f1', 'f2', 'f3', 'f4', 'f5']
/** Steepest change one changing layer can make in one tick: an s-curve over the shortest fade. */
const PER_LAYER = (Math.PI / 2 / MIN_FADE) * TICK

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

function buildShow(rand: () => number) {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))
  const cues: Cue[] = []
  for (let n = 0; n < 14; n++) {
    if (n % 7 === 6) {
      cues.push(audio(`a${n}`, { start: { trigger: pick(['go', 'with-previous'] as const) }, release: { on: pick(['none', 'replaced'] as const) }, timing: { fadeInMs: int(0, 1_000), fadeOutMs: int(0, 1_000) } }))
      continue
    }
    const entries: Record<string, LookEntry> = {}
    for (const f of FIXTURES) {
      if (rand() < 0.55) continue
      const kind = rand()
      entries[f] = {
        intensity: Math.round(rand() * 100) / 100,
        color: kind < 0.3 ? { r: rand(), g: rand(), b: rand() } : null,
        cctK: kind > 0.8 ? int(2_700, 6_500) : null,
      }
    }
    const fadeInMs = int(MIN_FADE, 3_000)
    const fadeOutMs = int(MIN_FADE, 3_000)
    cues.push(
      light(`q${n}`, {
        start: { trigger: n === 0 ? 'go' : pick(['go', 'go', 'go', 'with-previous', 'after-previous'] as const) },
        release: { on: pick(['replaced', 'replaced', 'replaced', 'none', 'next-go'] as const) },
        look: entries,
        timing: {
          preWaitMs: rand() < 0.5 ? 0 : int(0, 2_000),
          fadeInMs,
          fadeInCurve: pick(['linear', 's-curve', 'ease-in', 'ease-out'] as const),
          fadeOutMs,
          fadeOutCurve: pick(['linear', 's-curve', 'ease-in', 'ease-out'] as const),
          // never shorter than its fades, so no fade is scaled below MIN_FADE
          durationMs: rand() < 0.6 ? null : fadeInMs + fadeOutMs + int(500, 4_000),
        },
      }),
    )
  }
  const show = makeShow([{ id: 's1', cues }], FIXTURES)
  show.settings.panicFadeMs = 1_000
  show.settings.goDebounceMs = 0
  return show
}

function frameOf(r: Rig): number[] {
  const frame = r.engine.lightFrame(r.now())
  const out: number[] = []
  for (const f of FIXTURES) {
    const s = frame.get(f)
    if (!s) throw new Error(`no ${f}`)
    for (const v of [s.intensity, s.r, s.g, s.b]) {
      // plain checks: expect() per value is far too slow at this volume
      if (!Number.isFinite(v) || v < 0 || v > 1 + 1e-9) throw new Error(`${f} out of range or NaN: ${v} at ${r.now()} ms`)
    }
    out.push(s.intensity)
  }
  return out
}

/** Light instances whose own weight (and so their floor's) can be changing. */
function changingLights(r: Rig): number {
  return r.engine.status().instances.filter((i) => i.type === 'light' && (i.state === 'fading-in' || i.state === 'fading-out')).length
}

function runSeed(seed: number, ops: number): { takeovers: number; maxLive: number } {
  const rand = mulberry32(seed)
  const show = buildShow(rand)
  const cueIds = show.scenes[0]!.cues.map((c) => c.id)
  const r = rig(show, 0)
  let prev = frameOf(r)
  let maxLive = 0
  let takeovers = 0
  const check = (label: string, changingBefore: number) => {
    const now = frameOf(r)
    const bound = 2 * Math.max(changingBefore, changingLights(r)) * PER_LAYER + 1e-9
    now.forEach((v, k) => {
      const step = Math.abs(v - (prev[k] as number))
      if (step > bound) throw new Error(`seed ${seed}: ${label}: ${FIXTURES[k]} jumped ${prev[k]} -> ${v} (bound ${bound}) at ${r.now()} ms`)
    })
    prev = now
    maxLive = Math.max(maxLive, r.engine.status().instances.length)
  }
  for (let op = 0; op < ops; op++) {
    const live = r.engine.status().instances
    const x = rand()
    const changingBefore = changingLights(r)
    let cut = false
    if (x < 0.45) {
      const id = cueIds[Math.floor(rand() * cueIds.length)] as string
      if (show.scenes[0]!.cues.find((c) => c.id === id)?.type === 'light' && live.some((i) => i.cueId !== id && i.type === 'light')) takeovers++
      r.engine.fire(id)
    } else if (x < 0.55) {
      r.engine.go()
    } else if (x < 0.75 && live.length > 0) {
      r.engine.release((live[Math.floor(rand() * live.length)] as { instanceId: string }).instanceId)
    } else if (x < 0.82 && live.length > 0) {
      r.engine.stop((live[Math.floor(rand() * live.length)] as { instanceId: string }).instanceId)
      cut = true
    } else if (x < 0.86) {
      r.engine.stopAll()
    }
    if (cut) prev = frameOf(r)
    else check(`op ${op}`, changingBefore)
    const wait = Math.floor(rand() * 60) * TICK
    for (let t = 0; t < wait; t += TICK) {
      const before = changingLights(r)
      r.advance(TICK)
      check(`tick after op ${op}`, before)
    }
  }
  // Release everything (followers may chain new instances) and let time pass.
  for (let round = 0; round < 30 && r.engine.status().instances.length > 0; round++) {
    for (const i of r.engine.status().instances) r.engine.release(i.instanceId)
    for (let t = 0; t < 12_000; t += 100) r.advance(100)
  }
  expect(r.engine.status().instances).toEqual([])
  expect(frameOf(r)).toEqual(FIXTURES.map(() => 0))
  return { takeovers, maxLive }
}

describe('engine fuzz (seeded)', () => {
  for (const seed of [1, 7, 42, 2026, 31337]) {
    it(`seed ${seed}: no NaN, values in range, no jump beyond the fade-slope bound except on cuts, clean end`, () => {
      const { takeovers, maxLive } = runSeed(seed, 250)
      expect(takeovers).toBeGreaterThan(20) // the run really exercised takeovers
      expect(maxLive).toBeLessThan(40)
    })
  }
})
