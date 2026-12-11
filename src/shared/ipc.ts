// The typed IPC contract (DESIGN.md section 6). Every payload that crosses into main has a Zod
// schema here and is validated by main before use. Results and events are typed only (main is trusted).

import { z } from 'zod'
import type { EngineStatus, FixtureState, MediaCommand } from './engine'
import { MediaEventSchema } from './engine'
import type { InvokeChannel, SendChannel, EventChannel } from './ipcChannels'
import type { ShowProblem } from './problems'
import type { ScriptLoadResult } from './script'
import type { PlaylistTrack } from './playlist'
import { MediaKindSchema, MIDI_CHANNEL_MAX, MIDI_CHANNEL_MIN, ShowSchema, SpotifyCueSchema, type AudioCue, type MediaKind, type MediaRef, type Show, type VideoCue } from './schema'
import type { SpotifyConnectResult, SpotifyStatus, SpotifyTestResult } from './spotify'

export * from './ipcChannels'

// ---------- shared result shapes ----------

export interface ShowState {
  show: Show
  /** Absolute path of the show file, null while untitled. */
  filePath: string | null
  dirty: boolean
  problems: ShowProblem[]
}

/** Application menu items that run in the control window, through the same handlers as its buttons. */
export type MenuCommand = 'new' | 'open' | 'save' | 'saveAs' | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'shortcuts'

/**
 * Why `show.changed` fired: the echo of an accepted `show.replace`, New, Open, a Save that changed
 * the file path or media paths ('save' / 'saveAs'), or the show given on the command line.
 */
export type ShowChangeCause = 'replace' | 'new' | 'open' | 'save' | 'saveAs' | 'launch'

/**
 * `media.reprobe`: the cue's ref with its length and size read again (same path and kind). `ref`
 * has nulls and `error` says why when they still cannot be read. `ok: false` when the cue has no
 * media in the loaded show, or its path cannot be resolved (an untitled show with a relative path).
 */
export type ReprobeResult = { ok: true; ref: MediaRef; error: string | null } | { ok: false; error: string }

/**
 * `playlist.list`: the audio files of a playlist cue's folder (main reads the loaded show's folder;
 * never a path from a renderer). `tracks` are file names in name order; `truncated` when the folder
 * had more than MAX_PLAYLIST_TRACKS. `folder` is the stored folder path the answer is for.
 */
export type PlaylistListResult =
  | { ok: true; folder: string; tracks: string[]; truncated: boolean }
  | { ok: false; folder: string | null; error: string }

/** `playlist.pick`: the folder the operator chose (absolute; the control window stores it like a media path), or null when cancelled. */
export type PlaylistPickResult = { path: string } | null

export type ReplaceResult = { ok: true } | { ok: false; error: string }
export type OpenResult = { ok: true; state: ShowState } | { ok: false; canceled: true } | { ok: false; canceled: false; error: string }
export type SaveResult = { ok: true; filePath: string } | { ok: false; canceled: true } | { ok: false; canceled: false; error: string }

export interface DisplayInfo {
  id: number
  label: string
  primary: boolean
  bounds: { x: number; y: number; width: number; height: number }
  scaleFactor: number
}

export interface SerialPortInfo {
  path: string
  manufacturer: string | null
  serialNumber: string | null
  /** Lower-case 4-digit hex, e.g. '0403'. null when the OS does not report it. */
  vendorId: string | null
  productId: string | null
  /** Human-readable name for pickers, e.g. "FTDI FT232R (0403:6001) - ttyUSB0". */
  label: string
}

/** One IPv4 address of a local network interface (system.networkInterfaces), for an output's interface picker. */
export interface NetworkInterfaceInfo {
  /** OS interface name, e.g. 'eth0', 'en0', 'Ethernet 2'. */
  name: string
  address: string
  netmask: string
  /** Directed-broadcast address of the interface's network. */
  broadcast: string
  /** Loopback and similar. */
  internal: boolean
}

/**
 * What lighting.testOutput proved. 'sending': the OS accepted the network packet (nothing confirms
 * that a receiver got it). 'port-accepting': the serial port is open and a frame was written to it.
 */
export type TestOutputProof = 'sending' | 'port-accepting'

export type TestOutputResult = { ok: true; proof: TestOutputProof; message: string } | { ok: false; error: string }

/**
 * lighting.identify. `ok: true` only says the flash was requested: nothing confirms that the light
 * showed it. `ok: false`: something known here stops it (blackout, an output that is off or not
 * working, a fixture that is not patched, a Bluetooth light that is not connected) and nothing was
 * requested.
 */
export type IdentifyResult = { ok: true; message: string } | { ok: false; error: string }

/**
 * The MIDI output (DESIGN.md 4.7 and 6), as main knows it from the window that hosts Web MIDI.
 * `host`: 'starting' until that window has reported (and while it is being recreated), 'ready'
 * once it has, 'unavailable' when there is no MIDI here at all (`error` says why: Web MIDI refused
 * or missing, or no host window in this run). `outputs`: names of the output ports connected now.
 */
export interface MidiStatus {
  host: 'starting' | 'ready' | 'unavailable'
  error: string | null
  outputs: string[]
  /**
   * Note-offs the host could not deliver because their port was gone, per port: they are sent as
   * soon as that port is back (a look turned off while its interface was unplugged goes off then).
   */
  waitingOffs: Array<{ port: string; count: number }>
}

/** `midi.test`: the message went to the port (nothing confirms a receiver acted on it), or why not. */
export type MidiTestResult = { ok: true; port: string; message: string } | { ok: false; error: string }

/** Main -> MIDI host window (the hidden audio window). */
export type MidiHostCommand =
  /**
   * Send one complete channel message to the port with this name. When it cannot be delivered the
   * host answers `midi.failed` with `instanceId` (null for an Inspector test send); a note-off for a
   * note it had turned on is kept and sent when the port is back.
   */
  | {
      kind: 'send'
      instanceId: string | null
      port: string
      bytes: number[]
      /**
       * A note-off main sends again because the host it was first handed to went away. Kept for
       * its port when the port is missing, even though this host never turned that note on.
       */
      replay?: boolean
    }
  /** The port names the show uses: open them now, and again whenever one (re)appears. */
  | { kind: 'want'; ports: string[] }
  /** Ask the system for its MIDI ports again, then answer `midi.state` with this `refreshId`. */
  | { kind: 'refresh'; refreshId: number }
  /** Answer `midi.ack` once everything before this is sent; `allOff` first turns off every note still on. */
  | { kind: 'flush'; requestId: number; allOff: boolean }

// ---------- invoke: request schemas ----------

const none = z.undefined()

/**
 * A MIDI message from a renderer (`midi.test`): exact integers in range, never clamped. Show files
 * clamp on load (section 3); a test send that is out of range is refused instead, so the port never
 * gets a different note from the one asked for.
 */
const midiInt = (min: number, max: number) => z.number().int().min(min).max(max)
const midiChannelExact = midiInt(MIDI_CHANNEL_MIN, MIDI_CHANNEL_MAX)
export const MidiMessageExactSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('note'), channel: midiChannelExact, note: midiInt(0, 127), velocity: midiInt(1, 127) }),
  z.object({ kind: z.literal('control-change'), channel: midiChannelExact, controller: midiInt(0, 127), value: midiInt(0, 127) }),
  z.object({ kind: z.literal('program-change'), channel: midiChannelExact, program: midiInt(0, 127) }),
])
const cueIdPayload = z.object({ cueId: z.string().min(1) })
const instanceIdPayload = z.object({ instanceId: z.string().min(1) })

export const invokeRequestSchemas = {
  'show.get': none,
  /** The control window's working copy. Validated and normalised; a bad payload leaves the current show untouched. */
  'show.replace': ShowSchema,
  'show.new': none,
  /** Shows a file dialog. Paths are never taken from a renderer. */
  'show.open': none,
  /** Saves to the current file, or behaves like saveAs when untitled. */
  'show.save': none,
  /** Shows a save dialog. */
  'show.saveAs': none,
  /** Shows a file dialog and probes the picked file. */
  'media.pick': z.object({ kind: MediaKindSchema }),
  /** Reads the length (and size) of a cue's media again. The path is taken from the loaded show. */
  'media.reprobe': z.object({ cueId: z.string().min(1).max(200) }),
  'transport.go': none,
  'transport.fire': cueIdPayload,
  'transport.setPlayhead': z.object({ cueId: z.string().min(1).nullable() }),
  'transport.release': instanceIdPayload.extend({ manualFade: z.boolean().optional() }),
  'transport.stop': instanceIdPayload,
  /** Playlist: crossfade to the next track now (ignored for other cues and while fading out). */
  'transport.skip': instanceIdPayload,
  'transport.stopAll': none,
  'transport.panic': none,
  'transport.setLightMaster': z.object({ level: z.number().min(0).max(1) }),
  'transport.setBlackout': z.object({ on: z.boolean() }),
  'transport.status': none,
  'system.displays': none,
  'system.serialPorts': none,
  'system.networkInterfaces': none,
  'lighting.testOutput': z.object({ outputId: z.string().min(1) }),
  'lighting.identify': z.object({ fixtureId: z.string().min(1) }),
  /** Start or stop the 10 Hz `lighting.frame` event for the sending window. */
  'lighting.subscribeFrames': z.object({ on: z.boolean() }),
  /**
   * Re-point stored media paths between show locations (null means an unsaved show)
   * with main's own rule (src/main/show/paths.ts). Pure path arithmetic; no file is touched.
   */
  'show.mapMediaPaths': z.object({
    paths: z.array(z.string().min(1).max(4_096)).max(20_000),
    from: z.string().min(1).max(4_096).nullable(),
    to: z.string().min(1).max(4_096).nullable(),
  }),
  /** Which media files of the loaded show cannot be read right now (main resolves the paths itself). */
  'media.check': none,
  /** Shows a file dialog for the show's script and reads the picked file. */
  'script.pick': none,
  /** Reads the loaded show's script again (the path comes from main's copy of the show). */
  'script.load': none,
  /** The MIDI output's state now. */
  'midi.status': none,
  /** Ask the system for its MIDI output ports again; answers the new state (bounded wait). */
  'midi.refresh': none,
  /**
   * Inspector "Send" / "Send off": send a message now without firing any cue. `outputName` null =
   * the show's output. `off`: the note's off (velocity 0); refused for other kinds.
   */
  'midi.test': z.object({ message: MidiMessageExactSchema, outputName: z.string().min(1).max(512).nullable(), off: z.boolean().default(false) }),
  /** Shows a folder dialog for a playlist cue. The path comes from the dialog, never from a renderer. */
  'playlist.pick': none,
  /** Lists the audio files of a playlist cue's folder. The folder is taken from the loaded show. */
  'playlist.list': z.object({ cueId: z.string().min(1).max(200) }),
  /** This computer's Spotify connection (DESIGN.md 4.9). Tokens never leave main. */
  'spotify.status': none,
  /** The Client ID of the operator's own Spotify app ('' = none). A different one forgets the sign-in. */
  'spotify.setClientId': z.object({ clientId: z.string().trim().max(64).regex(/^[A-Za-z0-9]*$/, 'A Client ID is letters and digits only') }),
  /** Open the browser sign-in and wait for it (at most 3 minutes). */
  'spotify.connect': none,
  'spotify.cancelConnect': none,
  /** Forget the sign-in on this computer. */
  'spotify.disconnect': none,
  /** List the account's Spotify Connect devices again. */
  'spotify.devices': none,
  /** Names of playlists / albums (normalised `spotify:` URIs) for the cue list; unknown ones are null. */
  'spotify.lookup': z.object({ uris: z.array(z.string().max(200)).max(200) }),
  /** The Inspector's "Test on device": play the cue's playlist now, without firing the cue. */
  'spotify.test': z.object({ cue: SpotifyCueSchema }),
  'spotify.testStop': none,
} as const satisfies Record<InvokeChannel, z.ZodType>

export interface InvokeResults {
  'show.get': ShowState
  'show.replace': ReplaceResult
  'show.new': ShowState
  'show.open': OpenResult
  'show.save': SaveResult
  'show.saveAs': SaveResult
  /** null when the dialog was cancelled. */
  /** A picked file keeps its absolute path until the control window inserts it. */
  'media.pick': MediaRef | null
  'media.reprobe': ReprobeResult
  'transport.go': void
  'transport.fire': void
  'transport.setPlayhead': void
  'transport.release': void
  'transport.stop': void
  'transport.skip': void
  'transport.stopAll': void
  'transport.panic': void
  'transport.setLightMaster': void
  'transport.setBlackout': void
  'transport.status': EngineStatus
  'system.displays': DisplayInfo[]
  'system.serialPorts': SerialPortInfo[]
  'system.networkInterfaces': NetworkInterfaceInfo[]
  'lighting.testOutput': TestOutputResult
  'lighting.identify': IdentifyResult
  'lighting.subscribeFrames': void
  /** stored path -> stored path relative to `to` (unchanged when it cannot be resolved). */
  'show.mapMediaPaths': Record<string, string>
  'media.check': MediaCheckResult
  /** null when cancelled. Otherwise includes the absolute picked path and its content or read error. */
  'script.pick': ScriptLoadResult | null
  /** null when the loaded show has no script. */
  'script.load': ScriptLoadResult | null
  'midi.status': MidiStatus
  'midi.refresh': MidiStatus
  'midi.test': MidiTestResult
  'playlist.pick': PlaylistPickResult
  'playlist.list': PlaylistListResult
  'spotify.status': SpotifyStatus
  'spotify.setClientId': SpotifyStatus
  'spotify.connect': SpotifyConnectResult
  'spotify.cancelConnect': void
  'spotify.disconnect': SpotifyStatus
  'spotify.devices': SpotifyStatus
  'spotify.lookup': Record<string, string | null>
  'spotify.test': SpotifyTestResult
  'spotify.testStop': SpotifyTestResult
}

/** Cues of the loaded show whose media file cannot be read (missing, unreadable, or unresolvable). */
export interface MediaCheckResult {
  missing: Array<{ cueId: string; path: string }>
  /** False when the check ran out of time; `missing` then lists what was found so far. */
  complete: boolean
}

/** The validated payload main receives. */
export type InvokeRequest<C extends InvokeChannel> = z.output<(typeof invokeRequestSchemas)[C]>
/** What a renderer may pass (before defaults and clamping). */
export type InvokeInput<C extends InvokeChannel> = z.input<(typeof invokeRequestSchemas)[C]>
export type InvokeArgs<C extends InvokeChannel> = InvokeInput<C> extends undefined ? [] : [payload: InvokeInput<C>]
export type InvokeResult<C extends InvokeChannel> = InvokeResults[C]

// ---------- send: renderer -> main ----------

export const BleConnectionSchema = z.enum(['disconnected', 'connecting', 'connected', 'error'])
export type BleConnection = z.infer<typeof BleConnectionSchema>

export const sendPayloadSchemas = {
  /** BLE bridge -> main: connection status of one Bluetooth fixture. */
  'ble.state': z.object({
    fixtureId: z.string().min(1),
    connection: BleConnectionSchema,
    message: z.string().max(2_000).nullable(),
  }),
  /**
   * Bluetooth chooser -> main: the operator picked a device from a `ble.devices` list (or cancelled
   * with null). Main only accepts a deviceId from the list it last sent for that request.
   */
  'ble.chooseDevice': z.object({
    requestId: z.number().int().nonnegative(),
    deviceId: z.string().min(1).max(512).nullable(),
  }),
  /**
   * Control window -> main: the answer to `show.flushRequest`. `unapplied` is true when the working
   * copy holds edits main rejected (they cannot be saved). Also the answer to a `show.changed` that
   * carries `replaced` (its value as `requestId`, `unapplied` false).
   */
  'show.flushed': z.object({ requestId: z.number().int().nonnegative(), unapplied: z.boolean() }),
  /** Control window -> main: outstanding edits and whether native Edit commands belong to a text field. */
  'show.pending': z.object({ pending: z.boolean(), unapplied: z.boolean(), editingText: z.boolean().default(false) }),
  /** Audio / output windows -> main: answers to `media.command`. */
  'media.event': MediaEventSchema,
  /** Audio window -> main: the answer to one `media.probe`. Unknown values are null. */
  'media.probeResult': z.object({
    requestId: z.string().min(1).max(100),
    durationMs: z.number().nonnegative().nullable(),
    width: z.number().int().positive().max(100_000).nullable(),
    height: z.number().int().positive().max(100_000).nullable(),
    error: z.string().max(2_000).nullable(),
  }),
  /**
   * MIDI host (audio window) -> main: Web MIDI's state. Sent when the page starts, whenever a port
   * comes or goes, and as the answer to a `refresh` (with its `refreshId`).
   */
  'midi.state': z.object({
    available: z.boolean(),
    error: z.string().max(2_000).nullable(),
    outputs: z.array(z.string().max(512)).max(512),
    refreshId: z.number().int().nonnegative().nullable().default(null),
    waitingOffs: z.array(z.object({ port: z.string().max(512), count: z.number().int().nonnegative().max(1_000_000) })).max(512).default([]),
  }),
  /** MIDI host -> main: a message it could not deliver (port gone, send refused). */
  'midi.failed': z.object({ instanceId: z.string().min(1).max(200).nullable(), port: z.string().max(512), message: z.string().max(2_000) }),
  /** MIDI host -> main: everything up to the `flush` with this id has been handed to the system. */
  'midi.ack': z.object({ requestId: z.number().int().nonnegative() }),
} as const satisfies Record<SendChannel, z.ZodType>

export type SendPayload<C extends SendChannel> = z.input<(typeof sendPayloadSchemas)[C]>
export type SendRequest<C extends SendChannel> = z.output<(typeof sendPayloadSchemas)[C]>

// ---------- events: main -> renderer ----------

export interface OutputHealth {
  ok: boolean
  error: string | null
  /**
   * 'off': the output is switched off in the show (no driver, nothing sent).
   * 'opening': driver starting. 'ok': frames are going out. 'failing': the driver is open and keeps
   * sending every frame but sends fail (e.g. network unreachable); it turns 'ok' on the first send
   * that succeeds. 'retrying': the driver failed and is closed; next attempt in `retryInMs`.
   */
  state: 'off' | 'opening' | 'ok' | 'failing' | 'retrying'
  retryInMs: number | null
}

/** A DMX fixture the output loop skipped (missing output/profile, past channel 512) or overlapped. */
export type PatchProblemKind = 'overlap' | 'overflow' | 'missing-output' | 'missing-profile' | 'empty-profile'

/**
 * A DMX fixture the output loop skipped or overlapped. Structured, so the UI never parses wording;
 * `message` is for people and uses fixture and output names. An overlap is reported once on each of
 * the two fixtures (`overlapRole` says which one wins the shared channels).
 */
export interface PatchProblem {
  kind: PatchProblemKind
  fixtureId: string
  /** overlap: the other fixture. */
  otherFixtureId: string | null
  /** The fixture's output (may be an id that is not in the show, for missing-output). */
  outputId: string | null
  profileId: string | null
  /** 1-based DMX channels concerned: the fixture's span (overflow) or the shared span (overlap). */
  firstChannel: number | null
  lastChannel: number | null
  /** overlap: 'wins' for the later fixture in the patch (it gets the shared channels), else 'loses'. */
  overlapRole: 'wins' | 'loses' | null
  message: string
}

export interface LightingFrame {
  /** Engine clock time the frame was computed for. */
  timeMs: number
  fixtures: Record<string, FixtureState>
  /** Per DMX output id, the 512 channel values last sent. */
  universes: Record<string, Uint8Array>
  outputs: Record<string, OutputHealth>
  /** Patch problems of the current show (computed when the show changes). */
  patch: PatchProblem[]
  /** Bluetooth fixtures: connection as last reported by the control window's bridge. */
  ble: Record<string, { connection: BleConnection; message: string | null }>
}

export interface BleCommand {
  fixtureId: string
  driver: 'neewer'
  deviceName: string | null
  /** The saved Bluetooth id of the unit (see FixtureSchema), null when only the name is known. */
  deviceId: string | null
  variant: string | null
  state: FixtureState
  /** The engine's blackout is on: the bridge must not light this fixture for a test flash either. */
  blackout: boolean
}

/**
 * Main -> control: the ids of every Bluetooth fixture in the loaded show, sent whenever that set
 * changes (and after the window loads). The bridge disconnects and forgets every other light.
 */
export interface BleFixtureRoster {
  fixtureIds: string[]
}

/** Main -> control: devices found by a pending `navigator.bluetooth.requestDevice()` scan. */
export interface BleDeviceList {
  requestId: number
  devices: Array<{ deviceId: string; deviceName: string }>
  /** true once the request was answered, cancelled or timed out (devices is then empty). */
  done: boolean
}

/**
 * What the audio and output windows receive. Identical to the engine's MediaCommand except that
 * `play` carries the `cue-media://` URL for the cue's file (null when the file cannot be served),
 * and a playlist's `play` carries its tracks in name order (each with its URL; `url` is null).
 */
export type RendererMediaCommand =
  | Exclude<MediaCommand, { kind: 'play' | 'preload' }>
  | (Extract<MediaCommand, { kind: 'play' }> & { url: string | null; tracks?: PlaylistTrack[] })
  | (Extract<MediaCommand, { kind: 'preload' }> & { items: PreloadItem[] })

/**
 * One standby cue a player should warm, resolved by main (a renderer cannot map cue ids to files).
 * A `preload` lists the items for the receiving window only; anything warmed earlier and not listed
 * again may be released.
 */
export interface PreloadItem {
  cueId: string
  cue: AudioCue | VideoCue
  url: string
}

/** Main -> audio window: read the duration (and size) of a file the operator just picked. */
export interface MediaProbeRequest {
  requestId: string
  url: string
  kind: MediaKind
}

export interface EventPayloads {
  /**
   * `moved` is set for `saveAs`: the show file path before and after (to re-point relative media paths).
   * `replaced` is set when main replaced the show without the control window asking (a show opened
   * from the OS): the control window answers `show.flushed` with it as `requestId` in the same step
   * in which it takes the show, and main drops the edits that reach it before that answer.
   */
  'show.changed': ShowState & { cause: ShowChangeCause; moved?: { from: string | null; to: string }; replaced?: number }
  /** The application menu (main) asks the control window to run one of its actions. */
  'menu.command': { command: MenuCommand }
  /** Main is about to decide whether closing needs Save / Don't Save / Cancel: send pending edits, then answer `show.flushed`. */
  'show.flushRequest': { requestId: number }
  'show.dirty': { dirty: boolean }
  'engine.status': EngineStatus
  'lighting.frame': LightingFrame
  'ble.command': BleCommand
  'ble.fixtures': BleFixtureRoster
  'ble.devices': BleDeviceList
  'media.command': RendererMediaCommand
  'media.probe': MediaProbeRequest
  /** Main -> the MIDI host window (the hidden audio window). */
  'midi.command': MidiHostCommand
  /** Main -> control: the MIDI output's state, whenever it changes. */
  'midi.status': MidiStatus
  /** Main -> control: this computer's Spotify connection, whenever it changes. */
  'spotify.status': SpotifyStatus
}
export type EventPayload<C extends EventChannel> = EventPayloads[C]

// ---------- the API exposed to renderers as window.cue ----------

export interface CueApi {
  invoke<C extends InvokeChannel>(channel: C, ...args: InvokeArgs<C>): Promise<InvokeResult<C>>
  send<C extends SendChannel>(channel: C, payload: SendPayload<C>): void
  /** Subscribe to a main -> renderer event. Returns an unsubscribe function. */
  on<C extends EventChannel>(channel: C, listener: (payload: EventPayload<C>) => void): () => void
  readonly platform: string
}
