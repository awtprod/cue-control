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

## What works today

- **Operator window**: scenes, a cue list grouped into GO steps, a large GO with the whole standby
  step spelled out, Fade all out (Esc), Panic (Shift+Esc), light master and blackout, a running-cues
  panel with fade out and cut per cue, undo/redo, a Show mode that locks editing, and keyboard
  operation throughout (press `?` in the app for the shortcuts).
- **Audio**: Web Audio playback with sample-accurate fades, volume, pan, trims, loops and a choice
  of output device per cue or per show.
- **Video and images**: one window per video output (fullscreen or windowed, on any display),
  background and overlay layers, fit, opacity, loops, holding the last frame, dipless crossfades.
- **Lighting**: Art-Net, sACN and Enttec DMX USB Pro outputs at 40 Hz; DMX fixtures with built-in
  and custom profiles; looks with intensity, colour and white temperature; a live monitor of every
  fixture and channel. Neewer Bluetooth lights through the operator window.
- **Show files**: one `.cueshow` JSON file per show, validated on load and saved atomically; media
  next to the show is stored with relative paths.

`examples/demo.cueshow` is a small three-scene demo with generated test media.

## What is not verified yet

Everything above is tested automatically on Linux in a virtual display, with the real players and
real network output measured end to end. It has **not** been checked on:

- real sound hardware beyond the default output (other output devices are tested with fake devices),
- several physical displays and projectors,
- real DMX fixtures, interfaces or nodes, and real Bluetooth lights (the Bluetooth code has never
  talked to a Neewer light),
- Windows and macOS (the code has no platform-specific paths, but nobody has run it there yet).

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
There are no installers yet.

## Run the tests

```sh
npm run typecheck   # every TypeScript project: main, preload, renderers, tests, tooling
npm run lint
npm test            # unit tests (Vitest)
npm run e2e         # builds, then runs the Electron end-to-end tests (Playwright)
```

`npm run e2e` runs under `xvfb-run`, so on Linux it needs the `xvfb` package. Each test starts its
own copy of the app with a private profile folder, and network output in tests goes to loopback
addresses only. `tests/e2e/app.spec.ts` is the whole-product test: it builds a show from nothing in
the operator window, runs it, and measures the sound level, the video pixels and the Art-Net
channel values that really come out; then it saves, relaunches and does it again.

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
