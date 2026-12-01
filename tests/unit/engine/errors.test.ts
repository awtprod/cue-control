import { describe, expect, it } from 'vitest'
import { createEngine } from '../../../src/main/engine'
import { afterPrev, audio, makeShow, rig, video } from './harness'

describe('errors never wedge the cue list (section 5)', () => {
  it('a media error finishes the instance, surfaces in status, and followers still chain', () => {
    const show = makeShow([{ id: 's1', cues: [video('broken'), audio('next', { start: afterPrev })] }])
    const r = rig(show)
    r.engine.go()
    const id = r.instance('broken')?.instanceId as string
    r.engine.handleMediaEvent({ kind: 'error', instanceId: id, message: 'decode failed' })
    const status = r.engine.status()
    expect(status.instances.map((i) => i.cueId)).toEqual(['next'])
    expect(status.errors).toEqual([expect.objectContaining({ instanceId: id, cueId: 'broken', message: 'decode failed' })])
  })

  it('a media warning surfaces in status once and leaves the instance running (audit finding 9)', () => {
    const show = makeShow([{ id: 's1', cues: [video('picture'), audio('next', { start: afterPrev })] }])
    const r = rig(show)
    r.engine.go()
    const id = r.instance('picture')?.instanceId as string
    const before = r.changes
    r.engine.handleMediaEvent({ kind: 'warning', instanceId: id, message: 'No working audio output' })
    r.engine.handleMediaEvent({ kind: 'warning', instanceId: id, message: 'No working audio output' })
    const status = r.engine.status()
    expect(status.instances.map((i) => i.cueId)).toEqual(['picture'])
    expect(status.errors).toEqual([expect.objectContaining({ instanceId: id, cueId: 'picture', message: 'No working audio output', warning: true })])
    expect(r.changes).toBeGreaterThan(before)
    expect(r.commandsFor(id)).toEqual(['play'])
    // A real failure afterwards is still a failure, and is not marked as a warning.
    r.engine.handleMediaEvent({ kind: 'error', instanceId: id, message: 'decode failed' })
    expect(r.engine.status().errors.map((e) => e.warning ?? false)).toEqual([true, false])
    expect(r.live()).toEqual(['next'])
    // Warnings for instances that are gone are ignored like any stale event.
    r.engine.handleMediaEvent({ kind: 'warning', instanceId: id, message: 'late' })
    expect(r.engine.status().errors).toHaveLength(2)
  })

  it('a cue with no media file fails instead of hanging, and the chain carries on', () => {
    const show = makeShow([{ id: 's1', cues: [audio('empty', { media: null }), audio('next', { start: afterPrev })] }])
    const r = rig(show)
    r.engine.go()
    expect(r.live()).toEqual(['next'])
    expect(r.engine.status().errors[0]?.message).toBe('No media file')
    expect(r.commands.some((c) => c.kind === 'play' && c.cue.id === 'empty')).toBe(false)
  })

  it('stale media events for finished instances are ignored', () => {
    const show = makeShow([{ id: 's1', cues: [audio('a'), audio('b')] }])
    const r = rig(show)
    r.engine.fire('a')
    const id = r.instance('a')?.instanceId as string
    r.engine.stop(id)
    r.engine.fire('b')
    r.engine.handleMediaEvent({ kind: 'error', instanceId: id, message: 'late' })
    r.engine.handleMediaEvent({ kind: 'ended', instanceId: id })
    expect(r.live()).toEqual(['b'])
    expect(r.engine.status().errors).toEqual([])
  })

  it('a listener that throws is logged and does not stop the engine', () => {
    let now = 0
    const logs: string[] = []
    const show = makeShow([{ id: 's1', cues: [audio('a', { media: { path: 'a.wav', kind: 'audio', durationMs: 100, width: null, height: null } }), audio('b', { start: afterPrev })] }])
    const engine = createEngine(show, {
      clock: () => now,
      onMediaCommand: () => {
        throw new Error('player exploded')
      },
      log: (level, m) => logs.push(`${level} ${m}`),
    })
    engine.go()
    now = 100
    engine.tick(now)
    expect(engine.status().instances.map((i) => i.cueId)).toEqual(['b'])
    expect(logs.some((l) => l.startsWith('error onMediaCommand listener threw'))).toBe(true)
  })

  it('a listener may call back into the engine without corrupting it', () => {
    let now = 0
    const show = makeShow([{ id: 's1', cues: [audio('a')] }])
    const engine = createEngine(show, {
      clock: () => now,
      onMediaCommand: (c) => {
        if (c.kind === 'play') engine.handleMediaEvent({ kind: 'error', instanceId: c.instanceId, message: 'sync failure' })
      },
    })
    engine.go()
    expect(engine.status().instances).toEqual([])
    expect(engine.status().errors.map((e) => e.message)).toEqual(['sync failure'])
    now = 10
    engine.tick(now)
  })
})
