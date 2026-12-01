// The Running panel's helpers: the cue-number lookup and "would this card look the same".

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cueNumbers, describeInstance } from '../../../src/renderer/control/model/describe'
import { sameCard } from '../../../src/renderer/control/state/ui'
import { createLightCue, createScene, createShow } from '../../../src/shared/defaults'
import type { InstanceStatus } from '../../../src/shared/engine'
import { parseShowJson } from '../../../src/shared/load'

const inst = (over: Partial<InstanceStatus> = {}): InstanceStatus => ({
  instanceId: 'i1',
  cueId: 'c1',
  sceneId: 's1',
  type: 'light',
  name: 'Wash',
  number: '',
  releaseOnNextGo: false,
  state: 'running',
  level: 1,
  elapsedMs: 1_000,
  remainingMs: null,
  error: null,
  ...over,
})

describe('cueNumbers', () => {
  it('gives every cue of every scene the number a search of the show would find', () => {
    const show = parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))
    const numbers = cueNumbers(show)
    const all = show.scenes.flatMap((s) => s.cues)
    expect(all.length).toBeGreaterThan(5)
    expect(numbers.size).toBe(all.length)
    for (const q of all) expect(numbers.get(q.id)).toBe(q.number)
    expect(numbers.get('no-such-cue')).toBeUndefined()
  })

  it('keeps the first cue when an id is repeated, as the search it replaces did, and handles an empty show', () => {
    const show = createShow('Twice')
    const a = createScene('A')
    const b = createScene('B')
    a.cues = [createLightCue({ id: 'same', number: '1' })]
    b.cues = [createLightCue({ id: 'same', number: '2' }), createLightCue({ id: 'other', number: '' })]
    show.scenes = [a, b]
    expect([...cueNumbers(show)]).toEqual([
      ['same', '1'],
      ['other', ''],
    ])
    expect(cueNumbers({ scenes: [] }).size).toBe(0)
  })

  it('reads each cue of a 20,000-cue show once', () => {
    const scene = createScene('Big')
    scene.cues = Array.from({ length: 20_000 }, (_, i) => createLightCue({ id: `q${i}`, number: String(i + 1) }))
    let reads = 0
    const counted = { scenes: [{ ...scene, cues: new Proxy(scene.cues, { get: (t, k, r) => (typeof k === 'string' && /^\d+$/.test(k) && reads++, Reflect.get(t, k, r) as unknown) }) }] }
    const numbers = cueNumbers(counted)
    expect(numbers.size).toBe(20_000)
    expect(reads).toBe(20_000)
    expect(numbers.get('q19999')).toBe('20000')
  })
})

describe('sameCard', () => {
  it('a cue that only got older looks the same: its card is not drawn again', () => {
    expect(sameCard(inst({ elapsedMs: 1_000 }), inst({ elapsedMs: 1_100 }))).toBe(true)
    expect(sameCard(inst({ elapsedMs: 1_000, error: null }), inst({ elapsedMs: 9_000_000, sceneId: 's1' }))).toBe(true)
  })

  it('anything the card shows or acts on makes it different', () => {
    const base = inst({ remainingMs: 5_000, level: 0.5 })
    const changes: Array<Partial<InstanceStatus>> = [
      { instanceId: 'i2' },
      { cueId: 'c2' },
      { type: 'audio' },
      { name: 'Wash 2' },
      { state: 'fading-out' },
      { level: 0.501 },
      { level: 0.51 },
      { remainingMs: 4_900 },
      { remainingMs: null },
      { remainingMs: 0 },
    ]
    for (const change of changes) expect(sameCard(base, { ...base, ...change }), JSON.stringify(change)).toBe(false)
  })

  it('agrees with the words on the card: same card means the same state, level and time text', () => {
    const states: InstanceStatus['state'][] = ['prewait', 'fading-in', 'running', 'fading-out']
    const lefts = [null, 0, 1, 99, 100, 101, 4_950, 5_000, 5_001, 61_000, 61_049, 61_101]
    const levels = [0, 0.0004, 0.0005, 0.004, 0.005, 0.4549, 0.4551, 0.5, 0.9996, 1]
    const all: InstanceStatus[] = []
    for (const type of ['light', 'video'] as const) for (const state of states) for (const remainingMs of lefts) for (const level of levels) all.push(inst({ type, state, remainingMs, level }))
    const shown = (i: InstanceStatus) => JSON.stringify([describeInstance(i), i.level.toFixed(3), Math.round(i.level * 100), i.type, i.state])
    let equal = 0
    for (const a of all) {
      for (const b of all) {
        const same = sameCard(a, b)
        if (same) equal++
        // Never skip a card whose text would differ.
        if (same) expect(shown(b), `${shown(a)} vs ${shown(b)}`).toBe(shown(a))
      }
    }
    expect(equal).toBeGreaterThanOrEqual(all.length)
  })

  it('a time left below zero prints as zero, and compares as zero', () => {
    expect(sameCard(inst({ remainingMs: -40 }), inst({ remainingMs: 0 }))).toBe(true)
  })
})
