import { describe, expect, it } from 'vitest'
import type { Cue } from '../../../src/shared/schema'
import { afterPrev, audio, go, light, look, makeShow, rig, withPrev } from './harness'

describe('steps, playhead and chaining (4.1)', () => {
  it('GO fires the standby cue and its with-previous followers, then stands by on the next enabled GO cue', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('q1', { start: go, look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          audio('q1a', { start: withPrev }),
          light('q2-disabled', { start: go, enabled: false, look: look({ f2: 1 }) }),
          light('q3', { start: go, look: look({ f3: 1 }) }),
        ],
      },
    ])
    const r = rig(show)
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: 'q1' })
    r.engine.go()
    expect(r.live()).toEqual(['q1', 'q1a'])
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: 'q3' })
  })

  it('with-previous plus a pre-wait starts that much later than the previous cue', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          light('q1', { look: look({ f1: 1 }), timing: { fadeInMs: 0 } }),
          light('q1b', { start: withPrev, release: { on: 'none' }, look: look({ f2: 1 }), timing: { preWaitMs: 2_000, fadeInMs: 0 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    expect(r.instance('q1b')?.state).toBe('prewait')
    r.advance(1_990)
    expect(r.instance('q1b')?.state).toBe('prewait')
    expect(r.frame('f2').intensity).toBe(0)
    r.advance(10)
    expect(r.instance('q1b')?.state).toBe('running')
    expect(r.frame('f2').intensity).toBe(1)
  })

  it('after-previous triggers when the previous cue finishes, and its own pre-wait runs after that', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          audio('music', { media: { path: 'm.wav', kind: 'audio', durationMs: 3_000, width: null, height: null } }),
          audio('sting', { start: afterPrev, timing: { preWaitMs: 500 } }),
        ],
      },
    ])
    const r = rig(show)
    r.engine.go()
    r.advance(2_999)
    expect(r.live()).toEqual(['music'])
    r.advance(1)
    expect(r.live()).toEqual(['sting'])
    expect(r.instance('sting')?.state).toBe('prewait')
    r.advance(500)
    expect(r.instance('sting')?.state).toBe('running')
  })

  it('the chain is exact in time even with a coarse tick', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          audio('a', { media: { path: 'a.wav', kind: 'audio', durationMs: 1_003, width: null, height: null } }),
          audio('b', { start: afterPrev }),
        ],
      },
    ])
    const r = rig(show, 0)
    r.engine.go()
    r.advance(5_000) // one big tick
    expect(r.instance('b')?.elapsedMs).toBe(5_000 - 1_003)
  })

  it('a disabled cue is skipped: treated as started and finished instantly, so its followers chain at once', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          audio('a', { enabled: false }),
          audio('b', { start: afterPrev }),
          audio('c', { start: withPrev }),
        ],
      },
    ])
    const r = rig(show)
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: null }) // GO skips a disabled step
    r.engine.fire('a')
    expect(r.live()).toEqual(['b', 'c'])
  })

  it('past the last step of a scene, standby moves to the first step of the next scene when autoAdvanceScenes is on', () => {
    const show = makeShow([
      { id: 's1', cues: [audio('a')] },
      { id: 'empty', cues: [] },
      { id: 's3', cues: [audio('c')] },
    ])
    const r = rig(show)
    r.engine.go()
    expect(r.engine.status().playhead).toEqual({ sceneId: 's3', cueId: 'c' })
    r.advance(300)
    r.engine.go()
    expect(r.engine.status().playhead).toEqual({ sceneId: 's3', cueId: null })
  })

  it('with autoAdvanceScenes off, standby parks at the end of the scene and GO fires nothing', () => {
    const show = makeShow([
      { id: 's1', cues: [audio('a', { release: { on: 'none' } })] },
      { id: 's2', cues: [audio('b')] },
    ])
    show.settings.autoAdvanceScenes = false
    const r = rig(show)
    r.engine.go()
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: null })
    r.advance(300)
    r.engine.go()
    expect(r.live()).toEqual(['a'])
  })

  it('fire(cueId) runs a cue and its followers without moving the playhead', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a'), audio('b'), audio('b2', { start: withPrev })] }])
    const r = rig(show)
    r.engine.fire('b')
    expect(r.live()).toEqual(['b', 'b2'])
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: 'a' })
  })

  it('firing a cue that is already live restarts it: the old instance is cut and does not chain its follower', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a'), audio('after-a', { start: afterPrev })] }])
    const r = rig(show)
    r.engine.fire('a')
    const first = r.instance('a')?.instanceId as string
    r.advance(1_000)
    r.engine.fire('a')
    const second = r.instance('a')?.instanceId as string
    expect(second).not.toBe(first)
    expect(r.live()).toEqual(['a'])
    expect(r.commandsFor(first)).toEqual(['play', 'stop'])
    expect(r.instance('a')?.elapsedMs).toBe(0)
  })

  it('a second GO inside goDebounceMs is ignored; one after it is not', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a'), audio('b'), audio('c')] }])
    const r = rig(show)
    r.engine.go()
    r.advance(249)
    r.engine.go()
    expect(r.live()).toEqual(['a'])
    expect(r.engine.status().playhead?.cueId).toBe('b')
    r.advance(1)
    r.engine.go()
    expect(r.live()).toEqual(['a', 'b'])
  })

  it('the playhead step is preloaded whenever standby moves', () => {
    const show = makeShow([
      { id: 's1', cues: [audio('a'), audio('b'), light('b-light', { start: withPrev }), audio('b2', { start: afterPrev }), audio('c')] },
    ])
    const r = rig(show)
    r.engine.go()
    const preloads = r.commands.filter((c) => c.kind === 'preload')
    expect(preloads.at(-1)).toEqual({ kind: 'preload', cueIds: ['b', 'b2'] })
  })

  it('GO honours enabled: a disabled standby cue is skipped and the next enabled step runs', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a'), audio('b'), audio('c')] }])
    const r = rig(show)
    r.engine.setPlayhead('b')
    const edited = structuredClone(show)
    edited.scenes[0]!.cues[1]!.enabled = false
    // setPlayhead onto a disabled cue is allowed; GO skips it
    r.engine.setShow(edited)
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: 'c' }) // setShow re-validates
    r.engine.setPlayhead('b')
    r.engine.go()
    expect(r.live()).toEqual(['c'])
    expect(r.engine.status().playhead).toEqual({ sceneId: 's1', cueId: null })
  })
})

describe('very large groups (audit finding 15)', () => {
  // The show schema does not limit how many cues a scene holds. Followers used to be triggered
  // recursively, one stack frame each: a long enough group overflowed the stack part-way, leaving
  // some of it running and standby still on the cue that was fired.
  it('one GO installs a whole with-previous group far longer than the call stack, and stands by on the next step', () => {
    const n = 7_000
    const cues = [light('c0', { start: go, release: { on: 'none' }, look: look({ f1: 1 }), timing: { preWaitMs: 60_000 } })]
    for (let i = 1; i < n; i++) cues.push(light(`c${i}`, { start: withPrev, release: { on: 'none' }, look: {}, timing: { preWaitMs: 60_000 } }))
    cues.push(light('next', { start: go }))
    const r = rig(makeShow([{ id: 's1', cues }]))
    r.engine.go()
    const status = r.engine.status()
    expect(status.instances).toHaveLength(n)
    expect(status.instances.at(-1)?.cueId).toBe(`c${n - 1}`)
    expect(status.playhead).toEqual({ sceneId: 's1', cueId: 'next' })
    expect(r.logs.filter((l) => l.startsWith('error'))).toEqual([])
  })

  it('a long run of disabled cues passes the trigger on to the cue after them', () => {
    const n = 50_000
    const cues: Cue[] = [light('c0', { start: go, enabled: false })]
    for (let i = 1; i < n; i++) cues.push(light(`c${i}`, { start: i % 2 === 0 ? withPrev : afterPrev, enabled: false }))
    cues.push(audio('tail', { start: afterPrev }))
    cues.push(light('next', { start: go }))
    const r = rig(makeShow([{ id: 's1', cues }]))
    r.engine.fire('c0')
    expect(r.live()).toEqual(['tail'])
  })

  it('restarting a group cuts the media of the earlier run once and does not chain its followers', () => {
    const show = makeShow([
      { id: 's1', cues: [audio('a', { start: go }), audio('b', { start: withPrev }), audio('c', { start: afterPrev })] },
    ])
    const r = rig(show)
    r.engine.fire('a')
    r.advance(100)
    const firstRun = r.engine.status().instances.map((i) => i.instanceId)
    r.engine.fire('a')
    r.advance(100)
    expect(r.live()).toEqual(['a', 'b'])
    expect(r.engine.status().instances.map((i) => i.instanceId)).not.toEqual(firstRun)
    for (const id of firstRun) expect(r.commandsFor(id)).toEqual(['play', 'stop'])
  })
})
