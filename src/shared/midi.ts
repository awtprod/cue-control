// MIDI messages of MIDI cues (DESIGN.md 3 and 4.7): the bytes on the wire, which port a cue uses,
// and the slot a cue occupies for `release: replaced`.

import type { MidiCue, MidiMessage, ShowSettings } from './schema'

/** Status nibbles (channel voice messages). */
const NOTE_ON = 0x90
const CONTROL_CHANGE = 0xb0
const PROGRAM_CHANGE = 0xc0

const data = (v: number): number => Math.min(127, Math.max(0, Math.round(v)))
const channelNibble = (channel: number): number => Math.min(15, Math.max(0, Math.round(channel) - 1))

/**
 * The bytes of a message. `off` (notes only) is the same note with velocity 0, which is how a
 * note is turned off here: lighting consoles that learn a button from a note (ShowXpress among
 * them) treat note-on velocity 0 as the button's off. `off` on any other kind is null: there is
 * nothing to undo.
 */
export function midiBytes(message: MidiMessage, off = false): number[] | null {
  const ch = channelNibble(message.channel)
  switch (message.kind) {
    case 'note':
      return [NOTE_ON | ch, data(message.note), off ? 0 : Math.max(1, data(message.velocity))]
    case 'control-change':
      return off ? null : [CONTROL_CHANGE | ch, data(message.controller), data(message.value)]
    case 'program-change':
      return off ? null : [PROGRAM_CHANGE | ch, data(message.program)]
  }
}

/** True when the cue stays live after its message and sends the note's off when it ends. */
export function holdsNote(cue: Pick<MidiCue, 'message' | 'offAtEnd'>): boolean {
  return cue.message.kind === 'note' && cue.offAtEnd
}

/** The port a MIDI cue sends to: its own, else the show's. null = none chosen. */
export function midiPortOf(cue: Pick<MidiCue, 'outputName'>, settings: Pick<ShowSettings, 'midiOutputName'>): string | null {
  return cue.outputName ?? settings.midiOutputName
}

/**
 * The slot for `release: replaced` (4.5): one per output port and channel, whatever the message,
 * so a new look on a channel ends the previous one there.
 */
export function midiSlot(port: string, channel: number): string {
  return JSON.stringify([port, channel])
}

/** Key of one held note: port, channel and note number. */
export function midiNoteKey(port: string, message: Extract<MidiMessage, { kind: 'note' }>): string {
  return JSON.stringify([port, message.channel, message.note])
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const

/** "C4" style name of a note number (60 = C4, the convention most lighting software shows). */
export function noteName(note: number): string {
  const n = data(note)
  return `${NOTE_NAMES[n % 12] ?? 'C'}${Math.floor(n / 12) - 1}`
}

/** Short description of a message, e.g. "Note 36 (C2) ch 1", "CC 7 = 100 ch 2", "Program 5 ch 1". */
export function describeMidiMessage(message: MidiMessage): string {
  switch (message.kind) {
    case 'note':
      return `Note ${message.note} (${noteName(message.note)}) ch ${message.channel}`
    case 'control-change':
      return `CC ${message.controller} = ${message.value} ch ${message.channel}`
    case 'program-change':
      return `Program ${message.program} ch ${message.channel}`
  }
}

/** Data bytes each channel voice status takes (high nibble 0x8..0xE). */
const DATA_BYTES: Readonly<Record<number, number>> = { 0x80: 2, 0x90: 2, 0xa0: 2, 0xb0: 2, 0xc0: 1, 0xd0: 1, 0xe0: 2 }

/**
 * True for exactly one complete channel voice message: a status byte 0x80..0xEF followed by the
 * right number of data bytes 0..127. Never SysEx (0xF0) or any other system message (>= 0xF0):
 * the host and main both refuse anything else before it reaches a port (DESIGN.md 6).
 */
export function isChannelMessage(bytes: readonly number[]): boolean {
  const status = bytes[0]
  if (status === undefined || !Number.isInteger(status) || status < 0x80 || status >= 0xf0) return false
  const want = DATA_BYTES[status & 0xf0]
  if (want === undefined || bytes.length !== want + 1) return false
  return bytes.slice(1).every((b) => Number.isInteger(b) && b >= 0 && b <= 0x7f)
}

/**
 * A note message's key on its port ("channel,note", channel 0..15) and whether it turns the note
 * on (note-on with velocity > 0) or off (note-off, or note-on with velocity 0). null otherwise.
 */
export function noteEvent(bytes: readonly number[]): { key: string; on: boolean } | null {
  const status = (bytes[0] ?? 0) & 0xf0
  if ((status !== NOTE_ON && status !== 0x80) || bytes.length < 3) return null
  return { key: `${(bytes[0] ?? 0) & 0x0f},${bytes[1] ?? 0}`, on: status === NOTE_ON && (bytes[2] ?? 0) > 0 }
}
