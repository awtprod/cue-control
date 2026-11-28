// Device permissions (DESIGN.md 6): our own windows may pick speakers and read audio device labels;
// everything else is denied, for every session and every page. Pure decisions here, installed on
// Electron sessions by index.ts.
//
// Why these two:
// - `speaker-selection` lets the audio page route an AudioContext to a chosen device (setSinkId).
// - a permission *check* for `media` with mediaType `audio` is what Chromium consults before it
//   exposes audio device labels from enumerateDevices(); without it the control UI would list
//   unnamed outputs. Actual capture (a getUserMedia *request*) stays denied: we never record.
// Other slices that need another permission (none do today) add it here, scoped the same way.

export interface PermissionQuery {
  permission: string
  /** `details.mediaType` of a check, `details.mediaTypes` of a request. */
  mediaTypes: readonly string[]
  /** The asking page belongs to one of our registered windows (main frame or not). */
  fromOurWindow: boolean
  /** Request (a prompt) or check (a silent query). */
  kind: 'request' | 'check'
}

export function allowPermission(q: PermissionQuery): boolean {
  if (!q.fromOurWindow) return false
  if (q.permission === 'speaker-selection') return true
  if (q.permission === 'media' && q.kind === 'check') return q.mediaTypes.length > 0 && q.mediaTypes.every((t) => t === 'audio')
  return false
}

/** WebHID / Web Serial / WebUSB from a page: never (main talks to serial ports natively). */
export function allowDevice(): boolean {
  return false
}
