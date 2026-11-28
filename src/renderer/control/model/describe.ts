// Plain-language wording for how a cue starts and what ends it. The operator never sees the
// model's words ("release: replaced", "after-previous").

import type { Cue, CueRelease, CueTrigger, CueType, Show } from '../../../shared/schema'
import { mediaLiveMs } from './envelope'
import { formatMs } from './format'

export const TYPE_LABEL: Record<CueType, string> = { audio: 'Audio', video: 'Video', light: 'Light' }

export const TRIGGER_OPTIONS: ReadonlyArray<{ value: CueTrigger; label: string; short: string }> = [
  { value: 'go', label: 'When GO is pressed', short: 'GO' },
  { value: 'with-previous', label: 'At the same time as the cue above', short: 'With previous' },
  { value: 'after-previous', label: 'When the cue above finishes', short: 'After previous' },
]

export function triggerShort(trigger: CueTrigger): string {
  return TRIGGER_OPTIONS.find((o) => o.value === trigger)?.short ?? trigger
}

export function cueLabel(cue: Pick<Cue, 'number' | 'name'>): string {
  const label = `${cue.number} ${cue.name}`.trim()
  return label === '' ? 'Untitled cue' : label
}

/**
 * "Starts when GO is pressed", "Starts 2 s after the cue above starts", ...
 * `isFirstInScene`: the first cue of a scene always starts its own step on GO.
 */
export function describeStart(cue: Cue, previous: Cue | null, isFirstInScene: boolean): string {
  const wait = cue.timing.preWaitMs
  const delay = wait > 0 ? ` ${formatMs(wait)}` : ''
  const prev = previous ? `“${cueLabel(previous)}”` : 'the cue above'
  if (cue.start.trigger === 'go' || isFirstInScene) {
    const base = wait > 0 ? `Starts${delay} after GO is pressed` : 'Starts when GO is pressed'
    return isFirstInScene && cue.start.trigger !== 'go' ? `${base} (the first cue of a scene always waits for GO)` : base
  }
  if (cue.start.trigger === 'with-previous') {
    return wait > 0 ? `Starts${delay} after ${prev} starts` : `Starts together with ${prev}`
  }
  return wait > 0 ? `Starts${delay} after ${prev} finishes` : `Starts when ${prev} finishes`
}

export type ReleaseKind = CueRelease['on']

/** What "the next cue of its kind" means for each cue type. */
export function replacedWording(type: CueType): string {
  switch (type) {
    case 'audio':
      return 'another audio cue that takes over starts'
    case 'video':
      return 'the next picture on the same output and layer starts'
    case 'light':
      return 'a later look takes over its lights'
  }
}

export function releaseOptions(type: CueType): ReadonlyArray<{ value: ReleaseKind; label: string }> {
  return [
    { value: 'none', label: 'Nothing else (only its own end, or by hand)' },
    { value: 'replaced', label: `Until ${replacedWording(type)}` },
    { value: 'next-go', label: 'Until the next GO' },
    { value: 'scene-change', label: 'Until the scene changes' },
    { value: 'cue-start', label: 'Until a chosen cue starts' },
  ]
}

/** How the cue would end on its own, before any release. */
export function describeNaturalEnd(cue: Cue): string {
  const fixed = cue.timing.durationMs
  if (fixed !== null) return `lives for ${formatMs(fixed)}`
  if (cue.type === 'light') return 'holds its look'
  if (cue.media === null) return 'has no file yet'
  if (cue.media.kind === 'image') return 'stays on screen'
  if (cue.type === 'video' && cue.holdLastFrame) return 'plays, then holds its last frame'
  if (cue.loop) return 'loops'
  const live = mediaLiveMs(cue)
  return live === null ? 'plays to the end of the file' : `plays to the end (${formatMs(live)})`
}

function cueNameById(show: Show | null, id: string): string {
  if (show) for (const s of show.scenes) for (const c of s.cues) if (c.id === id) return `“${cueLabel(c)}”`
  return 'a cue that no longer exists'
}

/** "until the next GO", "until “13 Blackout” starts", or null for none. */
export function describeRelease(release: CueRelease, type: CueType, show: Show | null): string | null {
  switch (release.on) {
    case 'none':
      return null
    case 'replaced':
      return `until ${replacedWording(type)}`
    case 'next-go':
      return 'until the next GO'
    case 'scene-change':
      return 'until the scene changes'
    case 'cue-start':
      return `until ${cueNameById(show, release.cueId)} starts`
  }
}

/** True when the cue has no end of its own (it lives until something releases it). */
export function isOpenEnded(cue: Cue): boolean {
  if (cue.timing.durationMs !== null) return false
  if (cue.type === 'light') return true
  if (cue.media === null) return false
  return cue.media.kind === 'image' || (cue.type === 'video' && cue.holdLastFrame) || cue.loop || mediaLiveMs(cue) === null
}

/**
 * The whole ending as one sentence, e.g.
 * "Plays to the end (3 s), or until the next GO. Fades out over 1 s."
 * "Holds its look until a later look takes over its lights. Fades out over 2 s."
 */
export function describeEnding(cue: Cue, show: Show | null): string {
  const natural = describeNaturalEnd(cue)
  const release = describeRelease(cue.release, cue.type, show)
  const open = isOpenEnded(cue)
  let sentence: string
  if (release === null) {
    sentence = open ? `${natural} until you fade it out` : natural
    if (cue.type === 'light' && open) sentence = 'Holds its look until you fade it out'
  } else if (open) {
    sentence = `${natural} ${release}`
  } else {
    const early = cue.release.on === 'next-go' ? 'at the next GO' : release.replace(/^until /, 'when ')
    sentence = `${natural}, or ends earlier ${early}`
  }
  sentence = sentence.charAt(0).toUpperCase() + sentence.slice(1) + '.'
  const fo = cue.timing.fadeOutMs
  if (cue.type === 'light' && cue.release.on === 'replaced') {
    const other = fo > 0 ? `other endings fade out over ${formatMs(fo)}` : 'other endings cut'
    return `${sentence} Its lights cross over at the new look’s speed; ${other}.`
  }
  return sentence + (fo > 0 ? ` Fades out over ${formatMs(fo)}.` : ' Cuts out with no fade.')
}

/** Short ending for a cue row, e.g. "to end · next GO". */
export function endingShort(cue: Cue): string {
  switch (cue.release.on) {
    case 'none':
      return isOpenEnded(cue) ? 'until faded' : 'to the end'
    case 'replaced':
      return 'until taken over'
    case 'next-go':
      return 'until next GO'
    case 'scene-change':
      return 'until scene ends'
    case 'cue-start':
      return 'until a cue'
  }
}
