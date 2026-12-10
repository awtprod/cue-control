// Playlist cues in the engine (DESIGN.md 4.3 to 4.5): no natural end while looping, the player's
// `ended` when not, and the same release, fade-out and replacement rules as an audio cue.
import { describe, expect, it } from 'vitest'
import type { MediaCommand } from '../../../src/shared/engine'
import { afterPrev, audio, makeShow, playlist, rig } from './harness'

const plays = (cmds: MediaCommand[]) => cmds.filter((c): c is Extract<MediaCommand, { kind: 'play' }> => c.kind === 'play')

describe('playlist cues in the engine', () => {
  it('a looping playlist has no natural end: it runs until released, then fades over its own fade-out', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('walk-in', { timing: { fadeInMs: 1_000, fadeOutMs: 2_000 } }), audio('voice')] }]), 0)
    r.engine.go()
    const id = r.instance('walk-in')!.instanceId
    expect(plays(r.commands)[0]).toMatchObject({ instanceId: id, fadeInMs: 1_000, replaces: [] })
    expect(plays(r.commands)[0]?.cue.type).toBe('playlist')
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: null })
    r.advance(60 * 60_000)
    expect(r.instance('walk-in')).toMatchObject({ state: 'running', remainingMs: null })
    // Default release is next-go: the next GO fades it out over its own 2 s.
    r.engine.go()
    expect(r.instance('walk-in')?.state).toBe('fading-out')
    expect(r.commandsFor(id)).toEqual(['play', 'fade-out'])
    expect(r.commands.find((c) => c.kind === 'fade-out')).toMatchObject({ fadeOutMs: 2_000, curve: 's-curve' })
    r.advance(1_000)
    expect(r.instance('walk-in')?.level).toBeCloseTo(0.5, 6) // s-curve half way
    r.advance(1_000)
    expect(r.live()).toEqual(['voice'])
  })

  it('a playlist that does not loop ends on the player\'s `ended` (after its last track) and chains its follower', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('set', { loop: false }), audio('after', { start: afterPrev })] }]))
    r.engine.go()
    const id = r.instance('set')!.instanceId
    r.engine.handleMediaEvent({ kind: 'started', instanceId: id, durationMs: null })
    r.advance(30 * 60_000)
    expect(r.instance('set')).toMatchObject({ state: 'running', remainingMs: null })
    r.engine.handleMediaEvent({ kind: 'ended', instanceId: id })
    expect(r.live()).toEqual(['after'])
  })

  it('a durationMs wins: the playlist fades out by itself to end on time', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('p', { timing: { durationMs: 10_000, fadeOutMs: 2_000 } })] }]), 0)
    r.engine.go()
    const id = r.instance('p')!.instanceId
    r.advance(8_000)
    expect(r.instance('p')?.state).toBe('fading-out')
    expect(r.commandsFor(id)).toEqual(['play', 'fade-out'])
    r.advance(2_000)
    expect(r.live()).toEqual([])
  })

  it('a manual Fade out on a playlist programmed to cut still fades (750 ms), like an audio cue', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('p', { timing: { fadeOutMs: 0 } })] }]))
    r.engine.go()
    const id = r.instance('p')!.instanceId
    r.engine.release(id, true)
    expect(r.commands.find((c) => c.kind === 'fade-out')).toMatchObject({ instanceId: id, fadeOutMs: 750 })
    r.advance(750)
    expect(r.live()).toEqual([])
  })

  it('a scripted release of a playlist programmed to cut cuts (stop), like an audio cue', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('p', { timing: { fadeOutMs: 0 } })] }]))
    r.engine.go()
    const id = r.instance('p')!.instanceId
    r.engine.release(id)
    expect(r.commandsFor(id)).toEqual(['play', 'stop'])
    expect(r.live()).toEqual([])
  })

  it('shares the audio slot: a replaced playlist fades when an audio cue set to replaced starts, and the other way round', () => {
    const r = rig(
      makeShow([
        {
          id: 's1',
          cues: [
            playlist('pre', { release: { on: 'replaced' }, timing: { fadeOutMs: 1_000 } }),
            audio('track', { release: { on: 'replaced' }, timing: { fadeOutMs: 500 } }),
            playlist('interval', { release: { on: 'replaced' } }),
          ],
        },
      ]),
    )
    r.engine.go()
    r.advance(300) // past the GO debounce
    r.engine.go()
    expect(r.instance('pre')?.state).toBe('fading-out')
    expect(r.instance('track')?.state).toBe('running')
    r.advance(300)
    r.engine.go()
    expect(r.instance('track')?.state).toBe('fading-out')
    r.advance(700)
    expect(r.live()).toEqual(['interval'])
  })

  it('a playlist with no folder fails when it starts and its follower chains', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('p', { folder: null }), audio('next', { start: afterPrev })] }]))
    r.engine.go()
    expect(r.engine.status().errors.map((e) => e.message)).toEqual(['No folder chosen'])
    expect(r.live()).toEqual(['next'])
    expect(plays(r.commands).map((c) => c.cue.id)).toEqual(['next'])
  })

  it('skip goes to the player only while the playlist plays, never once it is fading out', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('p', { timing: { fadeOutMs: 3_000, preWaitMs: 500 } }), audio('a')] }]))
    r.engine.fire('p')
    const id = r.instance('p')!.instanceId
    r.engine.skip(id) // still in its pre-wait
    r.advance(500)
    r.engine.skip(id)
    expect(r.commandsFor(id)).toEqual(['play', 'skip'])
    r.engine.release(id)
    r.engine.skip(id)
    expect(r.commandsFor(id)).toEqual(['play', 'skip', 'fade-out'])
    r.engine.fire('a')
    r.engine.skip(r.instance('a')!.instanceId) // not a playlist
    expect(r.commands.filter((c) => c.kind === 'skip')).toHaveLength(1)
  })

  it('reports the player\'s current track in its status', () => {
    const r = rig(makeShow([{ id: 's1', cues: [playlist('p'), audio('a')] }]))
    r.engine.go()
    const id = r.instance('p')!.instanceId
    expect(r.instance('p')?.track).toBeNull()
    r.engine.handleMediaEvent({ kind: 'track', instanceId: id, index: 2, count: 12, name: '03 Overture.mp3' })
    expect(r.instance('p')?.track).toEqual({ name: '03 Overture.mp3', number: 3, count: 12 })
    r.engine.fire('a')
    expect(r.instance('a')).not.toHaveProperty('track')
    // A track event for an audio cue changes nothing.
    r.engine.handleMediaEvent({ kind: 'track', instanceId: r.instance('a')!.instanceId, index: 0, count: 1, name: 'x' })
    expect(r.instance('a')).not.toHaveProperty('track')
  })
})
