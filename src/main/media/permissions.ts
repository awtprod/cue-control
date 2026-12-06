// Device permissions (DESIGN.md 6): the main frame of our own windows may pick speakers and read
// audio device labels, and the main frame of the audio window may use Web MIDI; everything else is
// denied, for every session, page and frame. Pure decisions here, installed on Electron sessions
// by index.ts.
//
// Why these three:
// - `speaker-selection` lets the audio page route an AudioContext to a chosen device (setSinkId).
// - a permission *check* for `media` with mediaType `audio` is what Chromium consults before it
//   exposes audio device labels from enumerateDevices(); without it the control UI would list
//   unnamed outputs. Actual capture (a getUserMedia *request*) stays denied: we never record.
// - Web MIDI, for the MIDI host in the hidden audio window (MIDI cues), and only there: the
//   window with role `audio`, its main frame. In Electron 45 a `requestMIDIAccess({ sysex: false })`
//   reaches the request handler as `midiSysex` (the details carry no sysex flag), so both `midi`
//   and `midiSysex` (request and check) are granted to that frame, and to nothing else. Once
//   `midiSysex` is granted Chromium grants `{ sysex: true }` too, so "never SysEx" cannot be
//   enforced here. It is enforced in code instead: the host asks with `sysex: false` and refuses a
//   MIDIAccess with `sysexEnabled` set, the host refuses any outgoing status byte >= 0xF0, and main
//   refuses such a message before it is ever sent to the host (src/shared/midi.ts isChannelMessage).
//   The audio page loads only our own bundled code (CSP `script-src 'self'`, no navigation).
// Not granted, on purpose: clipboard (the operator UI keeps its own in-app clipboard),
// notifications, fullscreen requests from pages (main makes output windows fullscreen itself),
// camera/microphone capture, geolocation, Web MIDI anywhere but the audio window, HID/serial/USB
// from pages (main opens serial ports natively), and everything else. A slice that needs one adds it here, scoped the same way, and
// documents it in DESIGN.md section 6.

export interface PermissionQuery {
  permission: string
  /** `details.mediaType` of a check, `details.mediaTypes` of a request. */
  mediaTypes: readonly string[]
  /** The asking page belongs to one of our registered windows. */
  fromOurWindow: boolean
  /** The asking frame is that window's main frame (not an <iframe>), showing the window's own page. */
  mainFrame: boolean
  /** Request (a prompt) or check (a silent query). */
  kind: 'request' | 'check'
  /** The asking window's registered role ('control', 'audio', 'output:<id>'), null when not ours. */
  role: string | null
}

/** The window role that hosts Web MIDI (the media slice's hidden audio window, router.ts AUDIO_KEY). */
export const MIDI_HOST_ROLE = 'audio'

export function allowPermission(q: PermissionQuery): boolean {
  if (!q.fromOurWindow || !q.mainFrame) return false
  if (q.permission === 'speaker-selection') return true
  // Electron 45 asks `midiSysex` even for `{ sysex: false }`: see the header for what keeps SysEx out.
  if (q.permission === 'midi' || q.permission === 'midiSysex') return q.role === MIDI_HOST_ROLE
  if (q.permission === 'media' && q.kind === 'check') return q.mediaTypes.length > 0 && q.mediaTypes.every((t) => t === 'audio')
  return false
}

/** WebHID / Web Serial / WebUSB from a page: never (main talks to serial ports natively). */
export function allowDevice(): boolean {
  return false
}
