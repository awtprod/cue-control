import { describe, expect, it } from 'vitest'
import type { MidiCommand } from '../../../src/shared/engine'
import { afterPrev, audio, makeShow, midi, rig, withPrev, type Rig } from './harness'

const PORT = 'Lights In'

function midiShow(cues: Parameters<typeof makeShow>[0][number]['cues'], port: string | null = PORT) {
  const show = makeShow([{ id: 's1', cues }])
  show.settings.midiOutputName = port
  return show
}

/** The MIDI sent so far as "port:hex hex hex" strings, then forgotten. */
function sent(r: Rig): string[] {
  const out = r.midi.map((c: MidiCommand) => `${c.port}:${c.bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`)
  r.midi.length = 0
  return out
}

const note = (n: number, channel = 1, velocity = 127) => ({ kind: 'note' as const, channel, note: n, velocity })

describe('MIDI cues (4.7)', () => {
  it('a note cue sends note-on when it starts and velocity 0 when it is released', () => {
    const r = rig(midiShow([midi('wash', { message: note(36), release: { on: 'none' } })]))
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 24 7f`])
    expect(r.instance('wash')?.state).toBe('running')
    expect(r.instance('wash')?.remainingMs).toBeNull()
    r.engine.release(r.instance('wash')?.instanceId ?? '')
    expect(sent(r)).toEqual([`${PORT}:90 24 00`])
    expect(r.live()).toEqual([])
  })

  it('pre-wait applies: nothing is sent until the cue starts', () => {
    const r = rig(midiShow([midi('wash', { message: note(5), timing: { preWaitMs: 1_000 } })]))
    r.engine.go()
    r.advance(999)
    expect(sent(r)).toEqual([])
    r.advance(1)
    expect(sent(r)).toEqual([`${PORT}:90 05 7f`])
  })

  it('fades are ignored: a release with a fade-out ends the note at once', () => {
    const r = rig(midiShow([midi('wash', { message: note(5), release: { on: 'next-go' }, timing: { fadeInMs: 3_000, fadeOutMs: 3_000 } }), midi('cc', { message: { kind: 'control-change', channel: 2, controller: 7, value: 100 } })]))
    r.engine.go()
    expect(r.instance('wash')?.state).toBe('running')
    expect(r.instance('wash')?.level).toBe(1)
    sent(r)
    r.advance(500)
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 05 00`, `${PORT}:b1 07 64`])
    expect(r.live()).toEqual([])
  })

  it('a duration ends a held note (and sends its off)', () => {
    const r = rig(midiShow([midi('wash', { message: note(5), timing: { durationMs: 2_000 } })]))
    r.engine.go()
    sent(r)
    expect(r.instance('wash')?.remainingMs).toBe(2_000)
    r.advance(1_999)
    expect(sent(r)).toEqual([])
    r.advance(1)
    expect(sent(r)).toEqual([`${PORT}:90 05 00`])
    expect(r.live()).toEqual([])
  })

  it('control change and program change send once and finish at once; so does a note without off-at-end', () => {
    const r = rig(
      midiShow([
        midi('cc', { message: { kind: 'control-change', channel: 3, controller: 1, value: 0 } }),
        midi('pc', { start: withPrev, message: { kind: 'program-change', channel: 16, program: 127 } }),
        midi('tap', { start: withPrev, message: note(10, 1, 1), offAtEnd: false }),
        audio('after', { start: afterPrev }),
      ]),
    )
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:b2 01 00`, `${PORT}:cf 7f`, `${PORT}:90 0a 01`])
    // the one-shot finished at once, so its after-previous follower started
    expect(r.live()).toEqual(['after'])
    r.engine.stopAll()
    expect(sent(r)).toEqual([])
  })

  it('a one-shot with a duration of its own lives for it, then finishes without sending anything', () => {
    const r = rig(midiShow([midi('cc', { message: { kind: 'control-change', channel: 1, controller: 1, value: 9 }, timing: { durationMs: 1_000 } }), audio('after', { start: afterPrev })]))
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:b0 01 09`])
    expect(r.live()).toEqual(['cc'])
    r.advance(1_000)
    expect(sent(r)).toEqual([])
    expect(r.live()).toEqual(['after'])
  })

  it('replaced: a new MIDI cue on the same port and channel ends the old one, note-off BEFORE the new note-on', () => {
    const r = rig(midiShow([midi('red', { message: note(1) }), midi('blue', { message: note(2) })]))
    r.engine.go()
    r.advance(300) // past the GO debounce
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 01 7f`, `${PORT}:90 01 00`, `${PORT}:90 02 7f`])
    expect(r.live()).toEqual(['blue'])
  })

  it('replaced: the slot is port + channel; other channels and other ports are left alone', () => {
    const show = midiShow([
      midi('ch1', { message: note(1, 1) }),
      midi('ch2', { message: note(1, 2) }),
      midi('other-port', { message: note(3, 1), outputName: 'Other' }),
      midi('ch1-again', { message: note(4, 1) }),
    ])
    const r = rig(show)
    for (let i = 0; i < 3; i++) {
      r.engine.go()
      r.advance(300)
    }
    expect(r.live()).toEqual(['ch1', 'ch2', 'other-port'])
    sent(r)
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 01 00`, `${PORT}:90 04 7f`])
    expect(r.live()).toEqual(['ch2', 'other-port', 'ch1-again'])
  })

  it('replaced: a control change on the slot ends a held note too', () => {
    const r = rig(midiShow([midi('wash', { message: note(1) }), midi('cc', { message: { kind: 'control-change', channel: 1, controller: 20, value: 127 } })]))
    r.engine.go()
    r.advance(300)
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 01 7f`, `${PORT}:90 01 00`, `${PORT}:b0 14 7f`])
    expect(r.live()).toEqual([])
  })

  it('cues of one GO never replace each other', () => {
    const r = rig(midiShow([midi('a', { message: note(1) }), midi('b', { start: withPrev, message: note(2) })]))
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 01 7f`, `${PORT}:90 02 7f`])
    expect(r.live()).toEqual(['a', 'b'])
  })

  it('a cue with release none is not replaced', () => {
    const r = rig(midiShow([midi('a', { message: note(1), release: { on: 'none' } }), midi('b', { message: note(2) })]))
    r.engine.go()
    r.advance(300) // past the GO debounce
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 01 7f`, `${PORT}:90 02 7f`])
    expect(r.live()).toEqual(['a', 'b'])
  })

  it('stopAll turns every held note off at once (no panic fade for MIDI)', () => {
    const r = rig(midiShow([midi('a', { message: note(1), release: { on: 'none' } }), midi('b', { start: withPrev, message: note(2, 5), release: { on: 'none' } }), audio('bed', { start: withPrev })]))
    r.engine.go()
    sent(r)
    r.engine.stopAll()
    expect(sent(r)).toEqual([`${PORT}:90 01 00`, `${PORT}:94 02 00`])
    expect(r.live()).toEqual(['bed'])
  })

  it('panic turns every held note off', () => {
    const r = rig(midiShow([midi('a', { message: note(1), release: { on: 'none' } }), midi('b', { start: withPrev, message: note(2), outputName: 'Other', release: { on: 'none' } })]))
    r.engine.go()
    sent(r)
    r.engine.panic()
    expect(sent(r)).toEqual([`${PORT}:90 01 00`, 'Other:90 02 00'])
    expect(r.live()).toEqual([])
    r.engine.stopAll()
    expect(sent(r)).toEqual([])
  })

  it('stop and the other release rules end a held note with its off', () => {
    const r = rig(midiShow([midi('a', { message: note(1), release: { on: 'none' } })]))
    r.engine.go()
    sent(r)
    r.engine.stop(r.instance('a')?.instanceId ?? '')
    expect(sent(r)).toEqual([`${PORT}:90 01 00`])
  })

  it('a stop during the pre-wait sends nothing at all', () => {
    const r = rig(midiShow([midi('a', { message: note(1), timing: { preWaitMs: 1_000 } })]))
    r.engine.go()
    r.engine.stop(r.instance('a')?.instanceId ?? '')
    r.advance(2_000)
    expect(sent(r)).toEqual([])
  })

  it('re-firing a held note restarts it: off, then on again', () => {
    const r = rig(midiShow([midi('a', { message: note(9), release: { on: 'none' } })]))
    r.engine.fire('a')
    r.engine.fire('a')
    expect(sent(r)).toEqual([`${PORT}:90 09 7f`, `${PORT}:90 09 00`, `${PORT}:90 09 7f`])
    expect(r.live()).toEqual(['a'])
  })

  it('two live cues holding the same note: the off goes out only when the last one ends', () => {
    const r = rig(midiShow([midi('a', { message: note(9), release: { on: 'none' } }), midi('b', { message: note(9), release: { on: 'none' } })]))
    r.engine.go()
    r.advance(300) // past the GO debounce
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 09 7f`, `${PORT}:90 09 7f`])
    r.engine.release(r.instance('a')?.instanceId ?? '')
    expect(sent(r)).toEqual([])
    r.engine.release(r.instance('b')?.instanceId ?? '')
    expect(sent(r)).toEqual([`${PORT}:90 09 00`])
  })

  it('the port is fixed when the cue starts: changing the show default later does not move its off', () => {
    const show = midiShow([midi('a', { message: note(1), release: { on: 'none' } })])
    const r = rig(show)
    r.engine.go()
    r.engine.setShow({ ...show, settings: { ...show.settings, midiOutputName: 'Elsewhere' } })
    r.engine.stopAll()
    expect(sent(r)).toEqual([`${PORT}:90 01 7f`, `${PORT}:90 01 00`])
  })

  it('the cue\'s own output wins over the show default', () => {
    const r = rig(midiShow([midi('a', { message: note(1), outputName: 'Loop' })]))
    r.engine.go()
    expect(sent(r)).toEqual(['Loop:90 01 7f'])
  })

  it('with no output chosen the cue fails at once and its follower chains, like a media cue with no file', () => {
    const r = rig(midiShow([midi('a', { message: note(1) }), audio('after', { start: afterPrev })], null))
    r.engine.go()
    expect(sent(r)).toEqual([])
    expect(r.engine.status().errors.map((e) => e.message)).toEqual(['No MIDI output chosen'])
    expect(r.live()).toEqual(['after'])
  })

  it('an after-previous follower of a held note starts when the note ends', () => {
    const r = rig(midiShow([midi('a', { message: note(1), timing: { durationMs: 500 } }), midi('b', { start: afterPrev, message: note(2), outputName: 'Other' })]))
    r.engine.go()
    r.advance(500)
    expect(sent(r)).toEqual([`${PORT}:90 01 7f`, `${PORT}:90 01 00`, 'Other:90 02 7f'])
  })

  it('scene-change releases a held note when another scene\'s cue starts', () => {
    const show = makeShow([
      { id: 's1', cues: [midi('a', { message: note(1), release: { on: 'scene-change' } })] },
      { id: 's2', cues: [audio('next')] },
    ])
    show.settings.midiOutputName = PORT
    const r = rig(show)
    r.engine.go()
    r.advance(300) // past the GO debounce
    r.engine.go()
    expect(sent(r)).toEqual([`${PORT}:90 01 7f`, `${PORT}:90 01 00`])
  })

  it('media events never touch a MIDI instance', () => {
    const r = rig(midiShow([midi('a', { message: note(1) })]))
    r.engine.go()
    const id = r.instance('a')?.instanceId ?? ''
    r.engine.handleMediaEvent({ kind: 'ended', instanceId: id })
    r.engine.handleMediaEvent({ kind: 'error', instanceId: id, message: 'x' })
    expect(r.live()).toEqual(['a'])
  })

  it('a message that did not reach its port fails a live cue like a media error: reported, finished, followers chain', () => {
    const r = rig(midiShow([midi('wash', { message: note(1) }), audio('after', { start: afterPrev })]))
    r.engine.go()
    sent(r)
    const id = r.instance('wash')?.instanceId ?? ''
    r.engine.midiProblem(id, 'MIDI output "Lights In" is not connected: the message was not sent.', 'error')
    expect(r.engine.status().errors).toEqual([expect.objectContaining({ instanceId: id, cueId: 'wash', message: 'MIDI output "Lights In" is not connected: the message was not sent.' })])
    expect(r.engine.status().errors[0]?.warning).toBeUndefined()
    expect(r.live()).toEqual(['after'])
    expect(sent(r)).toEqual([`${PORT}:90 01 00`]) // its off still goes out (the host drops it: the note never went on)
  })

  it('a failure reported after a cue finished (a one-shot, a lost note-off) still shows, once, under its cue', () => {
    const r = rig(midiShow([midi('cc', { message: { kind: 'control-change', channel: 1, controller: 1, value: 1 } })]))
    r.engine.go()
    expect(r.live()).toEqual([])
    const id = r.midi[0]?.instanceId ?? ''
    r.engine.midiProblem(id, 'not sent', 'error')
    r.engine.midiProblem(id, 'not sent', 'error')
    r.engine.midiProblem('inst-unknown', 'not sent', 'error')
    expect(r.engine.status().errors).toEqual([expect.objectContaining({ instanceId: id, cueId: 'cc', name: 'cc', sceneId: 's1', message: 'not sent' })])
  })

  it('a warning leaves a live cue running', () => {
    const r = rig(midiShow([midi('wash', { message: note(1) })]))
    r.engine.go()
    const id = r.instance('wash')?.instanceId ?? ''
    r.engine.midiProblem(id, 'restarted', 'warning')
    expect(r.live()).toEqual(['wash'])
    expect(r.engine.status().errors).toEqual([expect.objectContaining({ instanceId: id, message: 'restarted', warning: true })])
  })

  it('a cue held through hundreds of later MIDI cues still names itself in a failure reported as it ends', () => {
    const many = Array.from({ length: 300 }, (_, i) => midi(`cc-${i}`, { message: { kind: 'control-change', channel: 2, controller: 1, value: i % 128 } }))
    const r = rig(midiShow([midi('wash', { message: note(1), release: { on: 'none' } }), ...many]))
    r.engine.fire('wash')
    const id = r.instance('wash')?.instanceId ?? ''
    for (const c of many) r.engine.fire(c.id)
    r.engine.stop(id)
    r.engine.midiProblem(id, 'off not delivered', 'error')
    expect(r.engine.status().errors).toEqual([expect.objectContaining({ instanceId: id, cueId: 'wash', message: 'off not delivered' })])
  })
})

