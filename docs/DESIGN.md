# Cue Control — design contract (v1)

A cross-platform show controller for live video and stage: audio, video, lighting and MIDI cues fired
from one cue list, in the spirit of QLab but with two deliberate differences.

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
- Native modules: only `serialport` (N-API prebuilds for all three platforms). Nothing else native:
  MIDI output uses Chromium's Web MIDI (4.7), so it needs no native prebuilds.
- Targets: Windows, macOS, Linux. No platform-specific code paths without a fallback.
- Pinned (foundation): electron 45.5.0 (Node 24), electron-vite 6.0.0, vite 8.4.0, react 19.3.1,
  typescript 6.0.3 (typescript-eslint does not support 7.x yet), zod 4.6.7, vitest 5.1.2,
  @playwright/test 1.65.1. Node for tooling: `.nvmrc` (24).

## 2. Processes

| Process | Role |
|---|---|
| **main** | Source of truth. Owns the show (load/save/validate), the cue engine, the lighting mixer and DMX output loop, window management, the media file protocol. The show must keep running if any window reloads. |
| **control** window | The operator UI (React). Sends intents, renders status. Also hosts the Bluetooth bridge, because Web Bluetooth pairing needs a user gesture in a visible window. |
| **audio** window | Hidden. Plays audio cues with Web Audio. Fades are scheduled on the audio thread, never in a JS loop. Also hosts the MIDI output (Web MIDI, 4.7). |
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
    midiOutputName: string | null   // the MIDI output port MIDI cues use by default, matched by name. default null = none chosen
  }
  videoOutputs: VideoOutput[]
  lighting: {
    outputs: DmxOutput[]
    fixtures: Fixture[]
    customProfiles: FixtureProfile[]
  }
  scenes: Scene[]
  script: ScriptRef | null          // the script the operator follows (3.4). null = none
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
  script: ScriptAnchor | null       // where the cue is marked in the show's script (3.4). null = not marked
}

interface ScriptRef {
  path: string                      // stored like MediaRef.path
  sceneRanges?: Record<string, { start: number; end: number }> // optional text line ranges by scene ID
}
interface ScriptAnchor {
  block: number                     // 0-based: PDF page, image (0), text line or Word paragraph. 0..1 000 000
  y: number                         // how far down that block the cue line is, 0..1. default 0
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

interface MidiCue extends CueBase {
  type: 'midi'
  message:                          // channels 1..16 as people count them
    | { kind: 'note'; channel: number; note: number /* 0..127 */; velocity: number /* 1..127, default 127 */ }
    | { kind: 'control-change'; channel: number; controller: number /* 0..127 */; value: number /* 0..127 */ }
    | { kind: 'program-change'; channel: number; program: number /* 0..127 */ }
  offAtEnd: boolean                 // note only: when the cue ends, send the same note with velocity 0. default true
  outputName: string | null         // output port name. null = settings.midiOutputName. default null
}

interface PlaylistCue extends CueBase {  // pre-show / walk-in music (4.8)
  type: 'playlist'
  folder: string | null             // stored like MediaRef.path. null = none chosen (default)
  order: 'shuffle' | 'name'         // default 'shuffle'
  loop: boolean                     // default true: plays the folder over and over until released
  crossfadeMs: number               // between tracks, 0..60000. 0 = back to back. default 3000
  volumeDb: number                  // -60..+12. default 0
  outputDeviceId: string | null     // null = show default
}

interface SpotifyCue extends CueBase {
  type: 'spotify'                   // remote-controls the operator's own Spotify app (4.9)
  playlist: string                  // normalised to 'spotify:playlist:<id>' / 'spotify:album:<id>' on load
                                    // when it parses; anything else is kept as typed (a cue problem). default ''
  deviceName: string | null         // Spotify Connect device, matched by name. null = whichever is active. default null
  shuffle: boolean                  // default false
  volumePercent: number             // Spotify's volume at full level, 0..100. default 70
  startFrom: 'beginning' | 'resume' // resume = carry on where Spotify is if it is on this playlist. default 'beginning'
}

type Cue = AudioCue | VideoCue | LightCue | MidiCue | PlaylistCue | SpotifyCue

interface VideoOutput { id: string; name: string; displayId: number | null; fullscreen: boolean }
// displayId: null = the primary display; set = that display. fullscreen: true = frameless
// fullscreen on that display; false = a normal resizable 16:9 window on it. A set displayId that is
// not connected = a normal resizable 16:9 window on the primary display, even when fullscreen is
// true (never fullscreen over the operator's screen by surprise), with a logged warning; when the
// display appears, the output moves to it as configured.

type DmxOutput =
  | { id: string; name: string; kind: 'artnet'; host: string; universe: number       // port-address 0..32767, host may be broadcast
      interfaceAddress: string | null }
  | { id: string; name: string; kind: 'sacn'; universe: number; host: string | null; priority: number // null host = multicast
      interfaceAddress: string | null }
  | { id: string; name: string; kind: 'enttec-pro'; portPath: string; serialNumber: string | null }  // USB serial number of the interface, null = port name only
// one output = one DMX universe
// Every DMX output also has `enabled: boolean`. Off = no socket or port is opened and nothing is
// sent. Files without it load as on (shows written before it existed keep working); outputs made by
// the factories in src/shared/defaults.ts (createArtNetOutput / createSacnOutput / createEnttecOutput)
// start off, and examples/demo.cueshow ships with its Art-Net output off, so adding an output or
// opening the demo never transmits on a shared venue network by itself.
// interfaceAddress: IPv4 address of the local network interface to send from (see system.networkInterfaces).
// null = the OS default route. Defaulted to null on load, so files written before it existed still load.

type Fixture =
  | { id: string; name: string; kind: 'dmx'; outputId: string; address: number /* 1..512 */; profileId: string }
  | { id: string; name: string; kind: 'ble'; driver: 'neewer'; deviceName: string | null; deviceId: string | null; variant: string | null }  // deviceId: the system's Bluetooth id of the chosen unit

type ChannelRole = 'intensity' | 'red' | 'green' | 'blue' | 'white' | 'amber' | 'cct' | { fixed: number }
interface FixtureProfile { id: string; name: string; channels: ChannelRole[] }
```

Built-in profiles (ids are stable, they are stored in show files): `dimmer` (intensity),
`rgb`, `rgbw`, `dimmer-rgb`, `dimmer-rgbw`, `rgba`, `dimmer-cct`. A profile with no `intensity`
channel multiplies intensity into its colour channels. A profile with no colour channels ignores
colour. Custom profiles use the same channel-role list.

Defaults for a new cue: audio `release none`, fades 0/0. Video `release replaced`, fades 0/0,
layer 0, fit contain. Light `release replaced`, fades 2000/2000 s-curve, duration null. MIDI
`release replaced`, fades 0/0, duration null, a note on channel 1, note 1, velocity 127 (note 0 on
channel 1 is avoided: ShowXpress is reported to treat it as "toggle many buttons"), `offAtEnd` true,
the show's output. Spotify `release next-go`, fades 0/5000, duration null, volume 70, from the
first track, no shuffle, the active device.

Validation rules beyond types: ids unique across the show; `cue-start` and `outputId` and
`fixtureId` references may dangle (the file must still load) but are reported as cue problems;
numeric fields are clamped to their ranges on load, never rejected for being slightly out.

Load details (`src/shared/load.ts`, `src/shared/problems.ts`):

- Duplicate ids anywhere in the show (scenes, cues, outputs, fixtures, custom profiles, the show id)
  are refused with the list of offending ids. A custom profile whose id equals a built-in id is refused.
- Fields a hand-written file may leave out get defaults (`notes`, `color`, `enabled`, settings,
  empty lists, ...), so the Zod *input* type is looser than the stored type. The *output* type is
  exactly the interfaces above, and saved files are always written in full.
- Ranges (clamped, integers rounded): times 0..86 400 000 ms; `goDebounceMs` 0..5000; `panicFadeMs`
  0..60 000; `volumeDb` -60..12; `pan` -1..1; `opacity`, intensities and colour components 0..1;
  `cctK` 1000..20 000; `layer` 0..99; DMX `address` 1..512; Art-Net universe 0..32 767; sACN
  universe 1..63 999, priority 0..200 (default 100); `{ fixed }` 0..255; MIDI channel 1..16, note,
  controller, value and program 0..127, velocity 1..127. `midiOutputName` and a MIDI cue's
  `outputName` default to null (files written before MIDI cues existed load unchanged); an empty
  port name, or a message kind other than the three above, is refused like any other bad field.
  A Spotify cue's `volumePercent` is 0..100; its `playlist` is at most 2000 characters and its
  `deviceName`, when set, 1..512.
- `findProblems(show)` is pure and returns `{ severity, cueId, sceneId, fixtureId, message }[]`:
  dangling `cue-start`, `outputId` and look fixture ids, audio/video cues with no media or the wrong
  media kind, empty trims, light cues with an empty look (they finish as soon as they start), MIDI
  cues with no output at all (neither their own nor the show's: an error, the cue fails when it
  starts), and (with `cueId: null`) fixtures patched to a missing output, with an unknown profile,
  or running past channel 512. Spotify cues with no playlist or one that is not a Spotify playlist
  or album link are errors; `findProblems(show, { spotify: { clientId, connected } })` also flags
  a Spotify cue when this computer has no Client ID or is not connected (the control window passes
  that; main's copy leaves it out, like the MIDI port check). `findProblems(show, { midiOutputs })` also warns about a MIDI cue
  whose port is not connected, but only when it is given the connected port names: the control
  window passes them once the MIDI host has reported (4.7); main's copy of the problems, which has
  no such knowledge, leaves that check out, and the MIDI status badge shows it instead.
- Id-keyed records (`look`, and any other record keyed by an id) are only ever read by own
  property (`Object.hasOwn`), so ids such as `constructor` or `toString` are ordinary ids.
- `VideoOutput.fullscreen` defaults to false. Audio and video fades default to `linear`.
- `script` (show) and `script` (cue) default to null, so files written before they existed load.

### 3.4 Script

A show may carry its script: a PDF, a Word `.docx`, a text file (`.txt .text .md .markdown
.fountain`, shown as plain text) or an image (`.png .jpg .jpeg .webp .gif`). The control window
shows it in the script pane beside the cue list, and every cue with a `script` anchor is drawn as a
line across it with the cue's number in the margin: amber for standby, green while running, the
cue's colour (else blue) otherwise. Marks within a tag's height of each other share one tag
("12 +1"), so a cue and the cues that go with it read as one place in the script.

- **Following.** With *Follow standby* on (the default), the pane scrolls whenever standby moves to
  put the standby cue's mark (or the next marked cue after it in show order) about a third of the
  way down. Not while cues are being marked. *Go to standby* does it on demand.
- **Scene sections (text only).** A show file can include `script.sceneRanges`, e.g.
  `{ "opening-scene-id": { "start": 0, "end": 24 } }`. These are zero-based, start-inclusive,
  end-exclusive source line numbers. The pane shows the selected scene's section, retaining
  its source line IDs so marks and edits still address the original script. *Show full script*
  displays every section together. With ranges defined, a scene without one has an empty
  script view. With no ranges, the whole document is shown as before.
- **Operator text.** In a text script with a line prefixed by `▸ STAGE  ` or `◆ LIGHTS  `,
  the pane uses larger high-contrast text. Name lines such as `ANNOUNCER:` are highlighted;
  click a name to mark your place without changing standby or firing a cue. Indented lines
  are dialogue; stage and lighting directions have distinct backgrounds. This is a reading
  view only and does not request microphone access.
- **Marking (Edit mode).** *Mark cues*, then each click on the script marks the selected cue there
  and selects the next cue in its scene. A mark can be dragged to move it (with every cue on its
  tag). Right-click offers "Mark <selected cue> here" and "Add a light / audio / video / MIDI cue here",
  which inserts the new cue in script order: after the latest cue marked at or before that point
  (in its scene), else before the first marked cue after it, else at the end of the current scene.
  The inspector shows where a cue is marked, with Show, Move and Unmark. A cue marked earlier in
  the script than a cue above it in the list gets a red-ringed tag.
- **Anchors are per block**, not per pixel, so they survive zoom and pane width: a PDF page or the
  image, a line of a text file, a top-level paragraph (or heading, list, table) of a Word file.
  Replacing the script keeps every anchor; removing it keeps them too, for a revised script.
- **Reading** happens in main (`src/main/script`). The path comes from the native dialog or from
  the show (like media paths, which the control window edits through `show.replace`); it is
  resolved and trust-checked like media (network hosts are part of the show's network review), and
  only files with a script extension are ever read. Only regular files, read with a hard cap per
  format (PDF 200 MB, image 40 MB, Word 50 MB, text 5 MB and 100 000 lines): the read stops one byte
  past the cap. A PDF must start with `%PDF-` within 1 KB; text is decoded as UTF-8 (UTF-16 with a
  byte-order mark, Windows-1252 when not valid UTF-8). A Word file's zip directory is checked first
  (no ZIP64, at most 5000 parts and 300 MB unpacked), then mammoth converts it to simple HTML in a
  utility process: heap-capped, stopped above 1.5 GB of memory (unzipped parts are outside the
  heap, and declared sizes can lie) or after 30 s; linked files are never fetched, only embedded
  PNG/JPEG/GIF/WebP images are kept. The control window sanitises that HTML again with DOMPurify
  (formatting tags and `data:image` sources only) before showing it.
- **Drawing.** PDFs are drawn by pdf.js in the control window (its worker is an app file; pdf.js 6
  has no eval path, XFA is off). Only pages near the visible part are drawn; pages that move away
  give back their canvas and their decoded data (`page.cleanup()`), and one page canvas is at most
  2^25 pixels. Scanned pages (JBIG2, JPEG 2000) use pdf.js's JavaScript decoders, which the build
  ships at `assets/pdfjs/` (no WebAssembly). Fonts a PDF does not embed fall back to system fonts.
- **Layout.** The pane is the right-most column. In Show mode the running cues move under the cue
  list while it is open. In Edit mode on a window too narrow for the inspector and the script side
  by side, they share one column as two tabs (Show, Move and Mark in script switch to the script);
  both stay mounted, so switching keeps the script's place.
- Pane preferences (open, width, zoom, follow) are kept on this computer (`localStorage`), not in
  the show.

## 4. Engine semantics

The engine is pure TypeScript with no Electron imports. Time comes from an injected monotonic clock
and the engine advances only through `tick(nowMs)`, `lightFrame(nowMs)` (which ticks first) and the
commands (stamped with the clock), so tests drive it with a fake clock.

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
- Firing a cue that already has a live instance restarts it. Audio and video: the old instance is
  cut. Light: when the new instance starts it takes over the old one's fixtures like any takeover
  (4.5, through the floor, so nothing jumps), whatever the old one's release rule; fixtures the
  old instance still has after that (the look was edited meanwhile) fade with its own fade-out.
  A pending pre-wait of the old instance is simply cancelled.
- A second GO inside `goDebounceMs` is ignored.
- The first cue of a scene always starts a step, whatever its trigger ("previous" never reaches
  into another scene). A step whose GO cue is disabled is skipped by GO; `fire()` still runs it.
- GO honours `enabled` at the moment it is pressed: if the standby cue is disabled (a live edit,
  or `setPlayhead` onto a disabled cue), GO runs the next enabled step instead.
- Live edits (`setShow`) re-validate standby. A standby cue that moved follows its cue, even into
  another scene. One that was disabled moves to the next enabled step of its scene. One that was
  deleted moves to the next surviving step after where it was, in the same scene. With no such step,
  standby parks at the end of that scene. It goes back to the start of the show only when the scene
  itself was deleted or a different show was loaded.
- A **launch** is one GO or one `fire()` together with every follower it chains (with-previous,
  after-previous, and their pre-waits). Audio and video instances of the same launch never replace
  each other (4.5); light takeover is not limited by launches.
- Restarting a live cue does not count as it finishing: the old instance never triggers its
  `after-previous` follower (the new instance will, when it finishes).
- Every command (`go`, `fire`, `release`, ...) is stamped with the injected clock and first brings
  the engine up to that time. Transitions are processed at their exact due time in time order, so
  chains and fades do not depend on the tick rate.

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
- Video with `holdLastFrame`, images, lights with `durationMs: null` and Spotify cues (4.9) have no
  natural end. They live until released.
- A video with no `durationMs` is timed from its **first frame on screen** (the output window's
  `started`), not from the cue's start: the time the window takes to load and decode the file is
  not part of the picture, so the cue plays its whole region, with its natural fade-out, and its
  after-previous follower starts when it really ends. Until that frame is reported the engine has
  no end for it (`remainingMs` is null); a frame that never comes is the output window's `error`
  (`FIRST_FRAME_TIMEOUT_MS`, section 6), never a silent end. Everything else stays on the show
  clock from the cue's start: its fade-in, the releases it causes, the cues that start with it, and
  stop, release and Panic, which act at once whether or not a frame is up. A late start
  (`lateByMs`) still seeks forward: only what is left of the region after the first frame's
  position is counted.
- `durationMs` is the operator's deadline on the show clock: it runs from the cue's start and is
  never moved by a late first frame. Audio is timed from the cue's start as well.
- If `fadeInMs + fadeOutMs` exceeds the live time, both are scaled down proportionally.
- If the media duration was never probed, the engine relies on the player's `ended` event and the
  cue ends with a cut.
- `durationMs` wins over everything, including images, looping media and `holdLastFrame`.
  `holdLastFrame` video ignores the player's `ended` event.
- An audio or video cue with `media: null` fails when it starts ("No media file"), like a media
  error: it finishes at once and its followers chain.
- A playlist (4.8) has no natural end while it loops; it lives until released (or its
  `durationMs`). One that does not loop ends on the player's `ended` after its last track, and a
  playlist with `folder: null` fails when it starts ("No folder chosen").

### 4.4 Release

A release starts the fade-out now, lasting the cue's own `fadeOutMs`. Whichever comes first wins:
the natural end or the release.

- `next-go`: the next GO, from anywhere.
- `replaced`: see 4.5.
- `scene-change`: a cue from a different scene than this instance's scene starts.
- `cue-start`: the named cue starts.
- Manual, from the active-cues panel: `release(instanceId)` (fade out) and `stop(instanceId)` (cut).
- MIDI cues have no fades (4.7): every release ends one at once, `stopAll()` included.
- `stopAll()` fades every instance over `panicFadeMs` (with each cue's own fade-out curve; a fade
  already due to end sooner is left alone). `panic()` cuts everything at once and sends a blackout
  frame (the engine emits `stop-all` and calls `onPanic`; with no instances the mixer outputs
  intensity 0). Neither triggers `after-previous` followers; pending pre-waits are cancelled.
- A release or stop while the instance is still in `prewait` cancels it: it never starts and it
  does **not** trigger its `after-previous` follower (the operator moved on). Disabled cues still
  chain as before. A release while already fading out is ignored.
- `stopAll()` first turns every held layer-0 video (4.5) into the panic fade from its held level,
  then fades the instances' own envelopes (light floors fade with their cue), so processing order
  can never turn a hold into a cut.
- When a release fade would end after the cue's natural end, the natural end still cuts it.

"Starts" in these rules means the moment the cue leaves `prewait`.

### 4.5 Replacement is dipless

A crossfade between two looks, or two full-screen videos, must not dip through black. So when
cue B starts and replaces cue A:

- **Slots.** Audio: one slot for all audio and playlist cues with `release: replaced`. Video: one slot per
  `outputId + layer`. Light: per fixture. MIDI: one slot per output port + channel, whatever the
  message (4.7). Spotify: one slot for the whole computer, whatever the cues' release (4.9).
- **Light: per-fixture takeover with a floor (tracking).** When light cue C starts, for each
  fixture f that C sets, C takes f over from every older live light instance it replaces there:
  those with `release: replaced` whose own envelope is not already fading out, and any earlier
  instance of the same cue (a restart, 4.1). Everything underneath C on f at that instant (the
  replaced instances and any other layers below C, including frozen floors) collapses into one
  frozen **floor** value for f (intensity, colour and CCT as mixed), held directly under C. The
  floor is computed by the same stacking and mixing as the live frame (4.6: start time, then firing
  order), so it always equals what was on stage at that instant. The
  replaced instances lose f immediately; an instance left with no fixtures finishes (an empty look
  finishes at once). The floor is dropped when C's fade-in completes. If C is released (or faded
  by stopAll, or reaches its own natural fade-out) before reaching full, the floor fades out
  together with C, over C's fade-out time and curve; if C is cut, the floor is cut. Whenever C's
  fade-out is restarted (stopAll shortening a longer fade), the floor continues from its current
  weight, exactly as C's own level continues from its current level. No floor is
  made when C replaces nothing on f or when C's fade-in is 0. Fixtures an older instance sets that
  C does not set are **unaffected**: it stays live on them, and releasing it later fades only the
  fixtures it still owns. A light cue therefore fades with its own `fadeOutMs` only through its
  other endings: duration, next-go, scene-change, cue-start, manual release, stopAll. Takeover
  applies between any two light instances, including two from the same GO: the later-started one
  wins the shared fixtures and the earlier one keeps the rest. Because a replaced instance gives
  fixtures up at once and each cue holds at most one floor per fixture, the number of live light
  instances stays bounded however many cues are fired.
- **Video, layer 0.** A holds underneath B. B's `play` lists A in `replaces`; the output window
  owns the handoff (section 5): it freezes A at its current opacity, keeps it under B, and removes
  it once B's fade-in has completed and B's first frame has been presented, then reports `stopped`
  for A. The engine does not cut A when B reaches full. It waits for that `stopped`, and only
  sends `stop` for A if none arrives within B's `fadeInMs` + 5000 ms. If B is released or stopped
  before reaching full, the engine sends A a `fade-out` with A's own fade and the player cancels
  the pending handoff. While A is held or in the handoff, its own natural end, natural fade-out
  and `ended` events are ignored: it leaves only through the player's `stopped`, the safety
  `stop`, or that early-exit fade-out. A 0 ms cut is therefore `play B` (with `replaces`) alone, never `play B`
  followed by `stop A` in the same flush.
- **Video overlays (layer >= 1) and audio.** A fades out over its own `fadeOutMs` from the moment B
  starts. These are true crossfades and may overlap freely.
- Audio, video and MIDI instances of the same launch (4.1) never replace each other.
- Only started instances whose own envelope is not already fading out are replaced. The one
  exception is a restart (4.1): a re-fired light cue takes over its earlier instance's fixtures even
  while that instance is fading out. A held video
  reports state `fading-out`. Video holds chain: if B is itself replaced by C while A holds under
  B, A's hold moves to C (and A appears in C's `replaces`), and both go when C reaches full.

### 4.6 Light mixing

Each live light cue is a layer, ordered by start time (latest on top). For each fixture, composite
bottom to top: `value = value + (layerValue - value) * weight`, where weight is the layer's level,
applied to intensity and to colour separately. A cue's floor (4.5) is a layer directly under it
with weight 1, or its fading weight once the cue leaves before reaching full. The floor under all
layers is intensity 0 with no colour: the lowest contributing layer's colour is taken as-is (so a
red look fading in from black stays red), and colour blends by weight from there. A `null` colour
is white. Two global controls apply after mixing: `lightMaster` (0..1) and `blackout`.
`cctK` entries are converted to RGB for RGB fixtures; a Bluetooth light is driven in CCT mode when
the topmost contributing entry (weight > 0) is a CCT entry, and `cctK` blends between two CCT
entries by weight. Fixtures in no look are `{ intensity: 0, r: 1, g: 1, b: 1, cctK: null }`.

The mixer output is `Map<fixtureId, FixtureState>` with
`FixtureState = { intensity, r, g, b, cctK | null }`. `lightFrame(nowMs)` first advances the engine
to `nowMs` exactly like `tick(nowMs)`, then mixes, so a 40 Hz loop that stalled never emits a stale
frame. Time never goes backwards: a `nowMs` behind the engine's time is evaluated at the engine's
time. For a given engine state and time the result is deterministic.

### 4.7 MIDI cues

A MIDI cue sends one MIDI message to an output port, named in the cue (`outputName`) or the show
(`settings.midiOutputName`). It exists to fire looks in lighting software that cannot be reached
over DMX from here (ShowXpress buttons learn a note: note-on turns a button on, the same note with
velocity 0 turns it off), over a USB MIDI interface or a virtual loopback port on the same computer
(Windows MIDI Services loopback, loopMIDI).

- **Timing.** Triggers, `preWaitMs`, `durationMs` and the release rules apply as for any cue. Fades
  do not: the fade-in and fade-out times are ignored (no level ramps exist in MIDI), a cue starts at
  full and every ending is immediate, including `stopAll()`'s panic fade. The Inspector shows no
  fade fields for a MIDI cue.
- **Start.** The port is resolved when the cue leaves its pre-wait and kept for the instance (a
  later change of the show's port does not move its note-off). With no port at all the cue fails
  ("No MIDI output chosen") and finishes at once, so its followers chain, like an audio cue with
  no file. Otherwise it first applies the start release rules (4.4, 4.5), then sends its message.
- **Held notes.** A note with `offAtEnd` lives until something ends it (its duration, a release
  rule, a manual release or stop, `stopAll()`, `panic()`, a restart) and then sends the same note
  with velocity 0. A control change, a program change and a note with `offAtEnd` false send once
  and finish at once (with `durationMs` set they live that long and send nothing at the end), so an
  `after-previous` follower starts right after them.
- **Replacement.** A starting MIDI cue ends every started MIDI cue with `release: replaced` in its
  slot (same port, same channel), except those of its own launch. The replaced cue ends first, so
  its note-off goes out **before** the new cue's message: a new wash ends the previous one cleanly.
  A control change on the slot ends a held note there too.
- **The same note twice.** Two live cues may hold the same note on the same port and channel
  (neither replacing the other). Both note-ons are sent; the note-off goes out only when the last
  of them ends, so ending one does not turn off a button the other still holds.
- **Panic and stop all.** `panic()` and `stopAll()` turn every held note off at once (each held
  note once, oldest cue first). New and Open stop the old show first (6), which turns its notes off.
- **Bytes.** Channel voice messages only, never SysEx: note-on `0x9n note velocity` (off:
  velocity 0), control change `0xBn controller value`, program change `0xCn program`, n = channel
  − 1 (`src/shared/midi.ts`).

The engine emits `MidiCommand { kind: 'send', instanceId, port, bytes }` through `onMidiCommand`,
in the order it made them, after its state has settled (like media commands).

**Transport: Web MIDI in the hidden audio window** (`src/renderer/audio/midi.ts`; main side
`src/main/midi`). Web MIDI (`navigator.requestMIDIAccess({ sysex: false })`) needs no native
module. It lives in the audio window rather than beside the Bluetooth bridge in the control window:
Web MIDI needs no user gesture (the reason Bluetooth is in the visible window), the audio window is
our own hidden renderer that only does output, so a busy operator UI (a large script being drawn)
cannot delay a cue's message, and at quit it is still open after the control window has closed, so
main can have it turn the last notes off before the app exits. The cost: with `CUE_MEDIA=simulated`
(no player windows) there is no MIDI either, and MIDI status says so.

- Main forwards each message to the host as `midi.command { kind: 'send', instanceId, port, bytes }`.
  Until the host window has reported (at launch, while it is being recreated after a crash or
  reload) messages are queued in order, at most 1024, and sent when it reports.
- **Only channel messages, never SysEx.** Main refuses anything that is not one complete channel
  voice message (status 0x80..0xEF with its 7-bit data bytes, `isChannelMessage` in
  `src/shared/midi.ts`) before it reaches the host, and the host refuses the same again. The host
  asks with `sysex: false` and treats a MIDIAccess that has `sysexEnabled` set as unavailable.
  This, not the permission policy, is what keeps SysEx out (6).
- **Failures show on the cue.** A message that cannot be delivered is reported for its cue
  instance through the engine's `midiProblem(instanceId, message, severity)`, which works like a
  media error: in `status.errors`, and a cue that is still live fails (finishes at once, its
  followers chain), so it never looks live with nothing sent. Main reports what it drops itself
  (Web MIDI unavailable, refused bytes, the oldest queued message when the queue overflows); the
  host reports what it could not deliver with `midi.failed { instanceId, port, message }` (port
  not connected, `send` threw). Inspector test sends (no instance) are logged only. The engine
  names a failure reported after its cue finished from the 256 most recently started MIDI
  instances that have finished, plus every one still live, however long it is held.
- **Ports by name.** The host sends to the first connected output whose name matches. It reports
  `midi.state { available, error, outputs, refreshId, waitingOffs }` (the names of the connected
  output ports) when it starts, on every
  MIDIAccess `statechange`, and in answer to `refresh` (Setup's Refresh: Web MIDI is requested
  again, so a system that does not report hot-plugging still finds a new port). Main tells it which
  names the show uses (`want`); it opens those ports as soon as they are there and again whenever
  one reappears, so a re-plugged interface or a loopback port created later is picked up.
- **Note-offs wait for their port.** A note-off whose port has gone (unplugged, or `send` threw)
  is kept by the host, per port, if that note had been turned on there (an off for a note that
  never went on has nothing to undo), reported for its cue, and counted in `waitingOffs`. It is
  sent as soon as that port is back (the `statechange` that re-opens it). A newer note-on for the
  same note drops the kept off. The MIDI badges say "N note-offs will be sent when it is back".
- **A host that is replaced.** Main keeps a ledger of the notes it has turned on per port. A hung
  host still "accepts" messages until it is recreated (`UNRESPONSIVE_LIMIT_MS`, 4 s, of no
  answer), and a recreated one knows nothing, so when a new host comes up after one went away main
  first sends again the note-offs it had handed the lost host in the time it could have swallowed
  them (`LOST_HOST_WINDOW_MS`, 6 s, before it went away), then the queue. Older offs, and any
  handed before a flush the host confirmed (`midi.ack`), had gone out and are never repeated, so a
  replacement cannot turn off looks someone turned on since by hand or from another sender. An off
  turned on again since is skipped; an extra off changes nothing. A replayed off is marked
  (`replay`): the new host keeps it for its port if the port is missing, even though it never
  turned that note on itself, so it counts in `waitingOffs` and goes out when the port is back.
  Notes still meant to be on are **not** sent again: some lighting software toggles a button on
  every note-on, so a doubled note-on could turn the look off. Only cues whose note-on the lost
  host was handed in that same window get a warning ("if its look is not on, fire the cue
  again"); a note-on still queued goes to the new host and needs none.
- **State in the UI.** Main keeps the host's last report and pushes it to the control window as
  `midi.status { host: 'starting' | 'ready' | 'unavailable', error, outputs, waitingOffs }`. A port is shown as
  connected, not connected, or not chosen: in Setup > Show (with the picker and Refresh), on the
  MIDI cue in the Inspector, and as a "MIDI" badge in the file bar whenever the show uses MIDI.
- **Test sends.** `midi.test { message, outputName, off }` (the Inspector's Send and, for a note,
  Send off) sends the cue's message, or its note's off, at once without firing the cue (for
  "Learn" in lighting software). It is refused, with the reason shown, when no port is chosen, MIDI
  is not up, or the port is not connected. Only the control window may ask. Its message is checked
  exactly at the IPC boundary (integers in range, `MidiMessageExactSchema`): an out-of-range value
  is refused rather than clamped, so the port never gets a different note from the one asked for
  (show files still clamp on load, section 3).
- **No stuck notes.** On quit, once the control window has closed (before that the quit is still a
  question the operator may cancel, and live cues keep their notes), main delays `before-quit`
  whenever anything was sent since the last flush or is queued: it sends a note-off for every note
  its ledger has on (a test Send included, and notes an earlier, replaced host turned on), then
  `flush { allOff: true }`, answered by `midi.ack`, at most 1 s in all. A host that is being
  recreated is waited for within that second, so queued offs are not thrown away. The host also
  remembers the notes it turned on itself and turns them off on `flush` and when its page goes
  away (`pagehide`). Closing a running show asks first and stops it (6), which
  turns its cue notes off through the engine.

### 4.8 Playlist cues

A playlist plays every audio file directly in one folder (`.mp3 .wav .wave .m4a .aac .ogg .oga
.opus .flac .aif .aiff`; hidden files skipped, subfolders not read, at most 2000 tracks), one
after another, in file name order (natural, numbers by value) or shuffled. Shuffle draws a new
order on every GO, plays every track once before any repeats, and on a loop never plays the same
track twice in a row (a track that failed to open does not count as played).

- **Listing.** Main reads the folder (`src/main/media/playlist.ts`, bounded at 8 s) when the cue
  starts, after the engine's `play`, and sends the audio window the tracks as `cue-media://` URLs.
  A folder that cannot be read, or holds no audio files, fails the instance like a media error.
- **Links.** A symbolic link in the folder is a track only when its real target is a regular file
  with an audio extension inside the folder's own real path. When a track is requested,
  `cue-media://` looks at the entry again (`lstat`): a plain regular file is served as it is (no
  realpath, which fails on some Windows virtual volumes), and a link is resolved and held to the
  same rule, so a file replaced by a link after listing is refused. This is a check before the
  open, not a lock: a file swapped in the instant between the check and the read is not caught.
- **Envelope.** The cue's fade-in, fade-out, duration and release act on the playlist as a whole
  (the voice's envelope gain). A playlist never seeks: its first track starts at 0:00 and the
  fade-in always runs in full from silence, however long listing the folder or opening the first
  file took (neither counts in `lateByMs`). The engine's own clock still runs from the cue's start,
  so its level and a `durationMs` deadline are ahead of what is heard by that time.
- **Crossfades.** Each track has its own crossfade gain under the envelope: the incoming track
  rises `ease-out` and the outgoing one falls `ease-in`, both over the same time:
  `min(crossfadeMs, what is left of the outgoing track, half the incoming track)`, measured when
  the incoming track really starts (a next file that was slow to open shortens the crossfade
  rather than letting the outgoing track run out under it). The change is planned at
  `crossfadeMs` (capped at half the outgoing track) before the end. With `crossfadeMs: 0` the next
  track starts 40 ms before the current one ends and ramps up over 8 ms while the current one ramps
  down over that 40 ms overlap; a skip with no crossfade ramps both over 8 ms. Only the next track
  is opened ahead of time.
- **Skip** (`transport.skip`, the active panel's Skip): crossfade to the next track now. Ignored
  in `prewait`, while fading out, and before the first track has started. On the last track of a
  playlist that does not loop it fades the playlist out (`max(750 ms, crossfadeMs)`) and ends it;
  from then on it counts as fading out, so a second Skip is ignored.
- A track that cannot be played is skipped with a `warning`; when every track fails in a row the
  instance fails.
- Problems (before the show): no folder chosen, a folder that cannot be read, a folder with no
  audio files. Folders are trusted, checked and re-pointed on Save As like media paths.

### 4.9 Spotify cues

A Spotify cue does not play sound in Cue Control. It drives the operator's own Spotify app through
the Spotify Web API (Spotify Connect): GO starts a playlist or album on a device, and the cue's end
fades Spotify's volume down and pauses. The sound comes out of whatever device Spotify plays on.
It needs Spotify Premium and a Spotify app the operator registers themselves (README).

- **Connection (per computer, not per show; `src/main/spotify/`).** The Client ID and the refresh
  token live in `userData/spotify.json` (mode 0600), the token encrypted with Electron
  `safeStorage`. Where the system offers no encryption the token is kept in memory only and the
  Setup tab says so. A Disconnect or a new Client ID while a sign-in code is being exchanged
  wins: the exchanged tokens are dropped. An answer cut off mid-body is a network error, which
  keeps the saved sign-in. Sign-in is the authorization-code flow with PKCE (S256) and a random `state`:
  main opens the browser on Spotify's authorize page and listens once on `127.0.0.1:43819`
  (`SPOTIFY_REDIRECT_URI`, `http://127.0.0.1:43819/callback`; another free port when that one is
  busy, which Spotify accepts for loopback redirects) for at most 3 minutes. The listener answers
  only `GET /callback` with `Host: 127.0.0.1:<port>` and the right `state`; a wrong `state` gets a
  400 and it keeps waiting; so does a request target that does not parse, and nothing a request
  does can throw out of the handler (it runs in main). Its page ("connected, you can close this tab") has a strict CSP and no
  scripts, and it closes as soon as one answer has been taken. Scopes: `user-read-playback-state`,
  `user-modify-playback-state`. Access tokens are refreshed 5 minutes before they expire (one
  refresh at a time); a refresh that returns a new refresh token replaces the stored one (rotation);
  a refused refresh clears the sign-in and says "Connect again". A 401 refreshes once and retries.
- **The engine stays pure.** It emits `SpotifyCommand`s (5) and never waits for the network. A
  Spotify cue has no natural end (4.3): it lives until its release, a fixed duration, a stop or
  panic. Its fades are declarative; main's player steps the volume.
- **Start.** After the pre-wait the player, in order: finds the device (by name, else the active
  one); if it is not the active one, sets its volume to the start level (0, or straight to the
  target when the fade-in is 0) and then transfers playback to it (a transfer keeps playing, so
  whatever played is heard there at that level; when Spotify will not set the volume of a device
  that is not active, playback is paused before the transfer instead, and the old device gets its
  level back right after that pause, while it is still the active one; if that pause fails, the
  cue fails instead of moving loud music); sets shuffle, sets repeat to
  `context`, sets the start volume if it has not yet, starts the playlist (from its
  first track when `startFrom` is `beginning` and shuffle is off; with shuffle on Spotify picks the
  first track; `resume` carries on when Spotify is already on that playlist), then steps the volume
  up over the fade-in. Shuffle and repeat are best effort: one that is refused (other than for
  Premium, the sign-in or the network, which end the cue) is tried again after play, then the cue
  gets a warning and plays anyway.
- **Stepped fades.** Spotify takes the volume as a whole percent, so a fade is a series of
  `PUT /me/player/volume` calls at most every 250 ms (4 a second), following the cue's curve. A new
  command cancels the ramp running. A 429 blocks every Spotify request of the account for its
  `Retry-After` (one gate shared by the player and the cue list's name lookups, which stop at the
  first 429 and ask nothing while it runs). A command waits out a block of up to 5 s once; a
  longer one fails that command. A fade never runs past its end: a step the block would hold past
  the fade's end is skipped, and a fade-out goes on to its pause on time (at most one step, 250 ms,
  late) instead of waiting. A fade-in's last step waits for the block, since any newer command
  cancels it. A device with `supports_volume: false` gets no ramps: the cue starts at once, and
  its end pauses when the fade-out time is over; the cue shows a warning.
- **End.** Fade-out steps down, then pauses, then puts the volume back to the cue's level so the
  next manual play is not silent. A fade-out (and a takeover's ramp on the same device) starts from
  the device's level as known: when a volume step's answer was lost (it may or may not have taken
  effect), the lower of what Spotify last confirmed and what was sent, so it never starts by
  turning up. A pause names no device: Spotify plays one thing per account, so it pauses that
  wherever it plays now (it may have moved, a transfer whose answer was lost). A pause (and that
  volume restore) is always sent at least once, whatever a `Retry-After` says: silencing the
  device matters more than another 429. A restore that fails for a passing reason (a 429, a 5xx,
  no answer) is sent again once the `Retry-After` is over (else after 1 s), up to 5 tries, and
  once more when quitting; a cue setting that device's volume meanwhile supersedes it. Until
  Spotify confirms a pause, the music stays tracked as playing: a failed pause is reported on the
  cue, the volume is not put back (that would make a cue that has just faded out loud again), and
  Panic, Stop All (the engine sends `stop-all` when no Spotify cue is live, else forced fade-outs
  that end in a pause) or quitting try the pause again. The Web API client tries a 5xx answer to a
  GET or PUT once more after 500 ms, except play (a play that took effect before its 5xx would
  restart or reshuffle the playlist), and not when a newer command is already waiting (the wait
  ends and the 5xx is the answer); when that second try is refused (a 429, a 4xx), the answer stays
  the 5xx, since the first may have taken effect. A 401 to a request sent before a Disconnect (or a
  new sign-in) is not refreshed and sent again under the new sign-in: it fails as not connected. A
  play (or a transfer) answered with a 5xx, a network error or no answer in time may still have
  taken effect: the cue fails, but its music is tracked as playing (on the new device, after such a
  transfer) and paused, and no volume is turned up under it; the device it may have left gets its
  level back once that pause lands. Only a definite refusal (4xx) means it did not start.
- **Takeover, not replacement.** Spotify plays one thing at a time per account, so a starting
  Spotify cue takes over every live started Spotify instance (`takesOver`), whatever its release
  and even mid-fade-out. Those instances end at once without a stop command: the new cue changes
  what plays without pausing in between. On the same device the volume ramps from where it is; on
  another device the old device's volume is put back as soon as the new cue's play has gone out.
- **Whatever ends the last Spotify instance silences the device.** What plays always belongs to
  the newest instance: a start adopts it the moment it begins. So when that start is cancelled
  before its own music begins (it is released, stopped or panicked during its first requests), the
  command that cancelled it fades out, pauses or adopts the music that is really playing; when the
  start fails, it pauses that music itself. A start cancelled by any newer command (a release, a
  Stop, Panic, a newer start, quitting) reports nothing, even when a request then fails: that
  command decides what becomes of the music, and an error would cut a release's fade-out short.
  When a cue gives a device up early (a start that turned it down and did not play, music moved
  off it, adopted music that is then stopped), the device goes back to its own volume, as Spotify
  last reported it while no cue played on it (never 0, and never a level the player has set there,
  such as a fade's step that a failed restore left behind), or else the newest cue's level. A cue
  that ends normally puts back its own level.
- **Failures never stall the show.** No network, not connected, a failed refresh, 403 (Premium
  needed), 404 (no active device), or a missing device end the cue cleanly with a clear message
  through `engine.spotifyProblem(instanceId, message, 'error')`, like a media error; a warning
  (no volume control, volume steps failing) keeps it running. Every request has an 8 s timeout and
  commands run one at a time in order; a command for an instance that has since been taken over or
  ended is dropped.
- **Test on device.** `spotify.test` plays the Inspector's cue on its device without firing it, and
  `spotify.testStop` pauses it. Refused while a Spotify cue is live or when not connected. Both are
  answered ("quitting") if the app quits before they have run.
- **Quit.** Main pauses a playing Spotify (at most 2 s) when the app quits, including a cue that is
  still starting (it is paused once its play has gone out). Waits for a `Retry-After` end as soon
  as the player is disposed.
- **Licensing.** Spotify's consumer terms are for personal, non-commercial use. Cue Control says so
  in Setup; playing Spotify to an audience is the operator's responsibility.

## 5. Ports between engine and the rest of main

```ts
interface Engine {
  setShow(show: Show, opts?: { adopt?: boolean }): void  // live edits; adopt: New/Open/launch, standby goes to the first step. running instances are unaffected
  tick(nowMs: number): void
  go(): void
  fire(cueId: string): void
  setPlayhead(cueId: string | null): void
  release(instanceId: string): void
  stop(instanceId: string): void
  skip(instanceId: string): void                  // playlist: crossfade to the next track (4.8)
  stopAll(): void
  panic(): void
  setLightMaster(level: number): void
  setBlackout(on: boolean): void
  lightFrame(nowMs: number): Map<string, FixtureState>   // advances to nowMs first (4.6)
  status(): EngineStatus
  handleMediaEvent(e: MediaEvent): void
  midiProblem(instanceId: string, message: string, severity: 'error' | 'warning'): void  // 4.7
  spotifyProblem(instanceId: string, message: string, severity: 'error' | 'warning'): void  // 4.9
  activeCues(): readonly Cue[]                    // frozen cues of live instances (media allowlist)
}

// createEngine(show, { clock, onMediaCommand?, onMidiCommand?, onSpotifyCommand?, onChange?, onPanic?, log? }).
// Callbacks run after the engine state has settled, never mid-update; a callback may call back
// into the engine. A throwing callback is logged and does not stop the engine.

// engine -> media players. fades are declarative, executed by the renderer
type MediaCommand =
  | { kind: 'preload'; cueIds: string[] }                                   // warm the standby step
  | { kind: 'play'; instanceId: string; cue: AudioCue | VideoCue | PlaylistCue; fadeInMs: number; fadeInCurve: Curve
      lateByMs: number      // >= 0: how far into the cue the engine already is when it issues this.
                            // Over 50 ms, the player seeks forward and shortens the fade-in by it.
      replaces: string[] }  // layer-0 video: instances this cue takes over (handoff, 4.5). else []
  | { kind: 'fade-out'; instanceId: string; fadeOutMs: number; curve: Curve } // then stop and report 'stopped'
  | { kind: 'stop'; instanceId: string }                                    // cut now
  | { kind: 'skip'; instanceId: string }                                    // playlist: next track now (4.8)
  | { kind: 'stop-all' }

// engine -> MIDI output (4.7), in order. bytes: one complete channel voice message
interface MidiCommand { kind: 'send'; instanceId: string | null; port: string; bytes: number[] }

// engine -> Spotify player in main (4.9), in order. fades are declarative, stepped by the player
type SpotifyCommand =
  | { kind: 'start'; instanceId: string; cue: SpotifyCue; fadeInMs: number; fadeInCurve: Curve
      takesOver: string[] }  // live Spotify instances this cue takes over (ended without a stop)
  | { kind: 'fade-out'; instanceId: string; fadeOutMs: number; curve: Curve } // then pause
  | { kind: 'stop'; instanceId: string }                                      // pause now
  | { kind: 'stop-all' }                                                       // panic

type MediaEvent =
  | { kind: 'started'; instanceId: string; durationMs: number | null    // if the cue's media was never
                                                // probed, the engine adopts this to schedule the natural end
      positionMs?: number }                     // video: where in the file the first frame is. A video with
                                                // no durationMs is timed from this event (4.3)
  | { kind: 'ended'; instanceId: string }       // media reached its natural end
  | { kind: 'stopped'; instanceId: string }     // after a fade-out or stop
  | { kind: 'error'; instanceId: string; message: string }
  | { kind: 'warning'; instanceId: string; message: string }  // still playing, not as cued (e.g. a video with no working sound output)
  | { kind: 'track'; instanceId: string; index: number; count: number; name: string }  // playlist: this track is now playing (index 0-based in this pass)

interface EngineStatus {
  playhead: { sceneId: string; cueId: string | null } | null   // cueId null = parked at end of scene
  instances: Array<{
    instanceId: string; cueId: string; sceneId: string; type: Cue['type']; name: string
    state: 'prewait' | 'fading-in' | 'running' | 'fading-out'
    level: number; elapsedMs: number; remainingMs: number | null; error: string | null
    track?: { name: string; number: number; count: number } | null   // playlists: the track playing (number 1-based)
  }>
  lightMaster: number
  blackout: boolean
  errors: Array<{ instanceId: string; cueId: string; sceneId: string; name: string; message: string; atMs: number }>
}
```

`elapsedMs` is time since the trigger while in `prewait`, else time since the cue started;
`remainingMs` is the pre-wait left, else the time until the instance is done (null if unknown).
`level` of a light cue is its own envelope over the fixtures it still owns (floors are not counted). Failed
instances are finished at once, so their failures surface in `errors` (newest last, at most 20).

Status is pushed to the control window on every state change and at 10 Hz while anything is live.
A media `error` marks the instance failed, surfaces in status, and finishes the instance so the show
carries on; one broken file must never wedge the cue list.

## 6. IPC

One typed contract in `src/shared/ipc.ts`, exposed to renderers through the preload script as
`window.cue`. `contextIsolation` on, `nodeIntegration` off, no remote module.

- control -> main (invoke): `show.get`, `show.replace(show)`, `show.new`, `show.open`, `show.save`,
  `show.saveAs`, `media.pick(kind)`, `media.reprobe({ cueId })`, `transport.*` (the Engine verbs above plus `transport.status`),
  `system.displays`, `system.serialPorts`, `system.networkInterfaces` (IPv4 interfaces: name,
  address, netmask, broadcast, internal; for an output's interface picker), `lighting.testOutput(outputId)`
  (opens a failed output now and sends the current frame; on success `{ ok: true, proof, message }`
  where `proof` says what was shown: `'sending'` for Art-Net/sACN, the OS took the packet and nothing
  confirms a receiver; `'port-accepting'` for Enttec, the port is open and a frame was written),
  `lighting.identify(fixtureId)` (`{ ok: true, message }` when the flash was requested, which is
  not proof that the light showed it; `{ ok: false, error }` and nothing requested when something
  known here stops it: blackout, an output that is off or not working, an unpatched fixture, a
  Bluetooth light that is not connected), `lighting.subscribeFrames({ on })`,
  `script.pick` (native dialog filtered to script files, then reads the picked file; `null` when
  cancelled) and `script.load` (reads the loaded show's script again, path from main's show, after
  any network-computer question is answered; `null` when the show has none). Both answer
  `{ ok: true, path, name, content } | { ok: false, path, name, error }`, `content` being
  `{ format: 'pdf', bytes } | { format: 'image', mime, bytes } | { format: 'text', text } |
  { format: 'word', html, warnings }` (3.4).
  `playlist.pick` (native folder dialog; `{ path } | null`) and `playlist.list({ cueId })` (the
  audio files in that cue's folder, the folder taken from main's show, never from the renderer:
  `{ ok: true, folder, tracks: string[], truncated } | { ok: false, folder, error }`), 4.8.
- main -> control (events): `show.changed` (the show state plus `cause`: `replace` | `new` |
  `open` | `save` | `saveAs` | `launch`), `show.dirty`, `show.flushRequest` (see closing below),
  `engine.status`, `lighting.frame`
  (fixture states + per-output universe bytes + output health, 10 Hz, only while subscribed),
  `ble.command` (a Bluetooth fixture's state, its saved device and whether blackout is on),
  `ble.fixtures` (the ids of the show's Bluetooth fixtures, whenever that set changes),
  `ble.devices` (the Web Bluetooth device chooser's scan results).
- control -> main: `show.flushed { requestId, unapplied }`, the answer to `show.flushRequest`;
  `show.pending { pending, unapplied }` whenever the control window starts or stops holding edits
  main has not accepted (or a text field is being typed in), so a clean close needs no round trip.
- `show.changed` with `cause: 'saveAs'` also carries `moved { from, to }` (the show file before and
  after). The control window then re-points relative media paths in its whole undo history with
  main's own rule through `show.mapMediaPaths({ paths, from, to })` (pure path arithmetic in
  `src/main/show/paths.ts`, no file access).
- `media.check` returns the loaded show's cues whose media file cannot be read (paths resolved in
  main from the show; bounded, `src/main/mediaCheck.ts`). The control window calls it when a show
  loads, after media edits and when it regains focus, and flags those cues before the show.
- Media on network computers (Windows `\\host\share\...` paths; `src/main/mediaTrust.ts`): a show
  file is data from elsewhere, and touching such a path makes Windows connect and sign in to that
  host. Main checks, probes, preloads and plays a show's network media only on hosts the operator
  trusts: the host the show file itself is on, or one they allowed when asked ("Allow <show> to use
  media on this network computer?", default Don't Allow; remembered in `userData/trusted-media-hosts.json`,
  never in the show). Until then those cues count as missing media and `cue-media://` serves nothing
  for them. Mapped drive letters are local paths and are not asked about.
- Show files are at most 16 MB on disk (`MAX_SHOW_FILE_BYTES`), on Open and on Save: a save that
  would be larger indented is written as compact JSON, and one that is still too large is refused
  before anything is written (the old file stays, the show stays unsaved).
- A show replaced from outside the control window (closing it, a show file opened from the OS) first
  asks the window for its pending edits (`show.flushRequest`, 1 s). Edits it reported and then did
  not confirm in time are never dropped silently: the question that follows says so (`src/main/closeFlush.ts`).
  A show opened from the OS goes to the window as `show.changed` with a marker (`replaced`). The
  window answers it (`show.flushed`) in the step in which it takes that show, and until then main
  drops the window's `show.replace`: a busy window's late edit was made to the previous show. A page
  that starts (its first `show.get`) holds nothing older and ends that too; a starting page also
  keeps a `show.changed` that arrives before its controller listens.
- main -> control: `menu.command { command }` from the application menu (`src/main/appMenu.ts`):
  File (New, Open, Save, Save As) and Edit (Undo, Redo) run through the control window's own
  handlers and rules; Cut/Copy/Paste/Select All are the standard roles for text fields. The menu
  shows the shortcuts but does not register them (the page handles them). Reload, Force Reload and
  DevTools exist only in development builds, so a production window cannot be reloaded from the
  keyboard.
- control -> main (MIDI, 4.7): `midi.status`, `midi.refresh` (ask the host for its ports again;
  answers the new state, at most 3 s), `midi.test({ message, outputName, off })`. main -> control:
  `midi.status` whenever it changes. main -> audio window: `midi.command` (`send`, `want`,
  `refresh`, `flush`); audio window -> main: `midi.state`, `midi.ack`, `midi.failed`. Main takes
  `midi.state` only from the audio window, and `midi.ack` / `midi.failed` only from the host it
  adopted.
- control -> main (Spotify, 4.9): `spotify.status`, `spotify.setClientId({ clientId })`
  (letters and digits, at most 64), `spotify.connect` (resolves when the sign-in finishes, fails or
  is cancelled), `spotify.cancelConnect`, `spotify.disconnect`, `spotify.devices` (list again),
  `spotify.lookup({ uris })` (playlist and album names, at most 200), `spotify.test({ cue })`,
  `spotify.testStop`. main -> control: `spotify.status { state: 'no-client-id' | 'disconnected' |
  'connecting' | 'connected', clientId, redirectUri, account, persistent, error, devices,
  devicesError }` whenever it changes. Only the control window may ask.
- control -> main (BLE bridge): `ble.state` (connection status per fixture), `ble.chooseDevice`
  (the operator's pick from a `ble.devices` list, or null to cancel; main accepts only a listed id).
- main -> audio / output windows: `media.command`. They answer with `media.event`.

Exact payloads and results are in `src/shared/ipc.ts` (`invokeRequestSchemas`, `InvokeResults`,
`sendPayloadSchemas`, `EventPayloads`). `window.cue` is `{ invoke(channel, payload?), send(channel,
payload), on(channel, listener) -> unsubscribe, platform }`; the preload only allows the listed
channels. Main accepts an invoke/send only from the **main frame** of one of its registered
windows (`senderFrame === sender.mainFrame`); subframes and destroyed frames are refused.

- `show.open` and `show.saveAs` show a file dialog; they never take a path from a renderer. A show
  can be opened at launch with `--show <path>` or `CUE_SHOW`. `show.save` on an untitled show
  behaves like `show.saveAs`.
- Unsaved changes: `show.new`, `show.open` and closing the control window (which quits the app)
  first ask Save / Don't Save / Cancel in a native dialog. Save on an untitled show asks where;
  cancelling that cancels the whole action.
- Closing: before deciding, main sends `show.flushRequest` and waits for `show.flushed` (at most
  `CLOSE_FLUSH_TIMEOUT_MS`, 1 s, `src/main/closeFlush.ts`), so the control window's pending edits
  are applied first and an edit made just before closing still counts as unsaved. With no answer
  in time, main decides on what it has.
- A running show (any live cue instance) is never stopped by New, Open, an open from the OS or
  closing without asking, even when it is saved: "A show is running. Stop it and open <name>?" (or
  "... and close Cue Control?"), Cancel by default. Every guard asks **one** question
  (`src/main/showActions.ts`): running wins and also names unsaved changes (Save, Stop and ... /
  Stop and ... Without Saving / Cancel); otherwise Save / Don't Save / Cancel; otherwise, when the
  only problem is edits main rejected (`unapplied`), "Close without the changes that were never
  applied?". Rejected edits are mentioned in whichever question is asked; they are never a second
  dialog. The application menu's New and Open go through the same `show.new` / `show.open` paths.
- `show.open` reads and validates the new file first. Only if that succeeds does main `stopAll()`
  the old show and then swap; a file that fails leaves the running show untouched. `show.new`
  likewise stops the old show just before swapping.
- A save captures the show and the document generation when it is **requested**. After writing,
  in-memory media paths are re-pointed from the store's file path at that moment (which an earlier
  queued Save As may already have changed), never from the path captured at request time. A save still
  writing when New or Open swaps in another show finishes writing the old show's file, but does
  not give the new show that path and does not mark it saved. A save still queued behind another
  when New or Open happens does not write at all; it fails with "Not saved: another show was
  opened or created before this save could run".
- One instance only: a second launch exits and focuses the running control window.
- `media.command` to renderers is the engine's `MediaCommand` except that `play` also carries
  `url: string | null` (the `cue-media://` URL of the file), and for a playlist `url: null` with
  `tracks: { name, url }[]` (4.8).
  `preload` also carries `items: { cueId, cue, url }[]`, the standby cues of the receiving window
  resolved by main (a renderer cannot map cue ids to files).
- main -> audio window: `media.probe { requestId, url, kind }`, answered with `media.probeResult
  { requestId, durationMs, width, height, error }` (used by `media.pick` and `media.reprobe`; the
  file is served through a temporary `cue-media://` entry until the probe, retries included, is
  over). A probe asked for before the audio window is ready (at launch, while it is recreated) is
  queued, never dropped; one that window never answered because it died is sent to its
  replacement; each attempt is bounded at 8 s and a timed-out attempt is retried once (16 s at
  most). In the audio window a length the container header does not carry (Ogg, some MP3/WebM:
  `Infinity`/`NaN` at `loadedmetadata`) is read by seeking past the end and reading `duration` on
  `durationchange`/`seeked`, within a 7 s bound. A length that still cannot be read is null, never
  guessed.
- `media.reprobe({ cueId })` reads the length and size of a cue's media again. The file is the
  cue's stored ref in the **loaded show** (resolved by main, never a path from a renderer). Result:
  `{ ok: true, ref, error }` with the same path and kind (`ref` has nulls and `error` says why
  when it still cannot be read), or `{ ok: false, error }` when the cue has no media in the loaded
  show or its relative path cannot be resolved (an untitled show).
  The control window offers it as "Read length again" on a cue whose length is unknown and adopts
  a changed ref as one undo step (a result for a file the cue no longer has is dropped). While a
  `media.pick` or `media.reprobe` is out, the button that started it is disabled and reads
  "Reading the file…"; a second press of that control is ignored until it settles, and nothing
  else waits for it (GO, Fade all and other edits go on).
- `system.displays` is implemented by the foundation; `system.serialPorts` (it needs `serialport`)
  and `system.networkInterfaces` by lighting-io; `media.pick` by the media slice. `media.event` reaches the engine only through
  the media slice's router, which forwards an event only when it comes from the window the
  instance was routed to and the instance is still live there (anything else is dropped).
- A player window that crashes, is closed, reloads, or stays unresponsive for 4 s reports `error`
  for what it was playing and is recreated. A video or image that has not shown its first frame
  `FIRST_FRAME_TIMEOUT_MS` (3 s, `src/shared/mediaTiming.ts`) after `play` fails with `error`:
  shorter than the engine's handoff safety window (`HANDOFF_SAFETY_MS`, 5 s, same file, which the
  engine imports), so a B
  that never appears lets A fade by its own rule instead of being cut under it.

Permissions (one policy, installed on every session): only the **main frame** of one of our own
registered windows, showing its own page, may use `speaker-selection` (choosing an audio output
with `setSinkId`) and pass the `media` permission *check* for audio (so `enumerateDevices()`
returns device labels; ids are hashed per origin and match between the control and audio pages).
Web MIDI (4.7) is granted only to the main frame of the window with role `audio` (the hidden
audio window, which hosts MIDI output), identified by its registered role, and to no other window:
`midi` and `midiSysex`, request and check. Both, because in Electron 45 a real
`requestMIDIAccess({ sysex: false })` reaches the request handler as `midiSysex` (its details
carry only `isMainFrame` and `requestingUrl`), so granting `midi` alone leaves Web MIDI refused.
Once `midiSysex` is granted Chromium also grants `{ sysex: true }`, and denying it in the check
handler does not stop that: the permission policy cannot keep SysEx out. What does is code (4.7):
the audio page loads only our own bundled scripts (CSP `script-src 'self'`, no navigation), its
host asks with `sysex: false` and refuses a MIDIAccess with `sysexEnabled` set, it sends only
complete channel voice messages (no status byte >= 0xF0), and main refuses anything else before
it reaches the host. Everything else is denied for every page and frame: camera/microphone
capture, clipboard (the operator UI keeps its own in-app clipboard), notifications,
page-requested fullscreen (main puts output windows in fullscreen itself), geolocation, Web MIDI
anywhere but the audio window, and WebHID/Web Serial/WebUSB (main opens serial ports natively). The policy lives in `src/main/media/permissions.ts`; a slice that needs
another permission adds it there, scoped the same way, and documents it here.
Web Bluetooth is not gated by these handlers in Electron 45 (no permission request, check or
device-permission call is made for it; verified from the control window's main frame): device
selection is the lighting slice's `select-bluetooth-device` chooser, attached to the control
window only, and pairing prompts go through its `setBluetoothPairingHandler`. Note that on Linux
Chromium exposes `navigator.bluetooth` only with `--enable-experimental-web-platform-features`.

Editing model: the control window keeps a working copy of the show, edits it locally (with
undo/redo), and sends `show.replace` debounced. Main validates and rejects a bad payload without
touching the current show. Main echoes an accepted replace as `show.changed` with `cause:
'replace'`, which the control window uses to keep its working copy and history; `new`, `open`
and `launch` replace both; `save` / `saveAs` with re-pointed media paths are adopted into the
working copy and its history.

Media reaches renderers through a custom `cue-media://` protocol that serves only files referenced
by the loaded show (looked up by an opaque token, never by a path taken from the URL), with HTTP
range support so video can seek. URLs look like `cue-media://media/<token>`; the token is an HMAC
of the absolute path with a per-run secret. Files of still-live instances stay allowed after an
edit removes their cue, so a playing video can keep seeking. A playlist cue's folder (of the
loaded show or a live instance) allows the audio files directly in it, registered when main lists
that folder; nothing in subfolders and nothing outside a named folder (a link is followed only to
an audio file inside the folder's real path, checked again when a track is requested, 4.8). Only files whose extension is a known
media type consistent with the ref's `kind` are ever served: audio (`.mp3 .wav .wave .m4a .aac .ogg
.oga .opus .flac .aif .aiff`, plus the video containers for their soundtrack), video (`.mp4 .m4v
.mov .webm .mkv .ogv`), image (`.png .jpg .jpeg .gif .webp .bmp .avif`). Anything else is 404,
even when a show references it. Responses carry `Access-Control-Allow-Origin: *` (the scheme is
`corsEnabled`), because players decode audio with `fetch` and route `<audio>`/`<video>` through Web
Audio, which needs CORS.

Every renderer page carries a strict Content-Security-Policy in its HTML: `default-src 'self';
script-src 'self'; style-src 'self'; img-src 'self' cue-media: data:; media-src cue-media:;
connect-src 'self' cue-media:; font-src 'self' data:; object-src 'none'; base-uri 'none';
form-action 'none'`. Only the dev server relaxes it, adding `'unsafe-inline'` to script and style
and the localhost websocket to `connect-src`, for the Vite client.

Renderers never talk to Spotify: every Spotify request is made by main (`net.fetch`), so the CSP
above is unchanged. The Spotify sign-in listener (4.9) is the app's only HTTP listener: bound to
127.0.0.1, one answer, at most 3 minutes. `CUE_SPOTIFY_ACCOUNTS_URL` and `CUE_SPOTIFY_API_URL`
point main at the tests' fake Spotify server; they are honoured only in an unpackaged build
(`!app.isPackaged`) and only for `http://127.0.0.1` URLs.

## 7. Lighting output

A 40 Hz loop in main: `engine.lightFrame(now)` -> encode DMX fixtures into one 512-byte buffer per
output -> send. Drivers:

- **Art-Net** (ArtDmx over UDP 6454), broadcast or unicast.
- **sACN / E1.31** (UDP 5568), multicast or unicast, stable CID, sequence numbers, priority.
- Both bind to the output's `interfaceAddress` when set (and sACN multicast sends on it). An
  address that is not on this machine fails the open with a clear health error and is retried, so
  an adapter plugged in later is picked up.
- **Enttec DMX USB Pro** over `serialport` (label 6 frames). FTDI "Open DMX" dongles are not
  supported: they need break timing a serial API cannot give reliably. The baud rate is not used
  for timing: the Pro's FTDI FIFO interface and native-USB CDC devices (e.g. an ESP32-S3 dongle)
  are baud-independent. Interfaces built on a plain USB-UART bridge (CP210x, CH340 and similar),
  whose line actually runs at the configured baud rate, are **not supported** by the `enttec-pro`
  output. A port chosen from the list saves the interface's USB `serialNumber` with the port name.
  With one saved, every open (the first and each reconnect) asks the system which port carries
  that serial number (compared without case), opens that port even when its name changed, and
  fails with a health error when it is not connected or the port list cannot be read; it never
  falls back to the saved name. When several connected interfaces report the same serial number
  (clones do), the output reports the ambiguity and stays closed. Without a saved serial number (older files, typed
  ports, interfaces that report none) the port name is all there is, as before.
- **Bluetooth (Neewer)**: main sends changed fixture states to the control window's BLE bridge,
  which writes GATT over Web Bluetooth. Rate-limited per light with newest-wins coalescing.
  Unverified against real hardware so far.

A switched-off output (`enabled: false`) has no driver and sends nothing, panic blackouts included;
its health state is `off`. Switching it off closes the driver cleanly (sACN sends its
Stream_Terminated packets); switching it on opens it through the normal path. Fixtures patched to
it are not a patch problem, and `lighting.frame` still carries its encoded universe, so the monitor
shows what it would send. `lighting.testOutput` on it fails with "This output is switched off" and
does not open it.

A driver failure (port unplugged, socket error, a serial write still pending after 400 ms) is
reported in status and retried with backoff. It never throws into the loop and never stops the
other outputs. A UDP **send** error (ENETUNREACH, EHOSTUNREACH, EPERM, ENOBUFS) is soft: the
socket is kept, every frame is still sent, health is `failing` with the error (logged once, then at
most every 10 s), and it is `ok` again on the first send that succeeds. Only a socket-level error
closes and reopens a UDP driver.

Blackout holds after the mix too. The engine zeroes the mix; the lighting service then cancels any
Identify flash while blackout is on and refuses to start one, and each `ble.command` carries the
flag, so the bridge refuses its own Test flash and ends one that is running.

Which light a Bluetooth fixture drives is the show's decision, and the bridge follows it. A
command whose saved device differs from the previous command's is a change of unit: the link to a
bound light that is not that unit is dropped (another show with the same fixture id, an edited
patch). A command that repeats the old saved device changes nothing, so a Choose or Forget whose
show edit is still on its way is not undone. `ble.fixtures` retires every light whose fixture left
the show: link, reconnect and retry timers go, and a chooser or lookup still in flight binds
nothing. Forget drops the link and clears the fixture's `deviceName` and `deviceId` in the show.

Bluetooth delivery: main sends a fixture's state only when it changes, so the bridge owns
convergence. A failed write drops what the bridge believes the light has and re-applies the latest
state after 250 ms, doubling to 4 s, at most 6 times per link; past that, or after a write timeout
(when no further GATT write is started on that link), the link is restarted and the reconnect
re-applies the state.

Web Bluetooth switches: the lighting slice's `preReady()` (called by the bootstrap before 'ready')
adds `--enable-features=WebBluetooth` (without it `navigator.bluetooth` is undefined on Linux;
Chromium ships the API enabled on Windows and macOS) and `--enable-blink-features=WebBluetoothGetDevices`
(`navigator.bluetooth.getDevices()`), merged into any existing values. It must **not** enable
`WebBluetoothNewPermissionsBackend`: Electron 45's Bluetooth delegate does not implement the
permission methods that backend calls, so every GATT call would be refused and the renderer
killed. On Linux the OS needs BlueZ. On macOS the system asks the operator for Bluetooth access on
first use; Electron's default Info.plist already declares `NSBluetoothAlwaysUsageDescription`
(generic wording), which a packaged build should keep, ideally with app-specific text. The bridge asks `getAvailability()` (bounded to 3 s) at start and before each
choose, follows `availabilitychanged`, and bounds `requestDevice()` to 70 s; without an adapter
the panel says "No Bluetooth adapter available on this computer." and does not open a chooser.

Bluetooth after a reload or restart: Electron 45 cannot restore a Web Bluetooth grant without a
user gesture. Its delegate's `GetPermittedDevices()` is not implemented, and no device-permission
handler covers Bluetooth. With `WebBluetoothGetDevices`, `getDevices()` can return devices chosen
earlier in the same run (e.g. after a window reload), which the bridge uses to reconnect without a
click; nothing survives an app restart. Otherwise a fixture with a saved `deviceName` reports
"Needs re-selecting" (`LightView.needsReselect`), and the panel offers Re-select, which scans for
that name only.

Lights that share a name: a pick in the chooser saves the unit's `deviceId` (the id Electron's
`select-bluetooth-device` lists) next to its name. Re-select answers the chooser on its own only for the unit with the saved
id, in whatever order the scan finds units. With only a name saved (older files) nothing is picked
for the operator; the list marks same-named units with the end of their id. `getDevices()` restores
a light without a click only by the saved id (known for units picked in this run), or, with no id
saved, when exactly one granted device and one fixture carry that name; a second fixture arriving
with the same name takes such a restore back.

Encoding (`src/main/lighting/patch.ts`): values are `round(v * 255)`. A profile without an
`intensity` channel multiplies intensity into red/green/blue/white/amber. `white` takes
min(r, g, b) out of the RGB channels; `amber` then takes min(r, g) of what is left. `cct` maps
2700..6500 K linearly onto 0..255 and sits at 5600 K when the topmost entry is not a CCT entry; it is
never scaled by intensity. Fixtures past channel 512 or with a missing output/profile are skipped;
on overlapping addresses the later fixture in the show wins. Both are reported in `lighting.frame`
(`patch`) as structured `PatchProblem`s: `kind` (`overlap | overflow | missing-output |
missing-profile | empty-profile`), `fixtureId`, `otherFixtureId`, `outputId`, `profileId`,
`firstChannel`/`lastChannel` (1-based) and, for overlaps, `overlapRole` (`wins` for the later
fixture, `loses` for the earlier; an overlap is reported once on each of the two). `message` is for
people and uses fixture and output names. Error texts in `OutputHealth.error`,
`TestOutputResult.error` and Bluetooth messages are plain messages (`src/shared/errorMessage.ts`:
no "Error:" prefixes). Health per output is `off | opening | ok | failing | retrying` with the next retry time; the backoff
doubles from 0.5 s to 10 s and resets after 5 s without a fault. sACN uses a CID stored once per
install in the app's userData folder and sends three Stream_Terminated packets on close.

## 8. Repository layout and slice ownership

```
src/shared/**                 model, zod schema, defaults, curves, ipc contract        foundation
src/main/index.ts             bootstrap and wiring                                      foundation
src/main/{context,ipc,ipcSender,windows,logger,args,showActions}.ts  context, IPC, windows, show actions  foundation
src/main/show/**              show store, file IO                                       foundation
src/main/engine/**            cue engine and light mixer                                foundation
src/main/mediaProtocol.ts     cue-media:// handler                                      foundation
src/preload/**                contextBridge                                             foundation
src/main/lighting/**          output loop, DMX encode, drivers                          lighting-io
src/renderer/control/ble/**   Web Bluetooth bridge                                      lighting-io
src/main/media/**             window management, command routing, probing               media
src/main/midi/**              MIDI output: engine messages to the host, status, quit flush  midi
src/main/script/**            script.pick / script.load, Word conversion process        script
src/main/spotify/**           Spotify sign-in, token store, Web API, stepped-fade player  spotify
                              (CUE_MEDIA=simulated swaps in a simulated player, no windows)
src/renderer/audio/**         audio player window (and the Web MIDI host, midi.ts)      media (midi.ts: midi)
src/renderer/output/**        video output window                                       media
src/renderer/control/**       operator UI (everything but ble/), script pane in script/ control-ui
src/renderer/global.d.ts      types window.cue for every renderer                       foundation
tests/unit/<area>/**          Vitest unit tests                                          each slice adds its own folder
tests/e2e/**                  Playwright Electron tests                                  each slice adds its own file
examples/**                   demo show, its media and its script (examples/script,
                              written by scripts/make-sample-scripts.mts)                foundation
```

The foundation leaves a stub module with a `register(ctx)` entry point for each later slice and
calls it from `src/main/index.ts`, so later slices fill in their own folders and do not edit the
bootstrap. A slice that needs a contract change edits `src/shared` and says so in its report.

`register(ctx: MainContext)` (types in `src/main/context.ts`) may return a disposer, awaited for at
most 3 s on quit. `ctx` holds `engine`, `show` (the store), `ipc` (`handle` / `on` with Zod
validation, `send`, `broadcast`), `windows` (`create(role, page, opts)` with the secure defaults,
`get`, `roleOf`, `all`), `media` (`urlFor(ref)`, `temporaryUrl(absPath, kind)`, `onCommand(listener)`), `engineEvents`
(`onStatus`, `onPanic`, `onMidi`, `onSpotify`), `mediaPaths` (`resolve`, `toStored`, `settled()`: resolves once a pending
network-computer question has been answered) and `log`. `writeFileAtomic(target, data, mode = 0o644)` (`src/main/show/atomicWrite.ts`)
takes a file mode, so private files such as `spotify.json` are written 0600. Renderer pages are
`src/renderer/{control,audio,output}/index.html`; they are already in the build config.

## 9. Not in v1

Pause/resume, timecode/MIDI-input/OSC triggers (MIDI cues send; nothing listens to MIDI input), MIDI
SysEx and MIDI clock, a remote control page, moving-light attributes beyond
intensity and colour, effects (chases, strobes), projection mapping, collecting media into the show
folder, signed installers. Keep the model open to them, build none of them. Script pane: text
search, a separate script window, PDF annotations or text selection, CJK PDFs whose fonts are not
embedded, legacy `.doc`, `.rtf`, `.odt` and Final Draft `.fdx` (save those as PDF).
