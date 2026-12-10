// The show model (DESIGN.md section 3) as Zod schemas. The inferred output types are the contract.
//
// Numeric fields are clamped to their range on load instead of being rejected for being slightly out.
// Integer fields are rounded. Optional-looking fields that a hand-written file may omit carry defaults,
// so the *input* type is a little looser than the output type, but the output type is exactly the
// interfaces in DESIGN.md.

import { z } from 'zod'
import { normaliseSpotifyLink } from './spotify'

export const SHOW_FILE_VERSION = 1 as const
export const SHOW_FILE_EXTENSION = '.cueshow'

/** Upper bound for any time value in a show: 24 hours. */
export const MAX_TIME_MS = 86_400_000

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v))

/** A finite number clamped into [min, max]. */
export const clamped = (min: number, max: number) => z.number().transform((v) => clamp(v, min, max))
/** A finite number rounded and clamped into [min, max]. */
export const clampedInt = (min: number, max: number) =>
  z.number().transform((v) => clamp(Math.round(v), min, max))

const timeMs = clamped(0, MAX_TIME_MS)
const id = z.string().min(1, 'id must not be empty')
const nullableColor = z.string().nullable().default(null)

export const CurveSchema = z.enum(['linear', 's-curve', 'ease-in', 'ease-out'])
export type Curve = z.infer<typeof CurveSchema>

export const ShowSettingsSchema = z.object({
  goDebounceMs: clamped(0, 5_000).default(250),
  panicFadeMs: clamped(0, 60_000).default(1_500),
  audioOutputDeviceId: z.string().nullable().default(null),
  autoAdvanceScenes: z.boolean().default(true),
  /**
   * The MIDI output port MIDI cues send to unless they name their own, matched by the port's name.
   * null = no MIDI output chosen. Files without it load as null.
   */
  midiOutputName: z.string().min(1).nullable().default(null),
})
export type ShowSettings = z.infer<typeof ShowSettingsSchema>

export const CueReleaseSchema = z.discriminatedUnion('on', [
  z.object({ on: z.literal('none') }),
  z.object({ on: z.literal('next-go') }),
  z.object({ on: z.literal('replaced') }),
  z.object({ on: z.literal('scene-change') }),
  z.object({ on: z.literal('cue-start'), cueId: z.string() }),
])
export type CueRelease = z.infer<typeof CueReleaseSchema>

export const CueTriggerSchema = z.enum(['go', 'with-previous', 'after-previous'])
export type CueTrigger = z.infer<typeof CueTriggerSchema>

export const CueTimingSchema = z.object({
  preWaitMs: timeMs.default(0),
  fadeInMs: timeMs.default(0),
  fadeInCurve: CurveSchema.default('linear'),
  fadeOutMs: timeMs.default(0),
  fadeOutCurve: CurveSchema.default('linear'),
  durationMs: timeMs.nullable().default(null),
})
export type CueTiming = z.infer<typeof CueTimingSchema>

export const MediaKindSchema = z.enum(['audio', 'video', 'image'])
export type MediaKind = z.infer<typeof MediaKindSchema>

export const MediaRefSchema = z.object({
  path: z.string().min(1, 'media path must not be empty'),
  kind: MediaKindSchema,
  durationMs: timeMs.nullable().default(null),
  width: clampedInt(0, 65_535).nullable().default(null),
  height: clampedInt(0, 65_535).nullable().default(null),
})
export type MediaRef = z.infer<typeof MediaRefSchema>

/** Pages (PDF, image) or blocks (lines of a text file, paragraphs of a Word file) a script may have. */
export const MAX_SCRIPT_BLOCKS = 1_000_000

/**
 * Where a cue sits in the show's script (DESIGN.md 3.4): `block` is the PDF page, image, text line
 * or Word paragraph (0-based), `y` how far down it the cue line is (0 = top, 1 = bottom).
 */
export const ScriptAnchorSchema = z.object({
  block: clampedInt(0, MAX_SCRIPT_BLOCKS),
  y: clamped(0, 1).default(0),
})
export type ScriptAnchor = z.infer<typeof ScriptAnchorSchema>

const cueBaseShape = {
  id,
  number: z.string().default(''),
  name: z.string().default(''),
  notes: z.string().default(''),
  color: nullableColor,
  enabled: z.boolean().default(true),
  start: z.object({ trigger: CueTriggerSchema }),
  timing: CueTimingSchema,
  release: CueReleaseSchema,
  /** Where the cue is marked in the show's script; null = not placed. */
  script: ScriptAnchorSchema.nullable().default(null),
}

export const VOLUME_DB_MIN = -60
export const VOLUME_DB_MAX = 12

export const AudioCueSchema = z.object({
  ...cueBaseShape,
  type: z.literal('audio'),
  media: MediaRefSchema.nullable(),
  volumeDb: clamped(VOLUME_DB_MIN, VOLUME_DB_MAX).default(0),
  pan: clamped(-1, 1).default(0),
  loop: z.boolean().default(false),
  inMs: timeMs.default(0),
  outMs: timeMs.nullable().default(null),
  outputDeviceId: z.string().nullable().default(null),
})
export type AudioCue = z.infer<typeof AudioCueSchema>

export const MAX_VIDEO_LAYER = 99

export const VideoCueSchema = z.object({
  ...cueBaseShape,
  type: z.literal('video'),
  media: MediaRefSchema.nullable(),
  outputId: z.string(),
  layer: clampedInt(0, MAX_VIDEO_LAYER).default(0),
  fit: z.enum(['contain', 'cover', 'stretch']).default('contain'),
  opacity: clamped(0, 1).default(1),
  volumeDb: clamped(VOLUME_DB_MIN, VOLUME_DB_MAX).default(0),
  loop: z.boolean().default(false),
  inMs: timeMs.default(0),
  outMs: timeMs.nullable().default(null),
  holdLastFrame: z.boolean().default(false),
})
export type VideoCue = z.infer<typeof VideoCueSchema>

export const RgbSchema = z.object({ r: clamped(0, 1), g: clamped(0, 1), b: clamped(0, 1) })
export type Rgb = z.infer<typeof RgbSchema>

export const CCT_MIN_K = 1_000
export const CCT_MAX_K = 20_000

export const LookEntrySchema = z.object({
  intensity: clamped(0, 1),
  color: RgbSchema.nullable().default(null),
  cctK: clamped(CCT_MIN_K, CCT_MAX_K).nullable().default(null),
})
export type LookEntry = z.infer<typeof LookEntrySchema>

export const LightCueSchema = z.object({
  ...cueBaseShape,
  type: z.literal('light'),
  look: z.record(z.string(), LookEntrySchema),
})
export type LightCue = z.infer<typeof LightCueSchema>

export const MIDI_CHANNEL_MIN = 1
export const MIDI_CHANNEL_MAX = 16
const midiChannel = clampedInt(MIDI_CHANNEL_MIN, MIDI_CHANNEL_MAX)
const midiData = clampedInt(0, 127)

/**
 * What a MIDI cue sends (DESIGN.md 3). Channels are 1..16 as people count them. A note's velocity
 * is 1..127: velocity 0 is how the note is turned off again (`offAtEnd`).
 */
export const MidiMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('note'), channel: midiChannel, note: midiData, velocity: clampedInt(1, 127).default(127) }),
  z.object({ kind: z.literal('control-change'), channel: midiChannel, controller: midiData, value: midiData }),
  z.object({ kind: z.literal('program-change'), channel: midiChannel, program: midiData }),
])
export type MidiMessage = z.infer<typeof MidiMessageSchema>
export type MidiMessageKind = MidiMessage['kind']

export const MidiCueSchema = z.object({
  ...cueBaseShape,
  type: z.literal('midi'),
  message: MidiMessageSchema,
  /** Note only: when the cue ends, send the same note with velocity 0. Ignored for other kinds. */
  offAtEnd: z.boolean().default(true),
  /** The output port's name; null = the show's `settings.midiOutputName`. */
  outputName: z.string().min(1).nullable().default(null),
})
export type MidiCue = z.infer<typeof MidiCueSchema>

export const MAX_CROSSFADE_MS = 60_000

/**
 * Pre-show / walk-in music (DESIGN.md 3): every audio file in one folder, one after another,
 * crossfading between tracks, looping the folder until released. The cue's own timing envelope
 * (pre-wait, fades, duration, release) applies to the playlist as a whole.
 */
export const PlaylistCueSchema = z.object({
  ...cueBaseShape,
  type: z.literal('playlist'),
  /** The folder, stored like MediaRef.path (relative to the show file when inside its folder). null = none chosen. */
  folder: z.string().min(1).nullable().default(null),
  /** 'shuffle': a new order every GO, no track twice until all have played. 'name': file name order. */
  order: z.enum(['shuffle', 'name']).default('shuffle'),
  /** Start over when the last track ends. Off: the cue ends after the last track. */
  loop: z.boolean().default(true),
  /** Overlap between one track and the next. 0 = back to back. */
  crossfadeMs: clamped(0, MAX_CROSSFADE_MS).default(3_000),
  volumeDb: clamped(VOLUME_DB_MIN, VOLUME_DB_MAX).default(0),
  outputDeviceId: z.string().nullable().default(null),
})
export type PlaylistCue = z.infer<typeof PlaylistCueSchema>
export type PlaylistOrder = PlaylistCue['order']

/**
 * A Spotify cue (DESIGN.md 4.9) remote-controls the operator's Spotify app: it starts a playlist or
 * album on a Spotify Connect device and fades Spotify's volume. Every field has a default, so a
 * hand-written file needs only the cue basics and `type`.
 */
export const SpotifyCueSchema = z.object({
  ...cueBaseShape,
  type: z.literal('spotify'),
  /**
   * The playlist or album, stored as `spotify:playlist:<id>` / `spotify:album:<id>` when the text
   * is a link we understand (pasted web links are normalised on load), else kept as typed so the
   * problem can be shown. '' = none yet.
   */
  playlist: z.string().max(2_000).default('').transform(normaliseSpotifyLink),
  /** The Spotify Connect device, by name (its id changes). null = whichever device is active. */
  deviceName: z.string().min(1).max(512).nullable().default(null),
  shuffle: z.boolean().default(false),
  /** The volume the cue fades to, 0..100 (Spotify's device volume). */
  volumePercent: clampedInt(0, 100).default(70),
  /** 'beginning': from the first track. 'resume': carry on where Spotify was if it is already on this playlist. */
  startFrom: z.enum(['beginning', 'resume']).default('beginning'),
})
export type SpotifyCue = z.infer<typeof SpotifyCueSchema>

export const CueSchema = z.discriminatedUnion('type', [AudioCueSchema, VideoCueSchema, LightCueSchema, MidiCueSchema, PlaylistCueSchema, SpotifyCueSchema])
export type Cue = z.infer<typeof CueSchema>
export type CueType = Cue['type']
/** Fields every cue has, whatever its type. */
export type CueBase = Pick<AudioCue, keyof typeof cueBaseShape>
/** Cues that play a media file. */
export type MediaCue = AudioCue | VideoCue

/** True for the cue types that play a media file (audio and video). */
export function isMediaCue<C extends Cue>(cue: C): cue is Extract<C, MediaCue> {
  return cue.type === 'audio' || cue.type === 'video'
}

/** Cues the hidden audio window plays: audio files and playlists. They share the audio replacement slot (4.5). */
export function isAudioLike<C extends Cue>(cue: C): cue is Extract<C, AudioCue | PlaylistCue> {
  return cue.type === 'audio' || cue.type === 'playlist'
}

/**
 * The stored path a cue refers to on disk (a media file, a playlist folder), or null. Every place
 * that resolves, checks, trusts or re-points a cue's path goes through this and withCuePath.
 */
export function cuePath(cue: Cue): string | null {
  if (isMediaCue(cue)) return cue.media?.path ?? null
  if (cue.type === 'playlist') return cue.folder
  return null
}

/** The cue with its stored path replaced (same object when it has none). */
export function withCuePath<C extends Cue>(cue: C, path: string): C {
  if (isMediaCue(cue)) return cue.media === null ? cue : { ...cue, media: { ...cue.media, path } }
  if (cue.type === 'playlist') return cue.folder === null ? cue : { ...cue, folder: path }
  return cue
}

export const SceneSchema = z.object({
  id,
  name: z.string().default(''),
  color: nullableColor,
  notes: z.string().default(''),
  cues: z.array(CueSchema).default([]),
})
export type Scene = z.infer<typeof SceneSchema>

export const VideoOutputSchema = z.object({
  id,
  name: z.string().default(''),
  /** null = a windowed preview on the primary display */
  displayId: z.number().int().nullable().default(null),
  fullscreen: z.boolean().default(false),
})
export type VideoOutput = z.infer<typeof VideoOutputSchema>

export const ARTNET_MAX_UNIVERSE = 32_767
export const SACN_MIN_UNIVERSE = 1
export const SACN_MAX_UNIVERSE = 63_999

export const DmxOutputSchema = z.discriminatedUnion('kind', [
  z.object({
    id,
    name: z.string().default(''),
    kind: z.literal('artnet'),
    /** Off = no socket and nothing sent. Files without it load as on; new outputs start off. */
    enabled: z.boolean().default(true),
    host: z.string().min(1),
    /** 15-bit Art-Net port-address */
    universe: clampedInt(0, ARTNET_MAX_UNIVERSE),
    /** IPv4 address of the local network interface to send from. null = the OS default route. */
    interfaceAddress: z.string().min(1).nullable().default(null),
  }),
  z.object({
    id,
    name: z.string().default(''),
    kind: z.literal('sacn'),
    enabled: z.boolean().default(true),
    universe: clampedInt(SACN_MIN_UNIVERSE, SACN_MAX_UNIVERSE),
    /** null = multicast */
    host: z.string().min(1).nullable().default(null),
    priority: clampedInt(0, 200).default(100),
    /** IPv4 address of the local network interface to send from. null = the OS default route. */
    interfaceAddress: z.string().min(1).nullable().default(null),
  }),
  z.object({
    id,
    name: z.string().default(''),
    kind: z.literal('enttec-pro'),
    enabled: z.boolean().default(true),
    portPath: z.string().min(1),
    /**
     * USB serial number of the interface that was on `portPath` when the port was chosen. When set,
     * the driver only opens a port that reports this serial number (a port name can move to another
     * device when USB is re-enumerated). null = port name only: files without it, typed ports, and
     * interfaces that report no serial number.
     */
    serialNumber: z.string().min(1).nullable().default(null),
  }),
])
export type DmxOutput = z.infer<typeof DmxOutputSchema>

export const DMX_UNIVERSE_SIZE = 512

export const FixtureSchema = z.discriminatedUnion('kind', [
  z.object({
    id,
    name: z.string().default(''),
    kind: z.literal('dmx'),
    outputId: z.string(),
    address: clampedInt(1, DMX_UNIVERSE_SIZE),
    profileId: z.string(),
  }),
  z.object({
    id,
    name: z.string().default(''),
    kind: z.literal('ble'),
    driver: z.literal('neewer'),
    deviceName: z.string().nullable().default(null),
    /**
     * The system's Bluetooth id (address) of the unit the operator picked, as the device chooser
     * reported it. Tells apart lights that advertise the same name. null = name only: files without
     * it, which need the operator to pick the unit once.
     */
    deviceId: z.string().min(1).nullable().default(null),
    variant: z.string().nullable().default(null),
  }),
])
export type Fixture = z.infer<typeof FixtureSchema>

export const ChannelRoleSchema = z.union([
  z.enum(['intensity', 'red', 'green', 'blue', 'white', 'amber', 'cct']),
  z.object({ fixed: clampedInt(0, 255) }),
])
export type ChannelRole = z.infer<typeof ChannelRoleSchema>

export const FixtureProfileSchema = z.object({
  id,
  name: z.string().default(''),
  channels: z.array(ChannelRoleSchema).min(1).max(DMX_UNIVERSE_SIZE),
})
export type FixtureProfile = z.infer<typeof FixtureProfileSchema>

/** The show's script document (PDF, Word, text or image), stored like a media path. */
/** Inclusive start / exclusive end in the source text's zero-based line coordinates. */
export const ScriptSceneRangeSchema = z.object({
  start: z.number().int().min(0).max(1_000_000),
  end: z.number().int().min(1).max(1_000_000),
}).refine(({ start, end }) => start < end, 'script scene range must not be empty')
export type ScriptSceneRange = z.infer<typeof ScriptSceneRangeSchema>

export const ScriptRefSchema = z.object({
  path: z.string().min(1, 'script path must not be empty'),
  /** Optional text-only display sections by scene ID. Cue anchors stay document-relative. */
  sceneRanges: z.record(z.string(), ScriptSceneRangeSchema).optional(),
})
export type ScriptRef = z.infer<typeof ScriptRefSchema>

/** The show schema without the cross-reference checks done in load.ts. */
export const ShowSchema = z.object({
  version: z.literal(SHOW_FILE_VERSION),
  id,
  name: z.string().default(''),
  settings: ShowSettingsSchema.default({
    goDebounceMs: 250,
    panicFadeMs: 1_500,
    audioOutputDeviceId: null,
    autoAdvanceScenes: true,
    midiOutputName: null,
  }),
  videoOutputs: z.array(VideoOutputSchema).default([]),
  lighting: z
    .object({
      outputs: z.array(DmxOutputSchema).default([]),
      fixtures: z.array(FixtureSchema).default([]),
      customProfiles: z.array(FixtureProfileSchema).default([]),
    })
    .default({ outputs: [], fixtures: [], customProfiles: [] }),
  scenes: z.array(SceneSchema).default([]),
  /** The script the operator follows along in; null = none. */
  script: ScriptRefSchema.nullable().default(null),
})
export type Show = z.infer<typeof ShowSchema>
/** What a show file or `show.replace` payload may look like before defaults and clamping. */
export type ShowInput = z.input<typeof ShowSchema>
