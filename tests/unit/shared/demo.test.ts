import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createEngine } from '../../../src/main/engine'
import { parseShowJson, serializeShow } from '../../../src/shared/load'
import { findProblems } from '../../../src/shared/problems'
import { isMediaCue } from '../../../src/shared/schema'

const file = join(__dirname, '../../../examples/demo.cueshow')

describe('examples/demo.cueshow', () => {
  const text = readFileSync(file, 'utf8')
  const show = parseShowJson(text)

  it('loads cleanly, has no problems, and is stored in canonical form', () => {
    expect(findProblems(show)).toEqual([])
    expect(serializeShow(show)).toBe(text)
  })

  it('uses every cue type and every release rule, and its media exists and is small', () => {
    const cues = show.scenes.flatMap((s) => s.cues)
    expect(new Set(cues.map((c) => c.type))).toEqual(new Set(['audio', 'video', 'light']))
    expect(new Set(cues.map((c) => c.release.on))).toEqual(new Set(['none', 'next-go', 'replaced', 'scene-change', 'cue-start']))
    expect(new Set(cues.map((c) => c.start.trigger))).toEqual(new Set(['go', 'with-previous', 'after-previous']))
    let total = 0
    for (const c of cues) {
      if (!isMediaCue(c) || c.media === null) continue
      const p = join(file, '..', c.media.path)
      expect(existsSync(p), p).toBe(true)
      total += statSync(p).size
    }
    expect(total).toBeLessThan(200_000)
  })

  it('the first GO runs the pre-show step to completion and stands by on the next scene', () => {
    let now = 0
    const engine = createEngine(show, { clock: () => now })
    engine.go()
    expect(engine.status().instances.map((i) => i.name)).toEqual(['House music', 'Pre-show wash'])
    now = 1_100
    engine.tick(now)
    const music = engine.status().instances.find((i) => i.name === 'House music')
    expect(music?.remainingMs).toBe(3_006 - 1_100) // positive: time left, the UI formats it
    for (; now < 6_000; now += 10) engine.tick(now)
    expect(engine.status().instances).toEqual([])
    expect(engine.status().playhead).toEqual({ sceneId: 'scene-act1', cueId: 'cue-opening-clip' })
  })
})
