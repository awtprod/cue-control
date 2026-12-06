// Copy and paste of cues. The payload is plain JSON so it can also travel through the system
// clipboard; pasting validates it with the show schema and gives every cue a fresh id.

import { z } from 'zod'
import { isMediaCue, CueSchema, type Cue, type Show } from '../../../shared/schema'
import { cloneCues, findCue, inShowOrder, insertCues } from './edits'

const MARK = 'cue-control/cues@1'

const PayloadSchema = z.object({ format: z.literal(MARK), cues: z.array(CueSchema).min(1).max(5_000) })

export function copyCues(show: Show, ids: string[]): string | null {
  const cues = inShowOrder(show, ids).map((id) => findCue(show, id) as Cue)
  if (cues.length === 0) return null
  return JSON.stringify({ format: MARK, cues })
}

/** Parse a clipboard payload into fresh cues, or null when it is not ours or not valid. */
export function readClipboard(text: string): Cue[] | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = PayloadSchema.safeParse(raw)
  return parsed.success ? cloneCues(parsed.data.cues) : null
}

/**
 * Paste into a scene at an index. Video cues whose output does not exist in this show move to the
 * first output, so pasting between shows does not leave them pointing nowhere.
 */
export function pasteCues(show: Show, text: string, sceneId: string, index: number, paths: Readonly<Record<string, string>> = {}): { show: Show; ids: string[] } | null {
  const cues = readClipboard(text)
  if (cues === null) return null
  const outputs = new Set(show.videoOutputs.map((o) => o.id))
  const first = show.videoOutputs[0]?.id
  const fixed = cues.map((cue) => {
    const c = cue.type === 'video' && !outputs.has(cue.outputId) && first !== undefined ? { ...cue, outputId: first } : cue
    if (!isMediaCue(c) || !c.media || !Object.hasOwn(paths, c.media.path)) return c
    return { ...c, media: { ...c.media, path: paths[c.media.path] as string } }
  })
  return { show: insertCues(show, sceneId, index, fixed), ids: fixed.map((c) => c.id) }
}
