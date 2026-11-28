<img src="assets/icon.svg" width="64" height="64" alt="">

# Cue Control

A cross-platform (Windows, macOS, Linux) show controller for live video and stage: audio, video and
lighting cues fired from one cue list, organised into scenes. Built with Electron, React and TypeScript.

Each cue carries its whole life (pre-wait, fade in, how long it lives, fade out, and what ends it), so
there are no separate fade or stop cues. Crossfades between looks and full-screen videos are dipless.
The contract between the parts of the app is [`docs/DESIGN.md`](docs/DESIGN.md).

> Status: early. The cue engine, show files and the wiring are in place; real audio/video playback,
> DMX/Bluetooth output and the full operator UI are being built. Until then media cues run on a
> simulated player, so the engine can be exercised end to end.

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

## Run

Needs Node 24 (see `.nvmrc`) and npm.

```sh
npm install
npm run dev                                   # development, with hot reload
npm run dev -- -- --show examples/demo.cueshow  # open a show at launch
npm run build && npm start                    # run the production build
```

A show can also be opened at launch with `--show <path>` or the `CUE_SHOW` environment variable.
`examples/demo.cueshow` is a small demo with three scenes and generated test media.

## Test

```sh
npm run typecheck   # every tsconfig project: main, preload, renderers, tests, tooling
npm run lint
npm test            # Vitest unit tests (engine, show model, show store, media protocol)
npm run e2e         # builds, then runs the Playwright Electron tests under xvfb-run (Linux)
```

`npm run e2e` expects `xvfb-run` (package `xvfb`) on Linux and saves screenshots to `artifacts/`.

## Layout

```
src/shared/      show model (Zod), defaults, curves, typed IPC contract
src/main/        Electron main: bootstrap, show store, cue engine, cue-media:// protocol
  engine/        the cue engine and light mixer (pure TypeScript, fake-clock tested)
  lighting/      DMX and Bluetooth output (in progress)
  media/         player windows and probing (in progress; simulated player for now)
src/preload/     the window.cue bridge
src/renderer/    control, audio and output windows
tests/unit/      Vitest
tests/e2e/       Playwright (Electron)
```
