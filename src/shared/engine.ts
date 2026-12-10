// Engine-facing types shared with renderers (DESIGN.md section 5).

import { z } from 'zod'
import type { AudioCue, Cue, Curve, PlaylistCue, SpotifyCue, VideoCue } from './schema'

/** Engine -> media players. Fades are declarative; the renderer executes them. */
export type MediaCommand =
  | { kind: 'preload'; cueIds: string[] }
  | {
      kind: 'play'
      instanceId: string
      cue: AudioCue | VideoCue | PlaylistCue
      fadeInMs: number
      fadeInCurve: Curve
      /**
       * How far into the cue the engine already is when it issues the command (>= 0). When it
       * exceeds 50 ms the player seeks forward by it and shortens the fade-in by the same amount.
       */
      lateByMs: number
      /**
       * Layer-0 video only: instances this cue takes over. The output window freezes each at its
       * current opacity underneath the new layer and removes it once the new layer's fade-in has
       * completed and its first frame has been presented, then reports `stopped` for each. If the
       * new instance is faded or stopped first, the engine sends the replaced ones a `fade-out` and
       * the player cancels the pending handoff. Empty for everything else.
       */
      replaces: string[]
    }
  /** Fade from the current level to silence/transparent, then stop and report 'stopped'. */
  | { kind: 'fade-out'; instanceId: string; fadeOutMs: number; curve: Curve }
  /** Cut now. */
  | { kind: 'stop'; instanceId: string }
  /** Playlist only: crossfade to the next track now. The player ignores it once the cue is fading out. */
  | { kind: 'skip'; instanceId: string }
  | { kind: 'stop-all' }

/**
 * Engine -> MIDI output (DESIGN.md 4.7). One message on one output port, in the order the engine
 * produced them: when a cue replaces another in its slot, the old note's off comes before the new
 * message. `bytes` is a complete channel voice message (never SysEx).
 */
export interface MidiCommand {
  kind: 'send'
  /** The instance the message belongs to; null for a test send from the Inspector. */
  instanceId: string | null
  /** Output port name (matched by name). */
  port: string
  bytes: number[]
}

/**
 * Engine -> the Spotify controller in main (DESIGN.md 4.9), in order. Like media commands, fades
 * are declarative: the controller steps Spotify's volume itself. Spotify plays one thing at a time
 * per account, so a starting Spotify cue takes over every live one (`takesOver`): the controller
 * switches what plays without pausing in between.
 */
export type SpotifyCommand =
  | { kind: 'start'; instanceId: string; cue: SpotifyCue; fadeInMs: number; fadeInCurve: Curve; takesOver: string[] }
  /** Step the volume down over `fadeOutMs`, pause, then put the device's volume back to the cue's level. */
  | { kind: 'fade-out'; instanceId: string; fadeOutMs: number; curve: Curve }
  /** Pause now (then put the volume back). */
  | { kind: 'stop'; instanceId: string }
  /** Panic: pause whatever a cue is playing, now. */
  | { kind: 'stop-all' }

export const MediaEventSchema = z.discriminatedUnion('kind', [
  /**
   * The cue is audible / its first frame is on screen. `positionMs` (video layers) is where in the
   * file that first frame is: the engine counts a video's media-derived end from this event, over
   * what is left of the cue's region after that position (DESIGN.md 4.3).
   */
  z.object({
    kind: z.literal('started'),
    instanceId: z.string(),
    durationMs: z.number().nonnegative().nullable(),
    positionMs: z.number().nonnegative().optional(),
  }),
  /** The media reached its natural end. */
  z.object({ kind: z.literal('ended'), instanceId: z.string() }),
  /** After a fade-out or stop. */
  z.object({ kind: z.literal('stopped'), instanceId: z.string() }),
  z.object({ kind: z.literal('error'), instanceId: z.string(), message: z.string().max(2_000) }),
  /** The instance keeps playing, but not as cued (e.g. a video whose sound has no working output). */
  z.object({ kind: z.literal('warning'), instanceId: z.string(), message: z.string().max(2_000) }),
  /** Playlist: a track started (0-based `index` in this GO's play order of `count` tracks; `name` is its file name). */
  z.object({
    kind: z.literal('track'),
    instanceId: z.string(),
    index: z.number().int().nonnegative().max(1_000_000),
    count: z.number().int().nonnegative().max(1_000_000),
    name: z.string().max(1_000),
  }),
])
export type MediaEvent = z.infer<typeof MediaEventSchema>

export type InstanceState = 'prewait' | 'fading-in' | 'running' | 'fading-out'

/** Playlist: the track playing now. `number` counts from 1 in this GO's play order. */
export interface TrackInfo {
  name: string
  number: number
  count: number
}

export interface InstanceStatus {
  instanceId: string
  cueId: string
  sceneId: string
  type: Cue['type']
  name: string
  number: string
  /** The release rule in force when the instance was triggered. */
  releaseOnNextGo: boolean
  state: InstanceState
  /** Envelope value 0..1. For a light cue part-way through a dipless replacement, the highest fixture level. */
  level: number
  /** In prewait: time since the trigger. Afterwards: time since the cue started (left prewait). */
  elapsedMs: number
  /** In prewait: time until the cue starts. Afterwards: time until it is done, null if unknown. */
  remainingMs: number | null
  error: string | null
  /** Playlist only: the track playing now (null until the player reports one). Absent for other cues. */
  track?: TrackInfo | null
}

export interface EngineError {
  instanceId: string
  cueId: string
  sceneId: string
  name: string
  message: string
  /** Engine clock time of the failure. */
  atMs: number
  /** True when the cue was not stopped: it plays on, but not as cued. */
  warning?: boolean
}

export interface EngineStatus {
  /** null = the show has no cues to stand by on. cueId null = parked at the end of `sceneId`. */
  playhead: { sceneId: string; cueId: string | null } | null
  /** Live instances in the order they were fired. */
  instances: InstanceStatus[]
  lightMaster: number
  blackout: boolean
  /** The most recent instance failures (newest last, at most 20). Failed instances are already finished. */
  errors: EngineError[]
}

/** Mixed output for one fixture (DESIGN.md 4.6). All values 0..1 except cctK. */
export interface FixtureState {
  intensity: number
  r: number
  g: number
  b: number
  /** Set when the topmost contributing look entry is a CCT entry. */
  cctK: number | null
}
