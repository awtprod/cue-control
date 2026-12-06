import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createMidiCue, createShow } from '../../../src/shared/defaults'
import { parseShow, parseShowJson, serializeShow } from '../../../src/shared/load'
import { describeMidiMessage, holdsNote, midiBytes, midiPortOf, midiSlot, noteName } from '../../../src/shared/midi'
import { findProblems } from '../../../src/shared/problems'
import type { MidiCue, Show } from '../../../src/shared/schema'

function withCues(...cues: MidiCue[]): Show {
  const show = createShow('MIDI')
  show.scenes[0]!.cues.push(...cues)
  return show
}

/** A MIDI cue as a hand-written file might hold it: only what is required. */
function rawCue(message: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id: 'm1', type: 'midi', start: { trigger: 'go' }, timing: {}, release: { on: 'replaced' }, message, ...extra }
}

describe('MIDI cues in the show model (section 3)', () => {
  it('a new MIDI cue has the documented defaults and round-trips unchanged', () => {
    const cue = createMidiCue()
    expect(cue.release).toEqual({ on: 'replaced' })
    expect([cue.timing.fadeInMs, cue.timing.fadeOutMs, cue.timing.durationMs]).toEqual([0, 0, null])
    expect(cue.message).toEqual({ kind: 'note', channel: 1, note: 1, velocity: 127 })
    expect(cue.message.kind === 'note' && cue.message.channel === 1 && cue.message.note === 0).toBe(false) // channel 1 note 0 is avoided
    expect([cue.offAtEnd, cue.outputName]).toEqual([true, null])
    const show = withCues(cue)
    show.settings.midiOutputName = 'Lights In'
    expect(parseShow(JSON.parse(serializeShow(show)))).toEqual(show)
  })

  it('a hand-written MIDI cue gets its defaults: velocity 127, off at end, the show output', () => {
    const show = parseShow({ version: 1, id: 's', scenes: [{ id: 'sc', cues: [rawCue({ kind: 'note', channel: 2, note: 40 })] }] })
    const cue = show.scenes[0]!.cues[0]
    expect(cue?.type === 'midi' && [cue.message, cue.offAtEnd, cue.outputName]).toEqual([{ kind: 'note', channel: 2, note: 40, velocity: 127 }, true, null])
  })

  it('clamps and rounds every MIDI number on load', () => {
    const show = parseShow({
      version: 1,
      id: 's',
      scenes: [
        {
          id: 'sc',
          cues: [
            rawCue({ kind: 'note', channel: 0, note: 200, velocity: 0 }, { id: 'a' }),
            rawCue({ kind: 'control-change', channel: 17.4, controller: -3, value: 127.6 }, { id: 'b' }),
            rawCue({ kind: 'program-change', channel: 3.5, program: 128 }, { id: 'c' }),
          ],
        },
      ],
    })
    expect(show.scenes[0]!.cues.map((c) => (c.type === 'midi' ? c.message : null))).toEqual([
      { kind: 'note', channel: 1, note: 127, velocity: 1 },
      { kind: 'control-change', channel: 16, controller: 0, value: 127 },
      { kind: 'program-change', channel: 4, program: 127 },
    ])
  })

  it('refuses an unknown message kind or an empty port name, like other bad fields', () => {
    expect(() => parseShow({ version: 1, id: 's', scenes: [{ id: 'sc', cues: [rawCue({ kind: 'sysex', channel: 1 })] }] })).toThrow(/not valid/)
    expect(() => parseShow({ version: 1, id: 's', scenes: [{ id: 'sc', cues: [rawCue({ kind: 'note', channel: 1, note: 1 }, { outputName: '' })] }] })).toThrow(/not valid/)
  })

  it('old show files (no MIDI anywhere) load unchanged, with no MIDI output chosen', () => {
    const text = readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8')
    const old = JSON.parse(text) as { settings: Record<string, unknown> }
    delete old.settings['midiOutputName']
    const show = parseShow(old)
    expect(show.settings.midiOutputName).toBeNull()
    expect(serializeShow(show)).toBe(text)
    // and a file with only some settings
    expect(parseShow({ version: 1, id: 'x', settings: { goDebounceMs: 100 } }).settings.midiOutputName).toBeNull()
  })

  it('keeps the show default and per-cue override through save and load', () => {
    const show = withCues(createMidiCue({ id: 'a', outputName: 'Loop A' }))
    show.settings.midiOutputName = 'USB MIDI 1'
    const back = parseShowJson(serializeShow(show))
    expect(back.settings.midiOutputName).toBe('USB MIDI 1')
    const cue = back.scenes[0]!.cues[0]
    expect(cue?.type === 'midi' && cue.outputName).toBe('Loop A')
  })
})

describe('MIDI bytes and ports', () => {
  it('encodes notes, control changes and program changes; a note off is the same note with velocity 0', () => {
    expect(midiBytes({ kind: 'note', channel: 1, note: 60, velocity: 100 })).toEqual([0x90, 60, 100])
    expect(midiBytes({ kind: 'note', channel: 16, note: 60, velocity: 100 }, true)).toEqual([0x9f, 60, 0])
    expect(midiBytes({ kind: 'control-change', channel: 2, controller: 7, value: 0 })).toEqual([0xb1, 7, 0])
    expect(midiBytes({ kind: 'program-change', channel: 10, program: 5 })).toEqual([0xc9, 5])
    expect(midiBytes({ kind: 'control-change', channel: 2, controller: 7, value: 0 }, true)).toBeNull()
    expect(midiBytes({ kind: 'program-change', channel: 1, program: 0 }, true)).toBeNull()
  })

  it('a cue holds its note only for a note with off at end', () => {
    expect(holdsNote(createMidiCue())).toBe(true)
    expect(holdsNote(createMidiCue({ offAtEnd: false }))).toBe(false)
    expect(holdsNote(createMidiCue({ message: { kind: 'control-change', channel: 1, controller: 1, value: 1 } }))).toBe(false)
  })

  it('the cue output wins over the show output; the slot is port and channel', () => {
    expect(midiPortOf(createMidiCue(), { midiOutputName: 'Show' })).toBe('Show')
    expect(midiPortOf(createMidiCue({ outputName: 'Own' }), { midiOutputName: 'Show' })).toBe('Own')
    expect(midiPortOf(createMidiCue(), { midiOutputName: null })).toBeNull()
    expect(midiSlot('A', 1)).toBe(midiSlot('A', 1))
    expect(midiSlot('A', 1)).not.toBe(midiSlot('A', 2))
    expect(midiSlot('A', 1)).not.toBe(midiSlot('B', 1))
  })

  it('names notes the way lighting software shows them', () => {
    expect([noteName(60), noteName(0), noteName(127), noteName(37)]).toEqual(['C4', 'C-1', 'G9', 'C#2'])
    expect(describeMidiMessage({ kind: 'note', channel: 1, note: 36, velocity: 127 })).toBe('Note 36 (C2) ch 1')
  })
})

describe('MIDI problems', () => {
  it('a MIDI cue with no output at all is an error', () => {
    const show = withCues(createMidiCue({ id: 'a' }))
    expect(findProblems(show)).toEqual([expect.objectContaining({ severity: 'error', cueId: 'a', message: expect.stringMatching(/No MIDI output/) })])
    show.settings.midiOutputName = 'Lights'
    expect(findProblems(show)).toEqual([])
    show.settings.midiOutputName = null
    const own = withCues(createMidiCue({ id: 'b', outputName: 'Mine' }))
    expect(findProblems(own)).toEqual([])
  })

  it('reports an output that is not connected only when the connected ports are known', () => {
    const show = withCues(createMidiCue({ id: 'a' }), createMidiCue({ id: 'b', outputName: 'Loop' }))
    show.settings.midiOutputName = 'USB'
    expect(findProblems(show)).toEqual([])
    expect(findProblems(show, { midiOutputs: null })).toEqual([])
    expect(findProblems(show, { midiOutputs: ['USB', 'Loop'] })).toEqual([])
    const missing = findProblems(show, { midiOutputs: ['USB'] })
    expect(missing).toEqual([expect.objectContaining({ severity: 'warning', cueId: 'b', message: 'MIDI output "Loop" is not connected.' })])
    expect(findProblems(show, { midiOutputs: [] }).map((p) => p.cueId)).toEqual(['a', 'b'])
  })
})
