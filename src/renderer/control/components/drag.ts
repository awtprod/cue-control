import type { DragEvent } from 'react'

export const CUE_DRAG_TYPE = 'application/x-cue-control-cues'

export function readDraggedCues(e: DragEvent): string[] | null {
  const raw = e.dataTransfer.getData(CUE_DRAG_TYPE)
  if (!raw) return null
  try {
    const ids: unknown = JSON.parse(raw)
    return Array.isArray(ids) && ids.every((x) => typeof x === 'string') ? ids : null
  } catch {
    return null
  }
}
