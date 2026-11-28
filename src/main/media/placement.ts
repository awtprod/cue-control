// Where an output window goes (DESIGN.md 3 VideoOutput). Pure, so it is unit tested without Electron.
//
// - The display: `displayId` when that display is connected; the primary display when `displayId`
//   is null.
// - `fullscreen: true`: frameless fullscreen on that display.
// - `fullscreen: false`: a normal resizable 16:9 window, centred on that display's work area
//   (several such windows cascade).
// - A `displayId` that is not connected: a normal WINDOW on the primary display, even when
//   `fullscreen` is true (an output never goes fullscreen over the operator's screen by surprise),
//   flagged so main logs a warning. When the display appears, the output moves to it as configured.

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
  | { mode: 'fullscreen'; displayId: number; bounds: Rect; missingDisplayId: number | null }
  | { mode: 'windowed'; displayId: number; bounds: Rect; missingDisplayId: number | null }

const PREVIEW_MAX_WIDTH = 960
const CASCADE_PX = 32
const NO_DISPLAY: DisplayGeometry = { id: -1, primary: true, bounds: { x: 0, y: 0, width: 1280, height: 720 }, workArea: { x: 0, y: 0, width: 1280, height: 720 } }

/** `index` cascades several windowed outputs so they do not sit exactly on top of each other. */
export function placeOutput(output: Pick<VideoOutput, 'displayId' | 'fullscreen'>, displays: readonly DisplayGeometry[], index = 0): Placement {
  const chosen = output.displayId === null ? undefined : displays.find((d) => d.id === output.displayId)
  const missingDisplayId = output.displayId !== null && chosen === undefined ? output.displayId : null
  const display = chosen ?? displays.find((d) => d.primary) ?? displays[0] ?? NO_DISPLAY
  if (output.fullscreen && missingDisplayId === null) return { mode: 'fullscreen', displayId: display.id, bounds: { ...display.bounds }, missingDisplayId }
  const area = display.workArea
  const width = Math.max(320, Math.min(PREVIEW_MAX_WIDTH, Math.round(area.width / 2)))
  const height = Math.round((width * 9) / 16)
  const step = (index % 8) * CASCADE_PX
  const x = area.x + Math.max(0, Math.min(area.width - width, Math.round((area.width - width) / 2) + step))
  const y = area.y + Math.max(0, Math.min(area.height - height, Math.round((area.height - height) / 2) + step))
  return { mode: 'windowed', displayId: display.id, bounds: { x, y, width, height }, missingDisplayId }
}

/**
 * Whether moving from `a` to `b` needs the window touched at all. A window that stays windowed on
 * the same display is left where the operator put it.
 */
export function samePlacement(a: Placement, b: Placement): boolean {
  if (a.mode !== b.mode || a.displayId !== b.displayId) return false
  if (a.mode === 'windowed') return true
  return a.bounds.x === b.bounds.x && a.bounds.y === b.bounds.y && a.bounds.width === b.bounds.width && a.bounds.height === b.bounds.height
}
