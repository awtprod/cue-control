// Playlist cues (DESIGN.md 3, 4.3, 5): track order and crossfade timing. Pure and free of Zod, so
// the audio window can bundle it and the unit tests drive it with an injected random source.

import type { PlaylistOrder } from './schema'

/** One track of a playlist as the audio window receives it: its file name and its cue-media:// URL. */
export interface PlaylistTrack {
  name: string
  url: string
}

/** At most this many tracks are read from one folder (a pre-show folder is a few hundred at most). */
export const MAX_PLAYLIST_TRACKS = 2_000
/** Longest track name kept (the file name; reported back to the control window). */
export const MAX_TRACK_NAME = 255

/** Random source in [0, 1). Math.random in production, a seeded one in tests. */
export type Rng = () => number

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** File name order as people expect it: "2 Song" before "10 Song", case ignored, then a stable tie-break. */
export function compareTrackNames(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)
}

function randomIndex(rng: Rng, n: number): number {
  const r = rng()
  const i = Math.floor((Number.isFinite(r) ? r : 0) * n)
  return Math.min(n - 1, Math.max(0, i))
}

/**
 * A random order of 0..n-1 (Fisher-Yates). With `avoidFirst` (the track that just played) and more
 * than one track, that track is never first, so a loop boundary never plays it twice in a row.
 */
export function shuffledOrder(n: number, rng: Rng, avoidFirst: number | null = null): number[] {
  const out = Array.from({ length: n }, (_, i) => i)
  for (let i = n - 1; i > 0; i--) {
    const j = randomIndex(rng, i + 1)
    const t = out[i] as number
    out[i] = out[j] as number
    out[j] = t
  }
  if (n > 1 && avoidFirst !== null && out[0] === avoidFirst) {
    const j = 1 + randomIndex(rng, n - 1)
    out[0] = out[j] as number
    out[j] = avoidFirst
  }
  return out
}

/**
 * Which track plays next. Name order plays 0..n-1; shuffle plays a fresh permutation per pass (a new
 * one every GO, since every GO makes a new sequence), so no track repeats before the whole folder
 * has played. With `loop` the passes go on for ever; without it the sequence ends after one pass.
 */
export class TrackSequence {
  private pass: number[] = []
  private pos = 0
  private last: number | null = null
  private passes = 0

  constructor(
    readonly count: number,
    private readonly order: PlaylistOrder,
    private readonly loop: boolean,
    private readonly rng: Rng,
  ) {}

  /** The track after the current one, without moving; null when the sequence is over. */
  peek(): number | null {
    this.fill()
    return this.pos < this.pass.length ? (this.pass[this.pos] as number) : null
  }

  /** Where the current track is in this pass (0-based); -1 before the first. */
  get positionInPass(): number {
    return this.pos - 1
  }

  /** Move on and return the new current track; null when the sequence is over. */
  next(): number | null {
    const i = this.peek()
    if (i === null) return null
    this.pos++
    this.last = i
    return i
  }

  private fill(): void {
    if (this.pos < this.pass.length || this.count <= 0) return
    if (this.passes > 0 && !this.loop) return
    this.passes++
    this.pass = this.order === 'shuffle' ? shuffledOrder(this.count, this.rng, this.last) : Array.from({ length: this.count }, (_, i) => i)
    this.pos = 0
  }
}

/**
 * The crossfade to use from a track to the next: the cue's crossfade, but never more than half of
 * the outgoing track (a short track still gets its middle heard). 0 = back to back.
 */
export function effectiveCrossfadeMs(crossfadeMs: number, trackMs: number | null): number {
  const x = Number.isFinite(crossfadeMs) ? Math.max(0, crossfadeMs) : 0
  if (trackMs === null || !Number.isFinite(trackMs)) return x
  return Math.min(x, Math.max(0, trackMs / 2))
}

/**
 * How long until the next track should start, given where the current one is. Back to back (0 ms
 * crossfade) aims a little before the end so the next file is already sounding when this one stops.
 * null when the track's length is unknown: its `ended` starts the next one.
 */
export function msUntilNextTrack(positionMs: number, trackMs: number | null, crossfadeMs: number, leadMs = 0): number | null {
  if (trackMs === null || !Number.isFinite(trackMs)) return null
  const x = effectiveCrossfadeMs(crossfadeMs, trackMs)
  const at = x > 0 ? trackMs - x : trackMs - Math.max(0, leadMs)
  return Math.max(0, at - positionMs)
}
