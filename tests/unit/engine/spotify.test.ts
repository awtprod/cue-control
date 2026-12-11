import { describe, expect, it } from 'vitest'
import type { SpotifyCommand } from '../../../src/shared/engine'
import { afterPrev, audio, makeShow, rig, spotify, withPrev, type Rig } from './harness'

/** The Spotify commands so far, short form, then forgotten. */
function sent(r: Rig): string[] {
  const out = r.spotify.map((c: SpotifyCommand) => {
    switch (c.kind) {
      case 'start':
        return `start ${c.cue.id} in=${c.fadeInMs}${c.takesOver.length ? ` over=${c.takesOver.map((id) => cueOf(r, id)).join(',')}` : ''}`
      case 'fade-out':
        return `fade-out ${cueOf(r, c.instanceId)} ${c.fadeOutMs}`
      case 'stop':
        return `stop ${cueOf(r, c.instanceId)}`
      case 'stop-all':
        return 'stop-all'
    }
  })
  r.spotify.length = 0
  return out
}

const ids = new Map<string, string>()
function cueOf(r: Rig, instanceId: string): string {
  for (const i of r.engine.status().instances) ids.set(i.instanceId, i.cueId)
  return ids.get(instanceId) ?? instanceId
}

function track(r: Rig): void {
  for (const i of r.engine.status().instances) ids.set(i.instanceId, i.cueId)
}

describe('Spotify cues (4.9)', () => {
  it('starts after its pre-wait, has no natural end, fades out at the next GO and then ends', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre', { timing: { preWaitMs: 500, fadeInMs: 2_000, fadeOutMs: 4_000 } }), audio('a1')] }]))
    r.engine.go()
    expect(sent(r)).toEqual([])
    r.advance(500)
    track(r)
    expect(sent(r)).toEqual(['start pre in=2000'])
    expect(r.instance('pre')?.state).toBe('fading-in')
    r.advance(2_000)
    expect(r.instance('pre')?.state).toBe('running')
    expect(r.instance('pre')?.remainingMs).toBeNull()
    r.advance(60_000)
    expect(r.live()).toEqual(['pre']) // plays on (repeat) until released
    r.engine.go() // release next-go is the default
    expect(sent(r)).toEqual(['fade-out pre 4000'])
    expect(r.instance('pre')?.state).toBe('fading-out')
    r.advance(3_999)
    expect(r.live()).toContain('pre')
    r.advance(1)
    expect(r.live()).not.toContain('pre')
    expect(sent(r)).toEqual([]) // the controller pauses after its own fade: no extra stop
  })

  it('a release during the fade-in starts the fade-out from where it is (one command, never a fight)', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre', { timing: { fadeInMs: 4_000, fadeOutMs: 2_000 } })] }]))
    r.engine.go()
    track(r)
    sent(r)
    r.advance(1_000)
    r.engine.release(r.instance('pre')?.instanceId ?? '')
    expect(sent(r)).toEqual(['fade-out pre 2000'])
    expect(r.instance('pre')?.level).toBeCloseTo(0.25, 5)
  })

  it('a cut sends stop; a fade-out of 0 is a stop too', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre', { timing: { fadeOutMs: 0 } })] }]))
    r.engine.go()
    track(r)
    sent(r)
    r.advance(1_000)
    r.engine.go()
    expect(sent(r)).toEqual(['stop pre'])
    expect(r.live()).toEqual([])
  })

  it('a second Spotify cue takes the first over: no pause for the old one, whatever its release rule', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('one', { release: { on: 'none' } }), spotify('two', { release: { on: 'none' }, timing: { fadeInMs: 1_000 } })] }]))
    r.engine.go()
    track(r)
    sent(r)
    r.advance(1_000)
    r.engine.go()
    track(r)
    expect(sent(r)).toEqual(['start two in=1000 over=one'])
    expect(r.live()).toEqual(['two'])
  })

  it('takes over a cue that is fading out (the GO that releases it starts the next one)', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('one', { timing: { fadeOutMs: 5_000 } }), spotify('two')] }]))
    r.engine.go()
    track(r)
    sent(r)
    r.advance(1_000)
    r.engine.go()
    track(r)
    expect(sent(r)).toEqual(['fade-out one 5000', 'start two in=0 over=one'])
    expect(r.live()).toEqual(['two'])
  })

  it('restarting a playing cue keeps it playing until the new instance starts and takes over', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre', { release: { on: 'none' }, timing: { preWaitMs: 1_000 } })] }]))
    r.engine.fire('pre')
    r.advance(1_000)
    track(r)
    sent(r)
    r.engine.fire('pre')
    expect(sent(r)).toEqual([]) // no stop: the old one plays on through the pre-wait
    expect(r.live()).toEqual(['pre', 'pre'])
    r.advance(1_000)
    expect(sent(r)).toEqual(['start pre in=0 over=pre'])
    expect(r.live()).toEqual(['pre'])
  })

  it('a reported error fails the live cue (it ends, its follower chains, the stop goes to the controller)', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre'), audio('after', { start: afterPrev })] }]))
    r.engine.go()
    track(r)
    sent(r)
    const id = r.instance('pre')?.instanceId ?? ''
    r.engine.spotifyProblem(id, 'Spotify Premium is required to control playback from Cue Control.', 'error')
    expect(r.live()).toEqual(['after'])
    expect(sent(r)).toEqual(['stop pre'])
    const err = r.engine.status().errors.at(-1)
    expect(err).toMatchObject({ cueId: 'pre', message: 'Spotify Premium is required to control playback from Cue Control.' })
    expect(err?.warning).toBeUndefined()
  })

  it('a warning only reports; a problem after the cue finished still names it; other cue types ignore it', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre', { timing: { fadeOutMs: 0 } }), audio('a1', { start: withPrev })] }]))
    r.engine.go()
    const pre = r.instance('pre')?.instanceId ?? ''
    const a1 = r.instance('a1')?.instanceId ?? ''
    r.engine.spotifyProblem(pre, 'no volume control', 'warning')
    expect(r.live()).toEqual(['pre', 'a1'])
    expect(r.engine.status().errors.at(-1)).toMatchObject({ cueId: 'pre', warning: true })
    r.engine.spotifyProblem(a1, 'not mine', 'error')
    expect(r.live()).toContain('a1')
    r.advance(1_000)
    r.engine.go()
    expect(r.live()).not.toContain('pre')
    r.engine.spotifyProblem(pre, 'Spotify did not pause: Cannot reach Spotify', 'error')
    expect(r.engine.status().errors.at(-1)).toMatchObject({ cueId: 'pre', message: 'Spotify did not pause: Cannot reach Spotify' })
  })

  it('stop all fades a Spotify cue over the panic time; panic tells the controller to pause at once', () => {
    const show = makeShow([{ id: 's1', cues: [spotify('pre', { timing: { fadeOutMs: 10_000 } })] }])
    show.settings.panicFadeMs = 1_500
    const r = rig(show)
    r.engine.go()
    track(r)
    sent(r)
    r.engine.stopAll()
    expect(sent(r)).toEqual(['fade-out pre 1500'])
    r.advance(1_500)
    expect(r.live()).toEqual([])
    r.engine.go()
    r.engine.panic()
    expect(sent(r).at(-1)).toBe('stop-all')
    expect(r.live()).toEqual([])
  })

  it('stop all with no Spotify cue live tells the controller to pause what it may still track', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre', { timing: { fadeOutMs: 1_000 } })] }]))
    r.engine.go()
    track(r)
    r.engine.release(r.instance('pre')?.instanceId as string) // it fades out and ends
    r.advance(1_000)
    expect(r.live()).toEqual([])
    sent(r)
    // Its pause failed (the controller still tracks the music): stop all must reach the controller.
    r.engine.stopAll()
    expect(sent(r)).toEqual(['stop-all'])
  })

  it('a fixed duration ends it with its fade-out timed to finish at the end', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre', { release: { on: 'none' }, timing: { durationMs: 10_000, fadeOutMs: 2_000 } })] }]))
    r.engine.go()
    track(r)
    sent(r)
    r.advance(7_999)
    expect(sent(r)).toEqual([])
    r.advance(1)
    expect(sent(r)).toEqual(['fade-out pre 2000'])
    r.advance(2_000)
    expect(r.live()).toEqual([])
  })

  it('never sends Spotify cues to the media players', () => {
    const r = rig(makeShow([{ id: 's1', cues: [spotify('pre')] }]))
    r.engine.go()
    r.engine.go()
    expect(r.commands.filter((c) => c.kind !== 'preload')).toEqual([])
  })
})
