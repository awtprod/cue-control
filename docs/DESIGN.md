# Cue Control — design contract (v1)

A cross-platform show controller for live video and stage: audio, video and lighting cues fired from
one cue list, in the spirit of QLab but with two deliberate differences.

1. **One cue is one thing.** A cue carries its own complete life: pre-wait, fade in, how long it
   lives, fade out, and what ends it. There are no separate Fade or Stop cues. "Bring the music in
   over 3 s and take it out over 5 s when the next cue fires" is one cue with two numbers.
2. **Shows are split into scenes.** The operator works one scene at a time, never one endless list.

This document is the contract between the slices. If code and this document disagree, fix one of
them in the same change; do not let them drift.

## 1. Stack

- Electron (current stable) + electron-vite + TypeScript (strict) + React for windows.
- npm (not pnpm). Vitest for unit tests. Playwright (`_electron`) for end-to-end tests, run under
  `xvfb-run` on the Linux build host with `--no-sandbox`.
- Zod validates every show file and every IPC payload that crosses into the main process.
- Native modules: only `serialport` (N-API prebuilds for all three platforms). Nothing else native.
- Targets: Windows, macOS, Linux. No platform-specific code paths without a fallback.

## 2. Processes

| Process | Role |
|---|---|
| **main** | Source of truth. Owns the show (load/save/validate), the cue engine, the lighting mixer and DMX output loop, window management, the media file protocol. The show must keep running if any window reloads. |
| **control** window | The operator UI (React). Sends intents, renders status. Also hosts the Bluetooth bridge, because Web Bluetooth pairing needs a user gesture in a visible window. |
| **audio** window | Hidden. Plays audio cues with Web Audio. Fades are scheduled on the audio thread, never in a JS loop. |
| **output** windows | One per video output, fullscreen on its display (or windowed for preview). Plays video and image cues as stacked layers. Fades run on the compositor (Web Animations), never in a JS loop. |

Rule: the main process never blocks on a renderer, and a slow or reloading UI must not stall a fade.
That is why the engine and the DMX loop live in main and media fades are handed to the renderer as
declarative envelopes ("fade to 1 over 3000 ms, s-curve") rather than per-frame values.

## 3. Show model

The show file is JSON, extension `.cueshow`, validated by Zod on load. `version: 1`. Unknown
versions are refused with a clear message, never half-loaded. Saves are atomic (write a temp file
beside the target, fsync, rename).

```ts
type Curve = 'linear' | 's-curve' | 'ease-in' | 'ease-out'

interface Show {
  version: 1
  id: string
  name: string
  settings: {
    goDebounceMs: number            // ignore a second GO inside this window. default 250
    panicFadeMs: number             // "stop all" fade time. default 1500
    audioOutputDeviceId: string | null   // null = system default
    autoAdvanceScenes: boolean      // GO past a scene's last step moves standby to the next scene. default true
  }
  videoOutputs: VideoOutput[]
  lighting: {
    outputs: DmxOutput[]
    fixtures: Fixture[]
    customProfiles: FixtureProfile[]
  }
  scenes: Scene[]
}

interface Scene { id: string; name: string; color: string | null; notes: string; cues: Cue[] }

interface CueBase {
  id: string
  number: string                    // free-text label shown in the list, e.g. "12" or "12.5". may be ''
  name: string
  notes: string
  color: string | null
  enabled: boolean                  // disabled cues are skipped (treated as started and finished instantly)
  start: { trigger: 'go' | 'with-previous' | 'after-previous' }
  timing: {
    preWaitMs: number               // delay between the trigger and the cue actually starting
    fadeInMs: number;  fadeInCurve: Curve
    fadeOutMs: number; fadeOutCurve: Curve
    durationMs: number | null       // total live time, fade-in start to fade-out end. null = natural (see 4.3)
  }
  release: CueRelease               // what ends the cue early (see 4.4)
}

type CueRelease =
  | { on: 'none' }
  | { on: 'next-go' }
  | { on: 'replaced' }              // the next cue that occupies the same slot starts (see 4.5)
  | { on: 'scene-change' }
  | { on: 'cue-start'; cueId: string }

interface MediaRef {
  path: string                      // relative to the show file's folder when inside it, else absolute
  kind: 'audio' | 'video' | 'image'
  durationMs: number | null         // probed when the file is added. null for images or unknown
  width: number | null; height: number | null
}

interface AudioCue extends CueBase {
  type: 'audio'
  media: MediaRef | null
  volumeDb: number                  // -60..+12, -60 means silent
  pan: number                       // -1..1
  loop: boolean
  inMs: number                      // trim in
  outMs: number | null              // trim out, null = end of file
  outputDeviceId: string | null     // null = show default
}

interface VideoCue extends CueBase {
  type: 'video'
  media: MediaRef | null            // video or image
  outputId: string
  layer: number                     // 0 = opaque base layer (black-backed). >=1 = transparent overlays, higher on top
  fit: 'contain' | 'cover' | 'stretch'
  opacity: number                   // 0..1 at full level
  volumeDb: number
  loop: boolean
  inMs: number
  outMs: number | null
  holdLastFrame: boolean            // at the natural end, stay up on the last frame until released
}

interface LightCue extends CueBase {
  type: 'light'
  look: Record<string /* fixtureId */, LookEntry>
}
interface LookEntry {
  intensity: number                 // 0..1
  color: { r: number; g: number; b: number } | null   // 0..1 each. null = white / not applicable
  cctK: number | null               // white colour temperature. when set it wins over `color`
}

type Cue = AudioCue | VideoCue | LightCue

interface VideoOutput { id: string; name: string; displayId: number | null; fullscreen: boolean }
// displayId null = a windowed preview on the primary display

type DmxOutput =
  | { id: string; name: string; kind: 'artnet'; host: string; universe: number }       // port-address 0..32767, host may be broadcast
  | { id: string; name: string; kind: 'sacn'; universe: number; host: string | null; priority: number } // null host = multicast
  | { id: string; name: string; kind: 'enttec-pro'; portPath: string }
// one output = one DMX universe

type Fixture =
  | { id: string; name: string; kind: 'dmx'; outputId: string; address: number /* 1..512 */; profileId: string }
  | { id: string; name: string; kind: 'ble'; driver: 'neewer'; deviceName: string | null; variant: string | null }

type ChannelRole = 'intensity' | 'red' | 'green' | 'blue' | 'white' | 'amber' | 'cct' | { fixed: number }
interface FixtureProfile { id: string; name: string; channels: ChannelRole[] }
```

Built-in profiles (ids are stable, they are stored in show files): `dimmer` (intensity),
`rgb`, `rgbw`, `dimmer-rgb`, `dimmer-rgbw`, `rgba`, `dimmer-cct`. A profile with no `intensity`
channel multiplies intensity into its colour channels. A profile with no colour channels ignores
colour. Custom profiles use the same channel-role list.

Defaults for a new cue: audio `release none`, fades 0/0. Video `release replaced`, fades 0/0,
layer 0, fit contain. Light `release replaced`, fades 2000/2000 s-curve, duration null.

Validation rules beyond types: ids unique across the show; `cue-start` and `outputId` and
`fixtureId` references may dangle (the file must still load) but are reported as cue problems;
numeric fields are clamped to their ranges on load, never rejected for being slightly out.

## 4. Engine semantics

The engine is pure TypeScript with no Electron imports. Time comes from an injected monotonic clock
and the engine advances only through `tick(nowMs)`, so tests drive it with a fake clock.

### 4.1 Steps and the playhead

A **step** is a cue whose trigger is `go` plus every following cue up to the next `go` cue. The
**playhead** ("standby") points at the cue the next GO will fire.

- `GO` fires the playhead cue and, through chaining, its followers; then the playhead moves to the
  next enabled `go` cue. Past the scene's last step it moves to the first step of the next scene
  when `autoAdvanceScenes` is on, else it parks at "end of scene".
- `with-previous`: triggered at the same moment the previous cue in the list is triggered.
- `after-previous`: triggered when the previous cue in the list finishes (reaches `done` by any
  route except panic or stop-all).
- A cue's own `preWaitMs` runs after its trigger, so "with previous, 2 s later" is `with-previous`
  plus `preWaitMs: 2000`.
- `fire(cueId)` fires any cue (and its followers) without moving the playhead. Many cues may run at
  once, of the same or different types; there is no limit and no implicit stopping other than
  release rules.
- Firing a cue that already has a live instance restarts it (the old instance is cut).
- A second GO inside `goDebounceMs` is ignored.

### 4.2 Instance lifecycle

Every fired cue becomes an instance holding a frozen copy of the cue as it was when fired (editing
the show never mutates a running instance):

`prewait -> fading-in -> running -> fading-out -> done`

`level` is the envelope value 0..1: the curve applied over the fade-in, 1 while running, the curve
applied downward over the fade-out. A fade-out that begins during a fade-in starts from the level
reached, not from 1.

### 4.3 Natural end

- Audio and video: the natural length is the trimmed media length (unknown for a looping cue).
  With `durationMs` set, that wins. The fade-out is timed to **finish at** the natural end, so it
  begins at `end - fadeOutMs`.
- Video with `holdLastFrame`, images, and lights with `durationMs: null` have no natural end. They
  live until released.
- If `fadeInMs + fadeOutMs` exceeds the live time, both are scaled down proportionally.
- If the media duration was never probed, the engine relies on the player's `ended` event and the
  cue ends with a cut.

### 4.4 Release

A release starts the fade-out now, lasting the cue's own `fadeOutMs`. Whichever comes first wins:
the natural end or the release.

- `next-go`: the next GO, from anywhere.
- `replaced`: see 4.5.
- `scene-change`: a cue from a different scene than this instance's scene starts.
- `cue-start`: the named cue starts.
- Manual, from the active-cues panel: `release(instanceId)` (fade out) and `stop(instanceId)` (cut).
- `stopAll()` fades every instance over `panicFadeMs`. `panic()` cuts everything at once and sends
  a blackout frame. Neither triggers `after-previous` followers; pending pre-waits are cancelled.

"Starts" in these rules means the moment the cue leaves `prewait`.

### 4.5 Replacement is dipless

A crossfade between two looks, or two full-screen videos, must not dip through black. So when
cue B starts and replaces cue A:

- **Slots.** Audio: one slot for all audio cues with `release: replaced`. Video: one slot per
  `outputId + layer`. Light: per fixture.
- **Light.** For each fixture both cues set, A holds its level until B's fade-in completes, then A
  drops that fixture. Fixtures only A sets fade out over A's own `fadeOutMs` starting when B starts.
  If B is released or stopped before it reaches full, A's held fixtures start A's own fade-out at
  that moment (no jump).
- **Video, layer 0.** A holds until B's fade-in completes, then A is cut. Same early-exit rule.
- **Video overlays (layer >= 1) and audio.** A fades out over its own `fadeOutMs` from the moment B
  starts. These are true crossfades and may overlap freely.

### 4.6 Light mixing

Each live light cue is a layer, ordered by start time (latest on top). For each fixture, composite
bottom to top: `value = value + (layerValue - value) * weight`, where weight is the layer's level
(or its held level under 4.5), applied to intensity and to colour separately. The floor under all
layers is intensity 0. Two global controls apply after mixing: `lightMaster` (0..1) and `blackout`.
`cctK` entries are converted to RGB for RGB fixtures; a Bluetooth light is driven in CCT mode when
the topmost contributing entry is a CCT entry.

The mixer output is `Map<fixtureId, FixtureState>` with
`FixtureState = { intensity, r, g, b, cctK | null }`, computed on demand for whatever time the
lighting loop asks for. It must be deterministic for a given time.

## 5. Ports between engine and the rest of main

```ts
interface Engine {
  setShow(show: Show): void                       // live edits. running instances are unaffected
  tick(nowMs: number): void
  go(): void
  fire(cueId: string): void
  setPlayhead(cueId: string | null): void
  release(instanceId: string): void
  stop(instanceId: string): void
  stopAll(): void
  panic(): void
  setLightMaster(level: number): void
  setBlackout(on: boolean): void
  lightFrame(nowMs: number): Map<string, FixtureState>
  status(): EngineStatus
  handleMediaEvent(e: MediaEvent): void
}

// engine -> media players. fades are declarative, executed by the renderer
type MediaCommand =
  | { kind: 'preload'; cueIds: string[] }                                   // warm the standby step
  | { kind: 'play'; instanceId: string; cue: AudioCue | VideoCue; fadeInMs: number; fadeInCurve: Curve }
  | { kind: 'fade-out'; instanceId: string; fadeOutMs: number; curve: Curve } // then stop and report 'stopped'
  | { kind: 'stop'; instanceId: string }                                    // cut now
  | { kind: 'stop-all' }

type MediaEvent =
  | { kind: 'started'; instanceId: string; durationMs: number | null }
  | { kind: 'ended'; instanceId: string }       // media reached its natural end
  | { kind: 'stopped'; instanceId: string }     // after a fade-out or stop
  | { kind: 'error'; instanceId: string; message: string }

interface EngineStatus {
  playhead: { sceneId: string; cueId: string } | null
  instances: Array<{
    instanceId: string; cueId: string; sceneId: string; type: Cue['type']; name: string
    state: 'prewait' | 'fading-in' | 'running' | 'fading-out'
    level: number; elapsedMs: number; remainingMs: number | null; error: string | null
  }>
  lightMaster: number
  blackout: boolean
}
```

Status is pushed to the control window on every state change and at 10 Hz while anything is live.
A media `error` marks the instance failed, surfaces in status, and finishes the instance so the show
carries on; one broken file must never wedge the cue list.

## 6. IPC

One typed contract in `src/shared/ipc.ts`, exposed to renderers through the preload script as
`window.cue`. `contextIsolation` on, `nodeIntegration` off, no remote module.

- control -> main (invoke): `show.get`, `show.replace(show)`, `show.new`, `show.open`, `show.save`,
  `show.saveAs`, `media.pick(kind)`, `transport.*` (the Engine verbs above), `system.displays`,
  `system.serialPorts`, `lighting.testOutput(outputId)`, `lighting.identify(fixtureId)`.
- main -> control (events): `show.changed`, `show.dirty`, `engine.status`, `lighting.frame`
  (fixture states + per-output universe bytes, 10 Hz, only while subscribed), `ble.command`.
- control -> main (BLE bridge): `ble.state` (connection status per fixture).
- main -> audio / output windows: `media.command`. They answer with `media.event`.

Editing model: the control window keeps a working copy of the show, edits it locally (with
undo/redo), and sends `show.replace` debounced. Main validates and rejects a bad payload without
touching the current show.

Media reaches renderers through a custom `cue-media://` protocol that serves only files referenced
by the loaded show (looked up by an opaque token, never by a path taken from the URL), with HTTP
range support so video can seek.

## 7. Lighting output

A 40 Hz loop in main: `engine.lightFrame(now)` -> encode DMX fixtures into one 512-byte buffer per
output -> send. Drivers:

- **Art-Net** (ArtDmx over UDP 6454), broadcast or unicast.
- **sACN / E1.31** (UDP 5568), multicast or unicast, stable CID, sequence numbers, priority.
- **Enttec DMX USB Pro** over `serialport` (label 6 frames). FTDI "Open DMX" dongles are not
  supported: they need break timing a serial API cannot give reliably.
- **Bluetooth (Neewer)**: main sends changed fixture states to the control window's BLE bridge,
  which writes GATT over Web Bluetooth. Rate-limited per light with newest-wins coalescing.
  Unverified against real hardware so far.

A driver failure (port unplugged, socket error) is reported in status and retried with backoff. It
never throws into the loop and never stops the other outputs.

## 8. Repository layout and slice ownership

```
src/shared/**                 model, zod schema, defaults, curves, ipc contract        foundation
src/main/index.ts             bootstrap and wiring                                      foundation
src/main/show/**              show store, file IO                                       foundation
src/main/engine/**            cue engine and light mixer                                foundation
src/main/mediaProtocol.ts     cue-media:// handler                                      foundation
src/preload/**                contextBridge                                             foundation
src/main/lighting/**          output loop, DMX encode, drivers                          lighting-io
src/renderer/control/ble/**   Web Bluetooth bridge                                      lighting-io
src/main/media/**             window management, command routing, probing               media
src/renderer/audio/**         audio player window                                       media
src/renderer/output/**        video output window                                       media
src/renderer/control/**       operator UI (everything but ble/)                         control-ui
tests/e2e/**                  Playwright Electron tests                                  each slice adds its own file
```

The foundation leaves a stub module with a `register(ctx)` entry point for each later slice and
calls it from `src/main/index.ts`, so later slices fill in their own folders and do not edit the
bootstrap. A slice that needs a contract change edits `src/shared` and says so in its report.

## 9. Not in v1

Pause/resume, timecode/MIDI/OSC triggers, a remote control page, moving-light attributes beyond
intensity and colour, effects (chases, strobes), projection mapping, collecting media into the show
folder, signed installers. Keep the model open to them, build none of them.
