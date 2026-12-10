// A playlist cue in the audio window (DESIGN.md 3, 5): its tracks one after another, crossfading.
//
// Chain per track: <audio> element (streamed, like a long audio cue: never decoded whole) -> track
// gain (this file: the crossfade) -> the voice's envelope gain (the cue's own fades, player.ts) ->
// volume -> output. So the cue envelope multiplies every track's crossfade gain, and a fade-out that
// starts during a crossfade still reaches silence on time. Only the current track and the next one
// (preloaded, so a transition starts at once) are ever open.
//
// Electron-free behind the TrackHost interface, so sequencing and crossfade timing are unit tested
// with fake tracks and a fake clock.

import type { MediaEvent } from '../../shared/engine'
import { crossfadeBetween, effectiveCrossfadeMs, msUntilNextTrack, TrackSequence, type PlaylistTrack, type Rng } from '../../shared/playlist'
import type { PlaylistOrder } from '../../shared/schema'
import { fadeIn, fadeOut } from './envelope'
import { GainEnvelope, type ParamLike } from './gainEnvelope'

/** Back to back (no crossfade): start the next file this long before the current one runs out. */
export const BACK_TO_BACK_LEAD_MS = 40
/** A change with no crossfade still ramps the incoming track up (and the outgoing one down) over this, so it does not click. */
export const TRACK_DECLICK_MS = 8
/** A skip on the last track of a playlist that does not loop fades it over at least this. */
export const LAST_SKIP_FADE_MS = 750

/** One track's file, as the host opens it. */
export interface TrackHandle {
  /** The crossfade gain of this track (it feeds the voice's envelope). */
  readonly gain: ParamLike
  /** Resolves once the file can start (memoised); rejects when it cannot be read. */
  ready(): Promise<void>
  play(): Promise<void>
  /** The file's length in ms, null while unknown (some MP3s only say later). */
  durationMs(): number | null
  positionMs(): number
  /** The file ran out. */
  onEnded(fn: () => void): void
  /** The file failed while playing. */
  onError(fn: (message: string) => void): void
  /** Stop and free it, after `deferMs` (let a declick ramp finish first). */
  release(deferMs: number): void
}

export interface TrackHost {
  open(track: PlaylistTrack): TrackHandle
  /** The audio clock the gains are scheduled on, in seconds. */
  nowS(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  emit(e: MediaEvent): void
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
}

export interface PlaylistSpec {
  instanceId: string
  tracks: readonly PlaylistTrack[]
  order: PlaylistOrder
  loop: boolean
  crossfadeMs: number
  rng: Rng
}

/** How the voice ends by itself: the last track of a playlist that does not loop ran out, or nothing could be played. */
export type PlaylistEnd = { kind: 'ended' } | { kind: 'error'; message: string }

interface Playing {
  index: number
  track: PlaylistTrack
  handle: TrackHandle
  env: GainEnvelope
}

/** What is left of a track, ms; null while its length is unknown. */
function timeLeftMs(h: TrackHandle): number | null {
  const d = h.durationMs()
  return d === null ? null : Math.max(0, d - h.positionMs())
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class PlaylistVoice {
  private readonly seq: TrackSequence
  private current: Playing | null = null
  private readonly leaving = new Set<Playing>()
  private preloaded: { index: number; handle: TrackHandle } | null = null
  /** A next track is being opened: further transitions wait for it. */
  private moving = false
  /** The current track ran out while the next one was being opened (its `ended` waited for that). */
  private currentEnded = false
  private fading = false
  private done = false
  private failures = 0
  private checkTimer: unknown = null
  private readonly timers = new Set<unknown>()

  constructor(
    private readonly spec: PlaylistSpec,
    private readonly host: TrackHost,
    private readonly onEnd: (end: PlaylistEnd) => void,
  ) {
    this.seq = new TrackSequence(spec.tracks.length, spec.order, spec.loop, spec.rng)
  }

  /** Start the first track. Resolves once it is playing; rejects when no track can be played. */
  async start(): Promise<void> {
    if (this.spec.tracks.length === 0) throw new Error('The playlist has no tracks')
    const ok = await this.advance(0, 'start')
    if (!ok && !this.done) throw new Error('The playlist has no track to play')
  }

  /** The operator's Skip: crossfade to the next track now. Ignored once the cue is fading out. */
  skip(): void {
    if (this.done || this.fading || this.moving || this.current === null) return
    if (this.seq.peek() === null) {
      // The last track of a playlist that does not loop: skipping it fades the cue out and ends it.
      // From here on it is fading: a second Skip must not restart the fade under the end timer.
      const p = this.current
      const ms = Math.max(LAST_SKIP_FADE_MS, this.spec.crossfadeMs)
      this.fading = true
      this.clearCheck()
      p.env.run(fadeOut('ease-in', p.env.level(), ms))
      this.later(ms + 15, () => this.end({ kind: 'ended' }))
      return
    }
    this.move(this.spec.crossfadeMs, 'skip')
  }

  /** The cue's envelope is fading out: no more skips. Tracks keep crossfading underneath it. */
  beginFadeOut(): void {
    this.fading = true
  }

  /** Everything stops (the owner ramps its envelope down first). */
  dispose(deferMs: number): void {
    if (this.done) return
    this.done = true
    this.clearCheck()
    for (const t of this.timers) this.host.clearTimeout(t)
    this.timers.clear()
    if (this.current) this.current.handle.release(deferMs)
    for (const p of this.leaving) p.handle.release(deferMs)
    this.leaving.clear()
    this.preloaded?.handle.release(0)
    this.preloaded = null
    this.current = null
  }

  /** Test hooks: what is open and at which gain. */
  info(): { current: string | null; number: number; tracks: Array<{ name: string; gain: number; positionMs: number; current: boolean }> } {
    const all = [...this.leaving, ...(this.current ? [this.current] : [])]
    return {
      current: this.current?.track.name ?? null,
      number: this.seq.positionInPass + 1,
      tracks: all.map((p) => ({ name: p.track.name, gain: p.env.level(), positionMs: p.handle.positionMs(), current: p === this.current })),
    }
  }

  // ------------------------------------------------------------------ transitions

  private move(crossfadeMs: number, why: 'natural' | 'skip' | 'ended'): void {
    this.advance(crossfadeMs, why).then(
      (ok) => {
        // Nothing followed (a playlist that does not loop, whose remaining tracks could not be
        // opened): if the current track has already run out, nothing else will end the cue.
        if (!ok && !this.done && (why === 'ended' || this.currentEnded)) this.end({ kind: 'ended' })
      },
      (err: unknown) => this.end({ kind: 'error', message: message(err) }),
    )
  }

  /**
   * Open the next track and start it, crossfading from the current one over `crossfadeMs`. A track
   * that cannot be played is reported (a warning) and the one after it is tried; when every track
   * has failed in a row the playlist fails. False when the sequence is over.
   */
  private async advance(crossfadeMs: number, why: 'start' | 'natural' | 'skip' | 'ended'): Promise<boolean> {
    if (this.moving || this.done) return false
    this.moving = true
    try {
      for (;;) {
        const index = this.seq.next()
        if (index === null) return false
        const track = this.spec.tracks[index] as PlaylistTrack
        let handle: TrackHandle
        if (this.preloaded?.index === index) handle = this.preloaded.handle
        else {
          this.preloaded?.handle.release(0)
          handle = this.host.open(track)
        }
        this.preloaded = null
        try {
          await handle.ready()
          if (this.done) {
            handle.release(0)
            return false
          }
          await handle.play()
        } catch (err) {
          handle.release(0)
          if (this.done) return false
          this.failures++
          this.host.log('warn', `playlist track ${track.name}: ${message(err)}`)
          this.host.emit({ kind: 'warning', instanceId: this.spec.instanceId, message: `Could not play ${track.name}: ${message(err)}` })
          if (this.failures >= this.spec.tracks.length) throw new Error('None of the tracks in the folder could be played', { cause: err })
          continue
        }
        if (this.done) {
          handle.release(0)
          return false
        }
        this.failures = 0
        this.seq.started(index)
        const prev = this.current
        // Measured now that the incoming track really starts (opening it may have taken a while):
        // the same crossfade on both sides, capped by what is left of the outgoing track and by half
        // of the incoming one. A track that already ran out (`ended`) leaves no time to cross.
        const prevLeft = prev === null || why === 'ended' ? 0 : timeLeftMs(prev.handle)
        const x = why === 'start' ? 0 : crossfadeBetween(crossfadeMs, prevLeft, handle.durationMs())
        const env = new GainEnvelope(handle.gain, () => this.host.nowS())
        // The first track starts at full (the cue's own fade-in is on the voice envelope); any other
        // change ramps in, over the crossfade or, with none, over a declick.
        env.run(why === 'start' ? { kind: 'hold', level: 1 } : x > 0 ? fadeIn('ease-out', x) : fadeIn('linear', TRACK_DECLICK_MS))
        const p: Playing = { index, track, handle, env }
        this.current = p
        this.currentEnded = false
        // With no crossfade: back to back, the outgoing track ramps down over the overlap left before it
        // runs out; a skip (or a track that already ended) just declicks.
        const cutMs = why === 'natural' ? Math.min(Math.max(TRACK_DECLICK_MS, prevLeft ?? 0), BACK_TO_BACK_LEAD_MS) : TRACK_DECLICK_MS
        if (prev) this.leave(prev, x, cutMs)
        handle.onEnded(() => this.onTrackEnded(p))
        handle.onError((m) => this.onTrackError(p, m))
        this.host.emit({ kind: 'track', instanceId: this.spec.instanceId, index: this.seq.positionInPass, count: this.spec.tracks.length, name: track.name })
        this.moving = false // this transition is done: the next one may be scheduled
        this.scheduleNext()
        this.preloadNext()
        return true
      }
    } finally {
      this.moving = false
    }
  }

  /**
   * The outgoing track fades under the incoming one (equal-power-ish: ease-in out, ease-out in), then
   * is freed. With no crossfade it ramps down linearly over `cutMs` instead of stopping dead.
   */
  private leave(p: Playing, crossfadeMs: number, cutMs: number): void {
    this.leaving.add(p)
    const ms = crossfadeMs > 0 ? crossfadeMs : cutMs
    p.env.run(fadeOut(crossfadeMs > 0 ? 'ease-in' : 'linear', p.env.level(), ms))
    this.later(ms + 30, () => this.drop(p))
  }

  private drop(p: Playing): void {
    if (!this.leaving.delete(p)) return
    p.handle.release(0)
  }

  private onTrackEnded(p: Playing): void {
    if (this.done) return
    if (p !== this.current) {
      this.drop(p)
      return
    }
    if (this.moving) {
      // The next one is on its way and will take over; if it never comes, move() ends the cue.
      this.currentEnded = true
      return
    }
    this.clearCheck()
    if (this.seq.peek() === null) {
      this.end({ kind: 'ended' })
      return
    }
    this.move(0, 'ended')
  }

  private onTrackError(p: Playing, msg: string): void {
    if (this.done) return
    if (p !== this.current) {
      this.drop(p)
      return
    }
    this.host.emit({ kind: 'warning', instanceId: this.spec.instanceId, message: `Could not play ${p.track.name}: ${msg}` })
    this.onTrackEnded(p)
  }

  /** Watch the current track's clock and start the next one when its crossfade is due. */
  private scheduleNext(): void {
    this.clearCheck()
    const check = () => {
      this.checkTimer = null
      const p = this.current
      if (this.done || p === null || this.moving) return
      // The last track of a playlist that does not loop plays out; its `ended` ends the cue.
      if (this.seq.peek() === null) return
      const lengthMs = p.handle.durationMs()
      const left = msUntilNextTrack(p.handle.positionMs(), lengthMs, this.plannedCrossfadeMs(p), BACK_TO_BACK_LEAD_MS)
      if (left === null) {
        // Length not known yet (it may appear later): look again soon; `ended` is the backstop.
        this.checkTimer = this.host.setTimeout(check, 250)
        return
      }
      if (left <= 4) {
        this.move(this.plannedCrossfadeMs(p), 'natural')
        return
      }
      this.checkTimer = this.host.setTimeout(check, Math.max(4, Math.min(250, left - 8)))
    }
    check()
  }

  /**
   * The crossfade planned out of `p`: the cue's, capped at half of `p` and, when the preloaded next
   * track already knows its length, at half of that one. advance() caps it again with the times as
   * they are when the next track really starts.
   */
  private plannedCrossfadeMs(p: Playing): number {
    const next = this.seq.peek()
    const incomingMs = next !== null && this.preloaded?.index === next ? this.preloaded.handle.durationMs() : null
    return crossfadeBetween(effectiveCrossfadeMs(this.spec.crossfadeMs, p.handle.durationMs()), null, incomingMs)
  }

  private preloadNext(): void {
    const index = this.seq.peek()
    if (index === null || this.preloaded?.index === index) return
    this.preloaded?.handle.release(0)
    const handle = this.host.open(this.spec.tracks[index] as PlaylistTrack)
    // Starts buffering now; a failure shows when (and if) it is its turn.
    handle.ready().catch(() => undefined)
    this.preloaded = { index, handle }
  }

  private clearCheck(): void {
    if (this.checkTimer !== null) this.host.clearTimeout(this.checkTimer)
    this.checkTimer = null
  }

  private later(ms: number, fn: () => void): void {
    const t = this.host.setTimeout(() => {
      this.timers.delete(t)
      fn()
    }, ms)
    this.timers.add(t)
  }

  private end(end: PlaylistEnd): void {
    if (this.done) return
    this.onEnd(end)
  }
}
