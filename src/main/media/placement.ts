// Where an output window goes (DESIGN.md 3 VideoOutput). Pure, so it is unit tested without Electron.
//
// - `displayId` set and that display connected: fullscreen on it, frameless.
// - `displayId` null, or a display that is not connected: a normal resizable 16:9 window on the
//   primary display (a preview). The missing-display case is reported so main can warn.
//
// `VideoOutput.fullscreen` is not consulted: a chosen display always means fullscreen (see the
// media slice report; the field is kept for the control UI and may be dropped from the contract).

import type { VideoOutput } from '../../shared/schema'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface DisplayGeometry {
  id: number
  bounds: Rect
  workArea: Rect
  primary: boolean
}

export type Placement =
  | { mode: 'fullscreen'; displayId: number; bounds: Rect }
  | { mode: 'windowed'; bounds: Rect; missingDisplayId: number | null }

const PREVIEW_MAX_WIDTH = 960
const CASCADE_PX = 32

/** `index` cascades several previews so they do not sit exactly on top of each other. */
export function placeOutput(output: Pick<VideoOutput, 'displayId'>, displays: readonly DisplayGeometry[], index = 0): Placement {
  if (output.displayId !== null) {
    const d = displays.find((x) => x.id === output.displayId)
    if (d) return { mode: 'fullscreen', displayId: d.id, bounds: { ...d.bounds } }
  }
  const primary = displays.find((d) => d.primary) ?? displays[0]
  const area = primary?.workArea ?? { x: 0, y: 0, width: 1280, height: 720 }
  const width = Math.max(320, Math.min(PREVIEW_MAX_WIDTH, Math.round(area.width / 2)))
  const height = Math.round((width * 9) / 16)
  const step = (index % 8) * CASCADE_PX
  const x = area.x + Math.max(0, Math.min(area.width - width, Math.round((area.width - width) / 2) + step))
  const y = area.y + Math.max(0, Math.min(area.height - height, Math.round((area.height - height) / 2) + step))
  return { mode: 'windowed', bounds: { x, y, width, height }, missingDisplayId: output.displayId }
}

/** Whether moving from `a` to `b` needs the window touched at all (a user-resized preview is left alone). */
export function samePlacement(a: Placement, b: Placement): boolean {
  if (a.mode !== b.mode) return false
  if (a.mode === 'fullscreen' && b.mode === 'fullscreen') {
    return a.displayId === b.displayId && a.bounds.x === b.bounds.x && a.bounds.y === b.bounds.y && a.bounds.width === b.bounds.width && a.bounds.height === b.bounds.height
  }
  return true
}
