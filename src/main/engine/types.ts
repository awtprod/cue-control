import type { EngineStatus, FixtureState, MediaCommand, MediaEvent, MidiCommand, SpotifyCommand } from '../../shared/engine'
import type { Cue, Show } from '../../shared/schema'

export type { EngineStatus, FixtureState, MediaCommand, MediaEvent, MidiCommand, SpotifyCommand }

/** DESIGN.md section 5. */
export interface Engine {
  /**
   * Live edits: standby is re-validated and stays where it is. `adopt` is for a document that
   * replaces the loaded one (New, Open, the show the app was launched with): standby goes to its
   * first step. Running instances are unaffected either way.
   */
  setShow(show: Show, opts?: { adopt?: boolean }): void
  /** Advance engine time to `nowMs` and process everything due up to then, in time order. */
  tick(nowMs: number): void
  go(): void
  fire(cueId: string): void
  setPlayhead(cueId: string | null): void
  release(instanceId: string, manualFade?: boolean): void
  /** Playlist: crossfade to the next track. Ignored for anything else, and once the cue is fading out. */
  skip(instanceId: string): void
  stop(instanceId: string): void
  stopAll(): void
  panic(): void
  setLightMaster(level: number): void
  setBlackout(on: boolean): void
  /**
   * Advance the engine to `nowMs` (exactly like tick), then return the mixed fixture states, so a
   * lighting loop that stalled never emits a stale frame. Time never goes backwards: a `nowMs`
   * behind the engine's time is evaluated at the engine's time.
   */
  lightFrame(nowMs: number): Map<string, FixtureState>
  status(): EngineStatus
  handleMediaEvent(e: MediaEvent): void
  /**
   * A MIDI cue instance's message did not (or may not) reach its port (4.7). 'error' on a live
   * instance fails it (reported and finished at once, like a media error); on one that has already
   * finished (a one-shot, or a note whose off was not delivered) it is reported in `errors`.
   * 'warning' is reported without stopping anything. Unknown instances are ignored.
   */
  midiProblem(instanceId: string, message: string, severity: 'error' | 'warning'): void
  /**
   * A Spotify cue instance's playback did not go as cued (4.9), reported by the Spotify controller.
   * Same rules as midiProblem: 'error' on a live instance fails it (finished at once, its followers
   * chain); on one that has finished it is reported in `errors`; 'warning' only reports.
   */
  spotifyProblem(instanceId: string, message: string, severity: 'error' | 'warning'): void
  /** Frozen copies of the cues of every live instance (for the media protocol allowlist). */
  activeCues(): readonly Cue[]
}

export type EngineLogLevel = 'info' | 'warn' | 'error'

export interface EngineOptions {
  /** Monotonic clock in ms. Commands (go, fire, ...) are stamped with it. */
  clock: () => number
  /** Media commands, delivered after the engine state is settled (never re-entrantly mid-update). */
  onMediaCommand?: (cmd: MediaCommand) => void
  /**
   * MIDI messages (4.7), delivered after the engine state is settled, in the order they were made.
   * Note-offs of everything still held go out on stop, stopAll, panic and replacement.
   */
  onMidiCommand?: (cmd: MidiCommand) => void
  /** Spotify commands (4.9), delivered after the engine state is settled, in order. */
  onSpotifyCommand?: (cmd: SpotifyCommand) => void
  /** Called once after any call that changed instances, states, playhead, master or blackout. */
  onChange?: () => void
  /** Called after panic(), so the lighting loop can send a blackout frame at once. */
  onPanic?: () => void
  log?: (level: EngineLogLevel, message: string) => void
}
