// Device permissions (DESIGN.md 6): the main frame of our own windows may pick speakers and read
// audio device labels; everything else is denied, for every session, page and frame. Pure
// decisions here, installed on Electron sessions by index.ts.
//
// Why these three:
// - `speaker-selection` lets the audio page route an AudioContext to a chosen device (setSinkId).
// - a permission *check* for `media` with mediaType `audio` is what Chromium consults before it
//   exposes audio device labels from enumerateDevices(); without it the control UI would list
//   unnamed outputs. Actual capture (a getUserMedia *request*) stays denied: we never record.
// - `midi` (request and check) lets the hidden audio window open MIDI output ports with Web MIDI
//   (`requestMIDIAccess({ sysex: false })`) for MIDI cues. `midiSysex` stays denied: system
//   exclusive messages can reconfigure or reflash a device, and no cue sends them.
// Not granted, on purpose: clipboard (the operator UI keeps its own in-app clipboard),
// notifications, fullscreen requests from pages (main makes output windows fullscreen itself),
// camera/microphone capture, geolocation, MIDI system exclusive, HID/serial/USB from pages (main opens serial ports
// natively), and everything else. A slice that needs one adds it here, scoped the same way, and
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
}

export function allowPermission(q: PermissionQuery): boolean {
  if (!q.fromOurWindow || !q.mainFrame) return false
  if (q.permission === 'speaker-selection') return true
  if (q.permission === 'midi') return true // never 'midiSysex'
  if (q.permission === 'media' && q.kind === 'check') return q.mediaTypes.length > 0 && q.mediaTypes.every((t) => t === 'audio')
  return false
}

/** WebHID / Web Serial / WebUSB from a page: never (main talks to serial ports natively). */
export function allowDevice(): boolean {
  return false
}
