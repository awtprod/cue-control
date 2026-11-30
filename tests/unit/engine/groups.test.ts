// Big simultaneous groups (audit finding 15, follow-up): one GO of a with-previous group costs time
// in proportion to the group, not to its square. Before, every cue that started walked every live
// instance several times, so 20,000 cues took over a minute and stalled the main process; the
// first two tests would run into the test timeout. The rest pin the order of events and the release
// rules that the engine now looks up instead of walking.

import { describe, expect, it } from 'vitest'
import type { MediaCommand } from '../../../src/shared/engine'
import type { Cue } from '../../../src/shared/schema'
import { afterPrev, audio, go, light, look, makeShow, rig, withPrev } from './harness'

const BIG = 20_000

/** These tests press GO twice in a row: no debounce. */
function showOf(...args: Parameters<typeof makeShow>): ReturnType<typeof makeShow> {
  const show = makeShow(...args)
  show.settings.goDebounceMs = 0
  return show
}

function group(prefix: string, n: number, make: (id: string, i: number, start: typeof go | typeof withPrev) => Cue): Cue[] {
  return Array.from({ length: n }, (_, i) => make(`${prefix}${i}`, i, i === 0 ? go : withPrev))
}

/** `play a0`, `fade-out a0`, ... for the cue each command is about. */
function script(r: ReturnType<typeof rig>, from = 0): string[] {
  const cueOf = new Map<string, string>()
  const out: string[] = []
  for (const c of r.commands) {
    if (c.kind === 'play') cueOf.set(c.instanceId, c.cue.id)
  }
  for (const c of r.commands.slice(from)) {
    if (c.kind === 'play' || c.kind === 'fade-out' || c.kind === 'stop') out.push(`${c.kind} ${cueOf.get(c.instanceId)}`)
  }
  return out
}

function plays(commands: MediaCommand[]): Array<Extract<MediaCommand, { kind: 'play' }>> {
  return commands.filter((c) => c.kind === 'play')
}

describe('large simultaneous groups', () => {
  it(`${BIG} light cues start in one GO, and the next GO takes every fixture over`, () => {
    const fixtures = Array.from({ length: BIG }, (_, i) => `f${i}`)
    const mk = (level: number) => (id: string, i: number, start: typeof go | typeof withPrev) =>
      light(id, { start, release: { on: 'replaced' }, look: look({ [`f${i}`]: level }), timing: { fadeInMs: 1_000, fadeOutMs: 1_000 } })
    const show = showOf([{ id: 's1', cues: [...group('a', BIG, mk(1)), ...group('b', BIG, mk(0.4))] }], fixtures)
    const r = rig(show)

    r.engine.go()
    expect(r.engine.status().instances).toHaveLength(BIG)
    expect(r.engine.status().playhead?.cueId).toBe('b0')
    r.advance(1_000)
    expect(r.engine.status().instances.every((i) => i.state === 'running')).toBe(true)

    r.engine.go()
    // Every first-group instance lost its only fixture to the cue that took it over.
    const live = r.engine.status().instances
    expect(live).toHaveLength(BIG)
    expect(live[0]?.cueId).toBe('b0')
    expect(live[BIG - 1]?.cueId).toBe(`b${BIG - 1}`)
    // Dipless: halfway through the new fade-in each fixture is halfway from the old look to the new one.
    r.advance(500)
    const frame = r.engine.lightFrame(r.now())
    expect(frame.get('f0')?.intensity).toBeCloseTo(0.7, 6)
    expect(frame.get(`f${BIG - 1}`)?.intensity).toBeCloseTo(0.7, 6)

    r.engine.stopAll()
    r.advance(show.settings.panicFadeMs)
    expect(r.engine.status().instances).toHaveLength(0)
    expect(r.logs.filter((l) => l.startsWith('error'))).toEqual([])
  })

  it(`${BIG} audio cues start in one GO in cue order, are replaced by the next GO, and end together`, () => {
    const mk = (id: string, _i: number, start: typeof go | typeof withPrev) => audio(id, { start, release: { on: 'replaced' }, timing: { fadeOutMs: 500 } })
    const r = rig(showOf([{ id: 's1', cues: [...group('a', BIG, mk), ...group('b', BIG, mk)] }]))

    r.engine.go()
    const first = plays(r.commands)
    expect(first).toHaveLength(BIG)
    expect(first.every((c, i) => c.cue.id === `a${i}` && c.lateByMs === 0 && c.replaces.length === 0)).toBe(true)

    r.advance(1_000)
    const mark = r.commands.length
    r.engine.go()
    // b0 starts first and releases the whole first group, oldest first; then the rest of its group starts.
    const second = script(r, mark)
    expect(second).toHaveLength(2 * BIG)
    expect(second.slice(0, BIG).every((s, i) => s === `fade-out a${i}`)).toBe(true)
    expect(second.slice(BIG).every((s, i) => s === `play b${i}`)).toBe(true)

    r.advance(500)
    expect(r.engine.status().instances).toHaveLength(BIG)
    r.advance(10_000)
    expect(r.engine.status().instances).toHaveLength(0)
    expect(r.logs.filter((l) => l.startsWith('error'))).toEqual([])
  })

  it('a re-fired group restarts once: every old audio is cut, in cue order, before the new group starts', () => {
    const n = 2_000
    const r = rig(showOf([{ id: 's1', cues: group('c', n, (id, _i, start) => audio(id, { start })) }]))
    r.engine.fire('c0')
    r.advance(100)
    const mark = r.commands.length
    r.engine.fire('c0')
    const s = script(r, mark)
    expect(s.slice(0, n).every((x, i) => x === `stop c${i}`)).toBe(true)
    expect(s.slice(n).every((x, i) => x === `play c${i}`)).toBe(true)
    expect(r.engine.status().instances).toHaveLength(n)
  })
})

describe('order of events inside one tick', () => {
  it('a follower installed while catching up runs before older instances that are due later', () => {
    const show = showOf([
      {
        id: 's1',
        cues: [
          audio('short', { start: go, timing: { durationMs: 100 } }),
          audio('late', { start: withPrev, timing: { preWaitMs: 150 } }),
          audio('follower', { start: afterPrev }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    const mark = r.commands.length
    r.advance(1_000) // one tick for everything: late at 150, short ends at 100
    expect(script(r, mark)).toEqual(['stop short', 'play late'])
    expect(plays(r.commands).find((c) => c.cue.id === 'late')?.lateByMs).toBe(850)

    // Same, with the follower chained to the short cue: it starts at 100, before `late` at 150.
    const chained = showOf([
      {
        id: 's1',
        cues: [
          audio('late', { start: go, timing: { preWaitMs: 150 } }),
          audio('short', { start: withPrev, timing: { durationMs: 100 } }),
          audio('follower', { start: afterPrev }),
        ],
      },
    ])
    const c = rig(chained)
    c.engine.go()
    const from = c.commands.length
    c.advance(1_000)
    expect(script(c, from)).toEqual(['stop short', 'play follower', 'play late'])
    expect(plays(c.commands).find((p) => p.cue.id === 'follower')?.lateByMs).toBe(900)
    expect(plays(c.commands).find((p) => p.cue.id === 'late')?.lateByMs).toBe(850)
  })

  it('an instance released by another one starting ends, and chains its follower, at its own time', () => {
    const show = showOf([
      {
        id: 's1',
        cues: [
          audio('bed', { start: go, loop: true, release: { on: 'cue-start', cueId: 'voice' }, timing: { fadeOutMs: 50 } }),
          audio('sting', { start: afterPrev }),
          audio('voice', { start: go, timing: { preWaitMs: 100 } }),
          audio('tail', { start: withPrev, timing: { preWaitMs: 200 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.engine.go()
    const mark = r.commands.length
    r.advance(1_000) // voice at 100 releases bed; bed is gone at 150 and chains sting; tail at 200
    expect(script(r, mark)).toEqual(['fade-out bed', 'play voice', 'play sting', 'play tail'])
    expect(plays(r.commands).find((c) => c.cue.id === 'sting')?.lateByMs).toBe(850)
    expect(r.live()).toEqual(['voice', 'tail', 'sting'])
  })

  it('transitions due at the same instant run oldest instance first', () => {
    const cues = [3, 1, 2].map((n, i) => audio(`c${n}`, { start: i === 0 ? go : withPrev, timing: { preWaitMs: 100, durationMs: 300 } }))
    const r = rig(showOf([{ id: 's1', cues }]))
    r.engine.go()
    r.advance(1_000)
    expect(script(r)).toEqual(['play c3', 'play c1', 'play c2', 'stop c3', 'stop c1', 'stop c2'])
  })
})

describe('release rules are met once, by what they name', () => {
  it('scene-change: one fade-out, not restarted by the rest of the new scene\'s group; a pending pre-wait is cancelled', () => {
    const show = showOf([
      {
        id: 's1',
        cues: [
          audio('bed', { start: go, loop: true, release: { on: 'scene-change' }, timing: { fadeOutMs: 1_000 } }),
          audio('waiting', { start: withPrev, release: { on: 'scene-change' }, timing: { preWaitMs: 60_000 } }),
          light('wash', { start: withPrev, release: { on: 'scene-change' }, look: look({ f1: 1 }), timing: { fadeInMs: 0, fadeOutMs: 1_000 } }),
        ],
      },
      { id: 's2', cues: [audio('x', { start: go }), audio('y', { start: withPrev, timing: { preWaitMs: 500 } }), audio('z', { start: withPrev, release: { on: 'scene-change' } })] },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(100)
    const mark = r.commands.length
    r.engine.go()
    expect(r.live()).toEqual(['bed', 'wash', 'x', 'y', 'z'])
    r.advance(500) // y starts halfway through the fade-outs: it must not start them again
    expect(script(r, mark)).toEqual(['fade-out bed', 'play x', 'play z', 'play y'])
    expect(r.instance('bed')?.level).toBeCloseTo(0.5, 6)
    expect(r.frame('f1').intensity).toBeCloseTo(0.5, 6)
    r.advance(500)
    expect(r.live()).toEqual(['x', 'y', 'z'])
  })

  it('replaced audio gives way to a later launch only, and only to audio that is itself replaced', () => {
    const show = showOf([
      {
        id: 's1',
        cues: [
          audio('a1', { start: go, loop: true, release: { on: 'replaced' }, timing: { fadeOutMs: 400 } }),
          audio('a2', { start: withPrev, loop: true, release: { on: 'replaced' }, timing: { preWaitMs: 100, fadeOutMs: 400 } }),
          audio('plain', { start: go, loop: true }),
          audio('b1', { start: go, loop: true, release: { on: 'replaced' } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(200) // a2 starts in the same launch: a1 stays
    expect(r.live()).toEqual(['a1', 'a2'])
    r.engine.go() // not `replaced` itself: replaces nothing
    expect(r.instance('a1')?.state).toBe('running')
    r.engine.go()
    expect(r.instance('a1')?.state).toBe('fading-out')
    expect(r.instance('a2')?.state).toBe('fading-out')
    r.advance(400)
    expect(r.live()).toEqual(['plain', 'b1'])
  })

  it('nothing of what Panic cleared is found again: the next cue has no floor under it and nothing to release', () => {
    const show = showOf([
      {
        id: 's1',
        cues: [
          light('old', { start: go, release: { on: 'replaced' }, look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          audio('bed', { start: withPrev, loop: true, release: { on: 'cue-start', cueId: 'new' } }),
          audio('song', { start: withPrev, loop: true, release: { on: 'replaced' } }),
          light('new', { start: go, release: { on: 'replaced' }, look: look({ f1: 0.5 }), timing: { fadeInMs: 1_000 } }),
          audio('song2', { start: withPrev, loop: true, release: { on: 'replaced' } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(100)
    r.engine.panic()
    expect(r.live()).toEqual([])
    const mark = r.commands.length
    r.engine.go()
    expect(script(r, mark)).toEqual(['play song2'])
    r.advance(500)
    expect(r.frame('f1').intensity).toBeCloseTo(0.25, 6) // from black, not from the cleared look
    // And the rules still work on what is live now: `old` takes f1 back, its `song` replaces song2.
    r.engine.fire('old')
    expect(r.live()).toEqual(['old', 'bed', 'song'])
  })
})
