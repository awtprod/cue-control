// A video whose end comes from its media (no durationMs) is timed from its first frame on screen,
// not from the cue's start (DESIGN.md 4.3): the output window's load and decode time is not part of
// the picture. Reproduced in the built app as a 700 ms trimmed clip whose first frame came 1.5 s
// after GO: the engine cut it at 700 ms, before any frame, with no error.

import { describe, expect, it } from 'vitest'
import { afterPrev, audio, makeShow, rig, video, withPrev } from './harness'

const clip = (durationMs: number | null) => ({ path: 'clip.webm', kind: 'video' as const, durationMs, width: 160, height: 90 })
/** 500..1200 ms of a 2 s clip, not looping: 700 ms of picture. */
const trimmed = (id: string, o: Parameters<typeof video>[1] = {}) => video(id, { media: clip(2_000), inMs: 500, outMs: 1_200, ...o })
const plays = (r: ReturnType<typeof rig>) => r.commands.flatMap((c) => (c.kind === 'play' ? [c.cue.id] : []))

describe('a video that ends with its media is timed from its first frame (4.3)', () => {
  it('a first frame 1.5 s late does not eat the 700 ms clip: it plays in full and its follower starts at the real end', () => {
    const show = makeShow([{ id: 's1', cues: [trimmed('v'), audio('next', { start: afterPrev })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(1_500) // far past the 700 ms the clip lasts: nothing has been shown yet
    expect(r.live()).toEqual(['v'])
    expect(r.commandsFor(id)).toEqual(['play'])
    expect(r.instance('v')?.remainingMs).toBeNull() // not known until the picture is up
    expect(plays(r)).toEqual(['v'])
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000, positionMs: 500 })
    expect(r.instance('v')?.remainingMs).toBe(700)
    r.advance(699)
    expect(r.live()).toEqual(['v'])
    expect(r.commandsFor(id)).toEqual(['play'])
    r.advance(1) // 1500 + 700
    expect(r.live()).toEqual(['next'])
    expect(r.commandsFor(id)).toEqual(['play', 'stop'])
    expect(r.engine.status().errors).toEqual([])
  })

  it('the player reaching the out point first ends it, and the follower starts then', () => {
    const show = makeShow([{ id: 's1', cues: [trimmed('v'), audio('next', { start: afterPrev })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(1_500)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000, positionMs: 500 })
    r.advance(680)
    r.engine.handleMediaEvent({ kind: 'ended', instanceId: id })
    expect(r.live()).toEqual(['next'])
    expect(r.commandsFor(id)).toEqual(['play']) // it ended by itself: nothing to stop
    expect(r.instance('next')?.elapsedMs).toBe(0)
  })

  it('the natural fade-out is timed to finish at the end counted from the first frame', () => {
    const show = makeShow([{ id: 's1', cues: [video('v', { media: clip(4_000), timing: { fadeInMs: 500, fadeOutMs: 1_000 } })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(1_200)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 4_000, positionMs: 0 })
    r.advance(2_999) // 1200 + 4000 - 1000 = 4200
    expect(r.instance('v')?.state).toBe('running')
    r.advance(1)
    expect(r.instance('v')?.state).toBe('fading-out')
    expect(r.commands.filter((c) => c.kind === 'fade-out')).toEqual([{ kind: 'fade-out', instanceId: id, fadeOutMs: 1_000, curve: 'linear' }])
    r.advance(999)
    expect(r.live()).toEqual(['v'])
    r.advance(1)
    expect(r.live()).toEqual([])
  })

  it('a cue with a duration is an operator deadline on the show clock: it ends then, first frame or not', () => {
    const show = makeShow([{ id: 's1', cues: [trimmed('v', { timing: { durationMs: 700 } }), audio('next', { start: afterPrev })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    expect(r.instance('v')?.remainingMs).toBe(700)
    r.advance(699)
    expect(r.live()).toEqual(['v'])
    r.advance(1)
    expect(r.live()).toEqual(['next'])
    expect(r.commandsFor(id)).toEqual(['play', 'stop'])
    // The frame that comes too late changes nothing.
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000, positionMs: 500 })
    expect(r.live()).toEqual(['next'])
  })

  it('a duration stays a deadline when the first frame is reported in time', () => {
    const show = makeShow([{ id: 's1', cues: [video('v', { media: clip(4_000), timing: { durationMs: 1_000 } })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(400)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 4_000, positionMs: 0 })
    expect(r.instance('v')?.remainingMs).toBe(600)
    r.advance(600)
    expect(r.live()).toEqual([])
  })

  it('what starts with the cue, and what the cue releases, stays on the show clock from its start', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [audio('bed', { release: { on: 'cue-start', cueId: 'v' }, timing: { fadeOutMs: 0 } }), trimmed('v'), audio('with', { start: withPrev })],
      },
    ])
    const r = rig(show, 0)
    r.engine.go()
    r.advance(1_000)
    r.engine.go()
    // No first frame yet: the bed was released and the with-previous cue started with the GO.
    expect(r.live()).toEqual(['v', 'with'])
    expect(r.instance('with')?.elapsedMs).toBe(0)
    const id = r.instance('v')?.instanceId as string
    r.advance(2_000)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000, positionMs: 500 })
    expect(r.instance('v')?.elapsedMs).toBe(2_000) // its start did not move
    r.advance(699)
    expect(r.live()).toEqual(['v', 'with'])
    r.advance(1)
    expect(r.live()).toEqual(['with'])
  })

  it('stop, release and Panic work before the first frame, and a late `started` is ignored', () => {
    for (const act of ['stop', 'release', 'stopAll', 'panic'] as const) {
      const show = makeShow([{ id: 's1', cues: [trimmed('v', { timing: { fadeOutMs: 300 } }), audio('next', { start: afterPrev })] }])
      const r = rig(show, 0)
      r.engine.go()
      const id = r.instance('v')?.instanceId as string
      r.advance(200)
      if (act === 'stop') r.engine.stop(id)
      else if (act === 'release') r.engine.release(id)
      else if (act === 'stopAll') r.engine.stopAll()
      else r.engine.panic()
      const sent = { stop: ['play', 'stop'], release: ['play', 'fade-out'], stopAll: ['play', 'fade-out'], panic: ['play'] }[act]
      expect(r.commandsFor(id), act).toEqual(sent)
      if (act === 'panic') expect(r.commands.at(-1), act).toEqual({ kind: 'stop-all' })
      // The fade the engine asked for runs on the show clock from the command, picture or not.
      r.advance(act === 'stopAll' ? show.settings.panicFadeMs : 300)
      expect(r.live().includes('v'), act).toBe(false)
      r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000, positionMs: 500 })
      r.advance(5_000)
      expect(r.live().includes('v'), act).toBe(false)
      expect(r.commandsFor(id), act).toEqual(sent)
      expect(r.engine.status().errors, act).toEqual([])
    }
  })

  it('a first frame that comes during a release does not stretch the release', () => {
    const show = makeShow([{ id: 's1', cues: [video('v', { media: clip(4_000), timing: { fadeOutMs: 1_000 } })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(200)
    r.engine.release(id)
    r.advance(100)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 4_000, positionMs: 0 })
    expect(r.instance('v')?.remainingMs).toBe(900)
    r.advance(900)
    expect(r.live()).toEqual([])
  })

  it('a video that never shows a frame is ended by the output window\'s error, and the chain carries on', () => {
    const show = makeShow([{ id: 's1', cues: [trimmed('v'), audio('next', { start: afterPrev })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(3_000)
    expect(r.live()).toEqual(['v']) // the engine does not guess: the output window reports it
    r.engine.handleMediaEvent({ kind: 'error', instanceId: id, message: 'Video did not show a frame within 3000 ms' })
    expect(r.live()).toEqual(['next'])
    expect(r.engine.status().errors).toEqual([expect.objectContaining({ instanceId: id, message: 'Video did not show a frame within 3000 ms' })])
  })

  it('a repeated `started` does not move the end; one for an instance that was restarted is ignored', () => {
    const show = makeShow([{ id: 's1', cues: [trimmed('v')] }])
    const r = rig(show, 0)
    r.engine.fire('v')
    const first = r.instance('v')?.instanceId as string
    r.advance(100)
    r.engine.fire('v') // restart: the first instance is cut
    const second = r.instance('v')?.instanceId as string
    expect(second).not.toBe(first)
    expect(r.commandsFor(first)).toEqual(['play', 'stop'])
    r.advance(100)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: first, durationMs: 2_000, positionMs: 500 }) // stale
    expect(r.instance('v')?.remainingMs).toBeNull()
    r.advance(300)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: second, durationMs: 2_000, positionMs: 500 })
    r.advance(300)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: second, durationMs: 2_000, positionMs: 500 })
    expect(r.instance('v')?.remainingMs).toBe(400)
    r.advance(400)
    expect(r.live()).toEqual([])
  })

  it('a late start seeks forward: only what is left of the region is counted, from the reported position', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a', { timing: { durationMs: 1_000 } }), trimmed('v', { start: afterPrev })] }])
    const r = rig(show, 0)
    r.engine.go()
    r.advance(1_300) // v started at 1000; the engine only got here at 1300
    const play = r.commands.find((c) => c.kind === 'play' && c.cue.id === 'v')
    expect(play).toMatchObject({ lateByMs: 300 })
    const id = r.instance('v')?.instanceId as string
    r.advance(200)
    // The output window sought 300 ms in (500 + 300) and a little more went by while it loaded.
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000, positionMs: 840 })
    expect(r.instance('v')?.remainingMs).toBe(360)
    r.advance(360)
    expect(r.live()).toEqual([])
  })

  it('a player that reports no position (the simulated one) is taken to have started at the late-start seek', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a', { timing: { durationMs: 1_000 } }), trimmed('v', { start: afterPrev })] }])
    const r = rig(show, 0)
    r.engine.go()
    r.advance(1_300)
    const id = r.instance('v')?.instanceId as string
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000 })
    expect(r.instance('v')?.remainingMs).toBe(400) // 700 - 300
    // Within the 50 ms threshold nothing is skipped.
    const r2 = rig(show, 0)
    r2.engine.go()
    r2.advance(1_040)
    const id2 = r2.instance('v')?.instanceId as string
    r2.engine.handleMediaEvent({ kind: 'started', instanceId: id2, durationMs: 2_000 })
    expect(r2.instance('v')?.remainingMs).toBe(700)
  })

  it('a position before the in point, or past the out point, never makes the cue longer than its region or negative', () => {
    const show = makeShow([{ id: 's1', cues: [trimmed('v'), audio('next', { start: afterPrev })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(100)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 2_000, positionMs: 0 })
    expect(r.instance('v')?.remainingMs).toBe(700)
    const r2 = rig(show, 0)
    r2.engine.go()
    const id2 = r2.instance('v')?.instanceId as string
    r2.advance(100)
    r2.engine.handleMediaEvent({ kind: 'started', instanceId: id2, durationMs: 2_000, positionMs: 1_900 })
    expect(r2.live()).toEqual(['next']) // nothing left to play
  })

  it('unprobed video: the reported length is adopted and counted from the first frame', () => {
    const show = makeShow([{ id: 's1', cues: [video('v', { media: clip(null), timing: { fadeOutMs: 1_000 } })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('v')?.instanceId as string
    r.advance(800)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 3_000, positionMs: 0 })
    expect(r.instance('v')?.remainingMs).toBe(3_000)
    r.advance(2_000)
    expect(r.instance('v')?.state).toBe('fading-out')
    r.advance(1_000)
    expect(r.live()).toEqual([])
  })

  it('looping video, holdLastFrame and images still have no natural end after their first frame', () => {
    const show = makeShow([
      {
        id: 's1',
        cues: [
          video('loop', { loop: true, layer: 1 }),
          video('held', { holdLastFrame: true, layer: 2, start: withPrev }),
          video('still', { media: { path: 'logo.png', kind: 'image', durationMs: null, width: 1, height: 1 }, layer: 3, start: withPrev }),
        ],
      },
    ])
    const r = rig(show, 0)
    r.engine.go()
    for (const i of r.engine.status().instances) r.engine.handleMediaEvent({ kind: 'started', instanceId: i.instanceId, durationMs: i.cueId === 'still' ? null : 10_000, positionMs: 0 })
    r.advance(60_000)
    expect(r.live()).toEqual(['loop', 'held', 'still'])
    expect(r.engine.status().instances.map((i) => i.remainingMs)).toEqual([null, null, null])
  })

  it('audio is unchanged: its natural end is on the show clock from its start, whenever `started` comes', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a', { media: { path: 'a.wav', kind: 'audio', durationMs: 700, width: null, height: null } })] }])
    const r = rig(show, 0)
    r.engine.go()
    const id = r.instance('a')?.instanceId as string
    expect(r.instance('a')?.remainingMs).toBe(700)
    r.advance(500)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: 700 })
    expect(r.instance('a')?.remainingMs).toBe(200)
    r.advance(200)
    expect(r.live()).toEqual([])
  })

  it('a layer-0 video replaced before its first frame stays held: a late first frame does not end it under the new one', () => {
    const show = makeShow([{ id: 's1', cues: [trimmed('A'), video('B', { timing: { fadeInMs: 2_000 } })] }])
    const r = rig(show, 0)
    r.engine.go()
    const a = r.instance('A')?.instanceId as string
    r.advance(300) // no frame yet, so A's 700 ms have not begun
    r.engine.fire('B')
    r.advance(100)
    r.engine.handleMediaEvent({ kind: 'started', instanceId: a, durationMs: 2_000, positionMs: 500 })
    r.advance(1_500) // A's 700 ms have long passed; B is still fading in
    expect(r.live()).toEqual(['A', 'B'])
    expect(r.commandsFor(a)).toEqual(['play'])
  })
})
