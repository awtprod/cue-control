// How the control window words the MIDI output's state (DESIGN.md 4.7): connected, missing, not
// chosen, or MIDI itself not available.

import type { MidiStatus } from '../../../shared/ipc'

export type MidiPortState = 'connected' | 'missing' | 'not-chosen' | 'starting' | 'unavailable'

export interface MidiPortView {
  state: MidiPortState
  /** The badge colour, the same tones as the DMX output health badges. */
  tone: 'ok' | 'busy' | 'bad' | 'off'
  text: string
}

/** The state of the output port `port` (null = none chosen) as main last reported it. */
export function midiPortView(status: MidiStatus | null, port: string | null): MidiPortView {
  if (port === null) return { state: 'not-chosen', tone: 'off', text: 'No MIDI output chosen' }
  if (status === null || status.host === 'starting') return { state: 'starting', tone: 'busy', text: 'MIDI starting…' }
  if (status.host === 'unavailable') return { state: 'unavailable', tone: 'bad', text: status.error ?? 'MIDI is not available' }
  if (status.outputs.includes(port)) return { state: 'connected', tone: 'ok', text: `Connected: ${port}` }
  // Note-offs the host kept for this port: the looks they end stay on until it is back.
  const waiting = status.waitingOffs.find((w) => w.port === port)?.count ?? 0
  const offs = waiting === 0 ? '' : ` (${waiting} note-off${waiting === 1 ? '' : 's'} will be sent when it is back)`
  return { state: 'missing', tone: 'bad', text: `Not connected: ${port}${offs}` }
}

/** Port names to offer in a picker: the connected ones, then `current` if it is not among them. */
export function midiPortOptions(status: MidiStatus | null, current: string | null): Array<{ name: string; connected: boolean }> {
  const connected = status?.host === 'ready' ? status.outputs : []
  const out = connected.map((name) => ({ name, connected: true }))
  if (current !== null && !connected.includes(current)) out.push({ name: current, connected: false })
  return out
}
