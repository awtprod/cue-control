// Plain-language wording for how a cue starts and what ends it. The operator never sees the
// model's words ("release: replaced", "after-previous").

import type { InstanceStatus } from '../../../shared/engine'
import { holdsNote, midiPortOf } from '../../../shared/midi'
import type { Cue, CueRelease, CueTrigger, CueType, Show } from '../../../shared/schema'
import { endsWithFile, mediaLiveMs } from './envelope'
import { formatMs, formatRemaining } from './format'

export const TYPE_LABEL: Record<CueType, string> = { audio: 'Audio', video: 'Video', light: 'Light', midi: 'MIDI', playlist: 'Playlist', spotify: 'Spotify' }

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

/**
 * What "the next cue of its kind" means (DESIGN.md 4.5). Audio gives way to another audio cue
 * with the same ending; video to the next picture on its output and layer; a light cue to later
 * looks, light by light. Media started by the same GO never replace each other.
 */
export function replacedWording(type: CueType, layer = 0): string {
  switch (type) {
    case 'audio':
    case 'playlist':
      return 'another audio cue or playlist set to “until the next of its kind” starts'
    case 'video':
      return layer === 0 ? 'the next background picture on this output starts' : `the next picture on overlay ${layer} of this output starts`
    case 'light':
      return 'later looks take over its lights'
    case 'midi':
      return 'the next MIDI cue on its output and channel starts'
    case 'spotify':
      return 'another Spotify cue starts'
  }
}

export function releaseOptions(type: CueType): ReadonlyArray<{ value: ReleaseKind; label: string }> {
  const replaced =
    type === 'audio' || type === 'playlist'
      ? 'Until the next audio cue or playlist of its kind starts'
      : type === 'video'
        ? 'Until the next picture on its output and layer starts'
        : type === 'midi'
          ? 'Until the next MIDI cue on its output and channel starts'
          : type === 'spotify'
            ? 'Until another Spotify cue starts'
            : 'Until later looks take over its lights'
  return [
    { value: 'none', label: 'Nothing else (only its own end, or by hand)' },
    { value: 'replaced', label: replaced },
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
  if (cue.type === 'midi') return holdsNote(cue) ? 'holds its note' : 'sends its message and finishes'
  if (cue.type === 'playlist') {
    if (cue.folder === null) return 'has no folder yet'
    return cue.loop ? 'plays the folder’s tracks over and over' : 'plays every track in the folder once, ending with the last one'
  }
  if (cue.type === 'spotify') return 'plays its playlist on repeat'
  if (cue.media === null) return 'has no file yet'
  if (cue.media.kind === 'image') return 'stays on screen'
  if (cue.type === 'video' && cue.holdLastFrame) return 'plays, then holds its last frame'
  if (cue.loop) return 'loops'
  if (endsWithFile(cue)) return 'plays to the end of the file (its length is not known yet, so it ends there with a cut)'
  const live = mediaLiveMs(cue)
  return `plays to the end (${formatMs(live ?? 0)})`
}

function cueNameById(show: Show | null, id: string): string {
  if (show) for (const s of show.scenes) for (const c of s.cues) if (c.id === id) return `“${cueLabel(c)}”`
  return 'a cue that no longer exists'
}

/** "until the next GO", "until “13 Blackout” starts", or null for none. */
export function describeRelease(release: CueRelease, type: CueType, show: Show | null, layer = 0): string | null {
  switch (release.on) {
    case 'none':
      return null
    case 'replaced':
      return `until ${replacedWording(type, layer)}`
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
  if (cue.type === 'midi') return holdsNote(cue)
  if (cue.type === 'playlist') return cue.folder !== null && cue.loop
  if (cue.type === 'spotify') return true
  if (cue.media === null || endsWithFile(cue)) return false
  return cue.media.kind === 'image' || (cue.type === 'video' && cue.holdLastFrame) || cue.loop || mediaLiveMs(cue) === null
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * The whole ending in plain sentences, true to the engine (DESIGN.md 4.3 to 4.5), e.g.
 * "Plays to the end (3 s), or ends earlier at the next GO. Fades out over 1 s."
 */
export function describeEnding(cue: Cue, show: Show | null): string {
  if (cue.type === 'midi') return describeMidiEnding(cue, show)
  if (cue.type === 'spotify') return describeSpotifyEnding(cue, show)
  const natural = describeNaturalEnd(cue)
  const layer = cue.type === 'video' ? cue.layer : 0
  const release = describeRelease(cue.release, cue.type, show, layer)
  const open = isOpenEnded(cue)
  const fo = cue.timing.fadeOutMs
  const fade = fo > 0 ? `over ${formatMs(fo)}` : ''

  // A light cue being taken over hands each light to the later look that sets it and keeps the
  // rest; its own fade-out is not used for that.
  if (cue.type === 'light' && cue.release.on === 'replaced') {
    const head =
      cue.timing.durationMs === null
        ? 'Holds its look until later looks take over its lights'
        : `Lives for ${formatMs(cue.timing.durationMs)}, unless later looks take over its lights first`
    const own = fo > 0 ? `Its own ${formatMs(fo)} fade-out is used only when it ends another way.` : 'When it ends another way, it cuts.'
    return `${head}: each light passes to the next look that sets it, and the lights that look leaves alone stay. ${own}`
  }

  // A background picture being taken over stays underneath the new one until it is fully in,
  // then goes. It does not fade itself.
  if (cue.type === 'video' && cue.layer === 0 && cue.release.on === 'replaced') {
    const head = open ? `${cap(natural)} until the next background picture on this output starts` : `${cap(natural)}, or ends earlier when the next background picture on this output starts`
    const own = fo > 0 ? `Its own ${formatMs(fo)} fade-out is used when it ends any other way.` : 'Any other ending cuts it.'
    return `${head}: it stays underneath until the new picture is fully in, then goes without fading itself. ${own}`
  }

  let sentence: string
  if (release === null) {
    sentence = open ? (cue.type === 'light' ? 'holds its look until you fade it out' : `${natural} until you fade it out`) : natural
  } else if (open) {
    sentence = `${natural} ${release}`
  } else {
    const early = cue.release.on === 'next-go' ? 'at the next GO' : release.replace(/^until /, 'when ')
    sentence = `${natural}, or ends earlier ${early}`
  }
  sentence = `${cap(sentence)}.`
  if (cue.type === 'playlist' && cue.folder !== null) {
    const order = cue.order === 'shuffle' ? 'In a new random order every GO, no track twice before all have played' : 'In file name order'
    const xf = cue.crossfadeMs > 0 ? `crossfading ${formatMs(cue.crossfadeMs)} between tracks` : 'back to back'
    sentence = `${sentence} ${order}, ${xf}.`
  }
  if (endsWithFile(cue)) return fo > 0 && release !== null ? `${sentence} Ending early, it fades out ${fade}.` : sentence
  return sentence + (fo > 0 ? ` Fades out ${fade}.` : ' Cuts out with no fade.')
}

/** A MIDI cue's ending (DESIGN.md 4.7): no fades; a held note is turned off with velocity 0. */
function describeMidiEnding(cue: Extract<Cue, { type: 'midi' }>, show: Show | null): string {
  const fixed = cue.timing.durationMs
  const release = describeRelease(cue.release, 'midi', show)
  const fades = cue.timing.fadeInMs > 0 || cue.timing.fadeOutMs > 0 ? ' Fade times do not apply to MIDI.' : ''
  const port = show === null ? cue.outputName : midiPortOf(cue, show.settings)
  const where = port === null ? ' No MIDI output is chosen yet.' : ''
  if (!holdsNote(cue)) {
    if (fixed === null) return `Sends its message once and finishes at once.${where}${fades}`
    const early = release === null ? '' : `, or ends earlier ${cue.release.on === 'next-go' ? 'at the next GO' : release.replace(/^until /, 'when ')}`
    return `Sends its message, then lives for ${formatMs(fixed)}${early}. Nothing is sent when it ends.${where}${fades}`
  }
  let sentence: string
  if (fixed !== null) {
    const early = release === null ? '' : `, or ends earlier ${cue.release.on === 'next-go' ? 'at the next GO' : release.replace(/^until /, 'when ')}`
    sentence = `Holds its note for ${formatMs(fixed)}${early}.`
  } else sentence = release === null ? 'Holds its note until you end it.' : `Holds its note ${release}.`
  return `${sentence} When it ends, the same note is sent with velocity 0 (off).${where}${fades}`
}

/**
 * A Spotify cue's ending (DESIGN.md 4.9): it plays on repeat until something ends it, then steps
 * Spotify's volume down and pauses. Another Spotify cue starting always takes it over.
 */
function describeSpotifyEnding(cue: Extract<Cue, { type: 'spotify' }>, show: Show | null): string {
  const fixed = cue.timing.durationMs
  const release = cue.release.on === 'replaced' ? null : describeRelease(cue.release, 'spotify', show)
  let head: string
  if (fixed !== null) head = `Plays for ${formatMs(fixed)}${release === null ? '' : `, or ends earlier ${cue.release.on === 'next-go' ? 'at the next GO' : release.replace(/^until /, 'when ')}`}.`
  else head = release === null ? 'Plays its playlist on repeat until you fade it out or another Spotify cue starts.' : `Plays its playlist on repeat ${release}.`
  const fo = cue.timing.fadeOutMs
  const out = fo > 0 ? `Then Spotify’s volume steps down over ${formatMs(fo)} and it pauses.` : 'Then it pauses at once.'
  return `${head} ${out} Another Spotify cue starting takes over without a pause.`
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

/**
 * How a live instance is doing, in words that match what the engine reports (DESIGN.md 5):
 * a background picture being taken over is "held" at its level under the new one (state
 * fading-out with no end time) until the output window hands over; a light taken over completely
 * simply leaves the status, so it never shows here.
 */
export function describeInstance(inst: Pick<InstanceStatus, 'type' | 'state' | 'remainingMs'>): { state: string; short: string; time: string } {
  const left = (ms: number) => `${formatRemaining(ms)} left`
  switch (inst.state) {
    case 'prewait':
      return { state: 'Waiting', short: 'Waiting', time: `starts in ${formatRemaining(inst.remainingMs ?? 0)}` }
    case 'fading-in':
      return { state: 'Fading in', short: 'Fading in', time: inst.remainingMs === null ? 'no set end' : left(inst.remainingMs) }
    case 'running':
      return { state: 'Running', short: 'Running', time: inst.remainingMs === null ? 'no set end' : left(inst.remainingMs) }
    case 'fading-out':
      if (inst.remainingMs === null && inst.type === 'video') {
        return { state: 'Held under the new picture', short: 'Held', time: 'goes once the new picture is fully in' }
      }
      return { state: 'Fading out', short: 'Fading out', time: inst.remainingMs === null ? '' : left(inst.remainingMs) }
  }
}

/** Cue id -> cue number for the whole show (the first cue wins if an id were ever repeated). */
export function cueNumbers(show: Pick<Show, 'scenes'>): Map<string, string> {
  const numbers = new Map<string, string>()
  for (const s of show.scenes) for (const q of s.cues) if (!numbers.has(q.id)) numbers.set(q.id, q.number)
  return numbers
}
