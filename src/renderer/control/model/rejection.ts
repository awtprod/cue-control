// Turn main's validation error for a rejected `show.replace` into words naming what is wrong.
// Main's messages look like "Invalid payload for show.replace: lighting.outputs.1.portPath: Too
// small: expected string to have >=1 characters" or a ShowFormatError with "  - <path>: <reason>".

import type { Show } from '../../../shared/schema'
import { cueLabel } from './describe'

const FIELD_LABEL: Record<string, string> = {
  portPath: 'USB port',
  host: 'send-to address',
  universe: 'universe',
  priority: 'priority',
  address: 'start address',
  profileId: 'profile',
  outputId: 'output',
  name: 'name',
  number: 'number',
  channels: 'channels',
  fixed: 'fixed value',
  preWaitMs: 'pre-wait',
  fadeInMs: 'fade in',
  fadeOutMs: 'fade out',
  durationMs: 'length',
  volumeDb: 'volume',
  pan: 'pan',
  inMs: 'trim in',
  outMs: 'trim out',
  layer: 'layer',
  opacity: 'opacity',
  look: 'look',
  intensity: 'intensity',
  cctK: 'white temperature',
  media: 'file',
  path: 'file',
  displayId: 'display',
  goDebounceMs: 'GO debounce',
  panicFadeMs: 'fade-all time',
}

function humanize(key: string): string {
  return FIELD_LABEL[key] ?? key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
}

function simplifyReason(reason: string): string {
  const r = reason.trim()
  if (/expected string to have >=1 characters/i.test(r)) return 'must not be empty'
  if (/expected array to have >=1 items/i.test(r)) return 'needs at least one entry'
  return r.replace(/^Invalid input: /i, '')
}

export interface Rejection {
  /** "Lighting output “Enttec USB”, USB port", or null when main named no field. */
  where: string | null
  reason: string
}

const PATH_RE = /([A-Za-z]\w*(?:\.[\w-]+)+): ([^;\n]+)/

export function describeRejection(error: string, show: Show): Rejection {
  const text = error.replace(/^Invalid payload for [\w.]+:\s*/, '')
  const m = PATH_RE.exec(text)
  if (!m) return { where: null, reason: text }
  const path = (m[1] as string).split('.')
  const reason = simplifyReason(m[2] as string)
  const parts: string[] = []
  let i = 0
  const at = (n: number) => Number(path[n])
  const take = (label: string, skip: number) => {
    parts.push(label)
    i += skip
  }
  while (i < path.length) {
    const seg = path[i] as string
    if (seg === 'scenes' && i + 1 < path.length) {
      const scene = show.scenes[at(i + 1)]
      take(`scene “${scene?.name || 'Untitled scene'}”`, 2)
      if (path[i] === 'cues' && i + 1 < path.length) {
        const cue = scene?.cues[at(i + 1)]
        take(`cue “${cue ? cueLabel(cue) : '?'}”`, 2)
      }
    } else if (seg === 'lighting' && path[i + 1] === 'outputs' && i + 2 < path.length) {
      const o = show.lighting.outputs[at(i + 2)]
      take(`lighting output “${o?.name || o?.kind || '?'}”`, 3)
    } else if (seg === 'lighting' && path[i + 1] === 'fixtures' && i + 2 < path.length) {
      const f = show.lighting.fixtures[at(i + 2)]
      take(`fixture “${f?.name || '?'}”`, 3)
    } else if (seg === 'lighting' && path[i + 1] === 'customProfiles' && i + 2 < path.length) {
      const p = show.lighting.customProfiles[at(i + 2)]
      take(`profile “${p?.name || '?'}”`, 3)
    } else if (seg === 'videoOutputs' && i + 1 < path.length) {
      const o = show.videoOutputs[at(i + 1)]
      take(`video output “${o?.name || '?'}”`, 2)
    } else if (seg === 'settings') {
      take('show settings', 1)
    } else if (seg === 'timing' || seg === 'start' || seg === 'release' || /^\d+$/.test(seg)) {
      i += 1
    } else {
      take(humanize(seg), 1)
    }
  }
  const where = parts.join(', ')
  return { where: where.charAt(0).toUpperCase() + where.slice(1), reason }
}
