<img src="assets/icon.svg" width="64" height="64" alt="">

# Cue Control

A show controller for live video and stage, for Windows, macOS and Linux. It fires audio, video and
lighting cues from one cue list, like QLab, with two differences:

- **One cue is one thing.** A cue owns its whole life: when it starts, a pre-wait, a fade in, how
  long it lives, a fade out and what ends it. There are no separate fade or stop cues. "Bring the
  music in over 3 s and take it out over 5 s at the next GO" is one cue with two numbers, drawn as
  an envelope you can drag or type.
- **Shows are split into scenes.** You work one scene at a time instead of one endless list.

One GO can start several cues of any type together. Crossfades between looks and between full-screen
videos do not dip through black.

<!-- section: download-and-install (owned by the packaging slice; edit freely, keep the markers) -->
## Download and install

Installers are built for every push to `dev` and `main` by the **Build installers** workflow
(Actions tab > a run > *Artifacts*; you need to be signed in to GitHub), and attached to a draft
GitHub release for each `v*` tag.

| System | File | Notes |
|---|---|---|
| Windows 10/11 (64-bit) | `CueControl-<version>-win-x64.exe` | Installer. Installs for your user only; no administrator rights needed. |
| | `CueControl-<version>-win-x64-portable.zip` | Portable: unzip anywhere and run `Cue Control.exe`. |
| macOS on Apple silicon (M1 and later) | `CueControl-<version>-mac-arm64.dmg` (or `.zip`) | |
| macOS on Intel | `CueControl-<version>-mac-x64.dmg` (or `.zip`) | |
| Linux (64-bit) | `CueControl-<version>-linux-x64.deb` | Debian, Ubuntu and derivatives: `sudo apt install ./CueControl-<version>-linux-x64.deb` |
| | `CueControl-<version>-linux-x64.AppImage` | Any distribution: `chmod +x` it and run it. |

**These builds are not code-signed or notarised**, and the app does not update itself. Windows and
macOS will warn you the first time you open it. This is expected for unsigned apps. Do not turn
off SmartScreen or Gatekeeper; allow just this app as described below.

**Windows, first launch.** Run the installer. If Windows shows *Windows protected your PC*
(Microsoft Defender SmartScreen), click **More info**, then **Run anyway**. The installer puts the
app in `%LOCALAPPDATA%\Programs\cue-control`, adds Start menu and desktop shortcuts, starts the
app, and makes `.cueshow` files open in Cue Control. The portable zip can show the same SmartScreen
warning when you first run `Cue Control.exe`. To uninstall, use Settings > Apps > Installed apps.

**macOS, first launch.** Open the `.dmg` and drag **Cue Control** into **Applications**. Then open
it from Applications. macOS refuses the first time: *"Cue Control" Not Opened* / *Apple could not
verify "Cue Control" is free of malware*. Click **Done** (not *Move to Trash*), then:

- macOS 15 Sequoia and later: open **System Settings > Privacy & Security**, scroll down to
  *"Cue Control" was blocked to protect your Mac*, click **Open Anyway**, enter your password, and
  click **Open Anyway** again.
- macOS 14 Sonoma and earlier: in Finder, right-click (Control-click) **Cue Control** in
  Applications, choose **Open**, then click **Open** in the dialog. (On Sequoia this shortcut no
  longer works; use Privacy & Security.)

You only do this once per installed copy. The check happens because the browser that downloaded the
file marked it with the `com.apple.quarantine` attribute, and that mark is copied to the app when
you drag it out of the dmg. Copies that never had the mark (for example, ones you built yourself)
open without asking. The app has an ad-hoc signature, not an Apple Developer ID, so macOS cannot
tell who made it. After you allow it, `.cueshow` files open in Cue Control.

**Linux.** The `.deb` installs to `/opt/Cue Control`, adds a menu entry and the `.cueshow` file type,
and on Ubuntu 24.04 and later installs the AppArmor profile Electron's sandbox needs. Prefer it on
Ubuntu. The AppImage needs FUSE 2 (`sudo apt install libfuse2t64` on Ubuntu 24.04). Without FUSE,
run it with `--appimage-extract-and-run`. On Ubuntu 24.04 and later the AppImage may refuse to start
because of the system's restriction on unprivileged user namespaces; use the `.deb` there.

**The demo show** ships with the app. Start it with `--demo` to open it, for example
`open -a "Cue Control" --args --demo` on macOS, or
`"%LOCALAPPDATA%\Programs\cue-control\Cue Control.exe" --demo` on Windows. It lives in the app's
`resources/examples` folder (`Cue Control.app/Contents/Resources/examples` on macOS).

**Build the installers yourself** on the system you are building for (installers are not
cross-built): `npm ci`, then `npm run dist`. They land in `dist/`. `npm run smoke:packaged` then
installs or unpacks each one, opens the demo in it, fires GO and checks that audio, video and the
serial-port module work. On Windows the installer check really installs Cue Control into your user
account (and uninstalls it after), so it is skipped unless you add `--allow-install`
(`npm run smoke:packaged -- --allow-install`; CI does this), and it refuses to run over an existing
install. The portable zip, dmg, AppImage and deb checks only unpack into a temporary folder. On Linux, run both under a umask of 022 (`umask 022`), or the `.deb` gets
private file modes; the smoke test checks for this. `npm run icons` regenerates the icons in
`build/` from `assets/icon.svg` (on Linux under `xvfb-run -a`).
<!-- /section: download-and-install -->

## What works today

- **Operator window**: scenes, a cue list grouped into GO steps, a large GO with the whole standby
  step spelled out, Fade all out (Esc), Panic (Shift+Esc), light master and blackout, a running-cues
  panel with fade out and cut per cue, undo/redo, a Show mode that locks editing, and keyboard
  operation throughout (press `?` in the app for the shortcuts).
- **Audio**: Web Audio playback with sample-accurate fades, volume, pan, trims, loops and a choice
  of output device per cue or per show.
- **Playlists** (pre-show and walk-in music): point a cue at a folder of music and GO plays its
  tracks shuffled or in name order, crossfading between them and looping until the next GO fades it
  out. The running-cues panel shows the track playing and a Skip button.
- **Video and images**: one window per video output (fullscreen or windowed, on any display),
  background and overlay layers, fit, opacity, loops, holding the last frame, dipless crossfades.
- **Lighting**: Art-Net, sACN and Enttec DMX USB Pro outputs at 40 Hz; DMX fixtures with built-in
  and custom profiles; looks with intensity, colour and white temperature; a live monitor of every
  fixture and channel. Neewer Bluetooth lights through the operator window.
- **Script**: open the show's script (PDF, Word `.docx`, text, Markdown, Fountain or an image) in a
  pane beside the cue list. Every cue you mark in it shows as a line with its number; in Show mode
  the script scrolls to the standby cue as you GO. In Edit mode click to mark cues one after another,
  drag a mark to move it, or right-click to add a new cue at that point, in script order.
- **Spotify**: a Spotify cue starts a playlist or album in your own Spotify app (on this computer,
  a phone or a speaker) and fades Spotify's volume down and pauses it on the next GO. See
  [Spotify cues](#spotify-cues).
- **Show files**: one `.cueshow` JSON file per show, validated on load and saved atomically; media
  and the script next to the show are stored with relative paths.

`examples/demo.cueshow` is a small three-scene demo with generated test media and a three-page PDF
script with every cue marked (press **Script** in the top bar).

![The demo in Show mode: the script follows standby (amber), the running cue is green](docs/images/script-pane-show.png)

### Before you switch a lighting output on

Every DMX output has a **Sending** switch in Setup, and a new output starts with it off: nothing
goes out until you turn it on, and the line under the switch says where it will send. On a shared
network that matters. An Art-Net output aimed at a broadcast address (the default
`255.255.255.255`, or an address ending in `.255`) and an sACN output with no address (multicast)
send to **everyone on that network** who listens to that universe, including another company's
lighting desk or a house rig. Turning such an output on can black out or override lights that are
not yours. Point it at your own node's address, or use a universe nobody else uses, before you
switch it on. The demo show ships with its output switched off.

## Spotify cues

A Spotify cue remote-controls your Spotify app; Cue Control does not play the sound itself, it
comes out of whatever device Spotify plays on. Fades are stepped (Spotify takes whole-percent
volume, at most four changes a second). It needs **Spotify Premium**, and you connect it once per
computer, not per show:

1. Sign in at <https://developer.spotify.com/dashboard> and create an app (choose the Web API).
2. Add this exact Redirect URI to the app: `http://127.0.0.1:43819/callback`
3. While the app is in Development Mode, add the Spotify account you will use under
   **User Management** (up to five accounts).
4. In Cue Control open **Setup > Spotify**, paste the app's **Client ID**, press **Connect** and
   allow access in the browser.
5. Open Spotify on the device that should play, then add a Spotify cue (Ctrl+6), paste a playlist
   or album link (Share > Copy link) and use **Test on device**.

Spotify's terms are for personal, non-commercial listening: playing it to an audience in a public
venue is your responsibility to license.

## What is not verified yet

Everything above is tested automatically on Linux, Windows and macOS (on Linux in a virtual
display), with the real players and real network output measured end to end. It has **not** been checked on:

- real sound hardware beyond the default output (other output devices are tested with fake devices),
- several physical displays and projectors,
- real DMX fixtures, interfaces or nodes, and real Bluetooth lights (the Bluetooth code has never
  talked to a Neewer light),
- Spotify cues against the real Spotify service (the tests use a fake Spotify server),
- a real show on Windows or macOS (the automated tests run there in CI, on virtual machines with
  no sound or lighting hardware).

Treat a first show on new equipment as a rehearsal.

## Run it from source

You need [Node.js](https://nodejs.org) 24 (see `.nvmrc`) and npm. On Linux, opening Enttec USB
interfaces needs permission to use serial ports (on most distributions, membership of the
`dialout` group).

```sh
npm ci
npm run dev                                       # development, with hot reload
npm run dev -- -- --show examples/demo.cueshow    # open a show at launch
npm run build && npm start                        # run the production build
```

A show can also be opened at launch with `--show <path>` or the `CUE_SHOW` environment variable.
To install a built copy instead, see [Download and install](#download-and-install).

## Run the tests

```sh
npm run typecheck   # every TypeScript project: main, preload, renderers, tests, tooling
npm run lint
npm test            # unit tests (Vitest)
npm run e2e         # builds, then runs the Electron end-to-end tests (Playwright)
```

On Linux `npm run e2e` runs under `xvfb-run`, so it needs the `xvfb` package; on Windows and macOS it
uses the desktop session. Each test starts its
own copy of the app with a private profile folder. Tests only switch on outputs aimed at loopback
addresses (127.x.x.x), so nothing reaches the network. `tests/e2e/app.spec.ts` is the whole-product
test: it builds a show from nothing in the operator window, checks that a new Art-Net output sends
nothing until it is switched on, runs the show, and measures the audio level inside the audio
player (just before the sound device), the pixels of the video output window and the Art-Net packets
received on loopback; then it saves, relaunches and does it again. It does not listen to a
loudspeaker or look at a projector.

## Build your own DMX dongle

`firmware/` holds firmware for a home-built ESP32-S3 DMX512 dongle that Cue Control can drive over
Ethernet (Art-Net / sACN) or USB (Enttec Pro protocol). It has not been tested on hardware yet; see
[`firmware/README.md`](firmware/README.md).

## How it is built

Electron, React and TypeScript. The main process owns the show, the cue engine and the lighting
output loop; the operator window, a hidden audio window and one window per video output are
renderers that talk to it over a typed IPC contract. The contract between the parts (the show
format, engine rules, IPC and output behaviour) is [`docs/DESIGN.md`](docs/DESIGN.md).

```
src/shared/       show model (Zod), defaults, curves, the typed IPC contract
src/main/         Electron main: show store, cue engine, media routing, lighting output
src/preload/      the window.cue bridge
src/renderer/     the operator window (control), the audio player, the video outputs
tests/unit/       Vitest
tests/e2e/        Playwright (Electron)
firmware/         the DMX dongle
```
