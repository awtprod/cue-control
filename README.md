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
