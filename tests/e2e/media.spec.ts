// Media slice end to end: real Web Audio and real video layers in Electron under xvfb, measured
// through the CUE_TEST_HOOKS probes (audio RMS per instance, layer opacity / presented) and through
// captures of the output window. The engine is driven with window.cue.invoke('transport.*') on the
// control page, never through UI selectors.
//
// Media (examples/media/e2e-*, ~47 KB), made with ffmpeg:
//   e2e-tone.ogg       sine=1000 Hz, 6 s, volume 0.5, mono Opus 24k
//   e2e-gray.webm      color=0xC8C8C8 160x90 25 fps 2 s, VP8
//   e2e-orange.webm    color=0xE0A040 160x90 25 fps 2 s, VP8
//   e2e-blue-h264.mp4  color=0x3080E0 160x90 25 fps 1 s, H.264 + AAC 440 Hz
//   e2e-audio-only.webm  sine=440 Hz 4 s, mono Opus 12k, no video track (a "video" that never shows a frame)
//   e2e-long.ogg       sine=500 Hz 100 s, mono Opus 6k voip (decodes to ~38 MB of stereo PCM: over budget)
//   e2e-no-length.webm color=0x50B050 160x90 + sine=330 Hz, 2.5 s, VP8 + Opus, written to a pipe
//                      (`-f webm pipe:1`), so its header carries no duration

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { EngineStatus } from '../../src/shared/engine'
import type { CueApi } from '../../src/shared/ipc'
import { FIRST_FRAME_TIMEOUT_MS } from '../../src/shared/mediaTiming'

declare global {
  interface Window {
    readonly cue: CueApi
  }
}

const root = join(__dirname, '../..')
const mediaDir = join(root, 'examples/media')
const artifacts = join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })

let app: ElectronApplication | undefined
let tmp: string | undefined

test.afterEach(async () => {
  if (app) {
    const proc = app.process()
    // Closing while cues run asks "A show is running. Stop it and close?" (DESIGN.md 6): stop them first.
    const control = app.windows().find((w) => !w.isClosed() && w.url().includes('/renderer/control/'))
    await control?.evaluate(() => window.cue.invoke('transport.stopAll')).catch(() => undefined)
    const closed = app.close()
    // A native dialog (e.g. unsaved changes) must never hang the suite.
    const done = await Promise.race([closed.then(() => true), sleep(10_000).then(() => false)])
    if (!done && proc.exitCode === null) {
      // The whole tree: on Windows the renderer and GPU processes outlive the main one and keep the
      // temp folder locked.
      if (process.platform === 'win32' && proc.pid !== undefined) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
      else proc.kill('SIGKILL')
    }
    if (!done) closed.catch(() => undefined)
  }
  app = undefined
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) // Windows releases files just after the processes exit
  tmp = undefined
})

// ---------------------------------------------------------------- show

const timing = (t: Partial<Record<string, unknown>> = {}) => ({ preWaitMs: 0, fadeInMs: 0, fadeInCurve: 'linear', fadeOutMs: 0, fadeOutCurve: 'linear', durationMs: null, ...t })
const audioRef = (file: string, durationMs: number | null) => ({ path: join(mediaDir, file), kind: 'audio', durationMs })
const videoRef = (file: string, durationMs: number | null) => ({ path: join(mediaDir, file), kind: 'video', durationMs, width: 160, height: 90 })

function audioCue(id: string, media: unknown, extra: Record<string, unknown> = {}) {
  return { id, name: id, type: 'audio', start: { trigger: 'go' }, timing: timing(), release: { on: 'none' }, media, ...extra }
}
function videoCue(id: string, media: unknown, extra: Record<string, unknown> = {}) {
  return { id, name: id, type: 'video', start: { trigger: 'go' }, timing: timing(), release: { on: 'replaced' }, media, outputId: 'out-a', layer: 0, loop: true, ...extra }
}

const cues = [
  // Stored without a length: media.reprobe reads it.
  videoCue('v-no-length', { path: join(mediaDir, 'e2e-no-length.webm'), kind: 'video', durationMs: null, width: null, height: null }),
  audioCue('a-tone', audioRef('e2e-tone.ogg', 6_000), { timing: timing({ fadeInMs: 600, fadeOutMs: 600 }) }),
  audioCue('a-short-tone', audioRef('tone.ogg', 3_000)),
  // A short video soundtrack whose saved duration would make it look too large to buffer.
  audioCue('a-soundtrack', audioRef('e2e-blue-h264.mp4', 100_000)),
  audioCue('a-bad-device', audioRef('e2e-tone.ogg', 6_000), { outputDeviceId: 'no-such-device-id' }),
  audioCue('a-missing', audioRef('e2e-missing.ogg', 1_000)),
  videoCue('v-gray', videoRef('e2e-gray.webm', 2_000)),
  videoCue('v-orange', videoRef('e2e-orange.webm', 2_000), { timing: timing({ fadeInMs: 1_500 }) }),
  videoCue('v-blue', videoRef('e2e-blue-h264.mp4', 1_000)),
  videoCue('v-missing', videoRef('e2e-missing.webm', 2_000)),
  videoCue('v-no-output', videoRef('e2e-gray.webm', 2_000), { outputId: 'out-nope' }),
  audioCue('a-fade-mid', audioRef('e2e-tone.ogg', 6_000), { timing: timing({ fadeInMs: 2_000, fadeOutMs: 1_000 }) }),
  // Streamed (the 100 s file never fits the decode budget), looping from 98.5 s with no out point.
  audioCue('a-loop-stream', audioRef('e2e-long.ogg', null), { loop: true, inMs: 98_500 }),
  audioCue('a-late', audioRef('e2e-tone.ogg', 6_000), { timing: timing({ preWaitMs: 100, fadeInMs: 1_000 }) }),
  // Stored length says 5 s (stale): the real file is 100 s and must not be decoded.
  audioCue('a-long-stale', audioRef('e2e-long.ogg', 5_000)),
  // Stale stored length (10 s for a 2 s clip): the player's own end comes first.
  videoCue('v-once', videoRef('e2e-gray.webm', 10_000), { loop: false }),
  videoCue('v-hold', videoRef('e2e-gray.webm', 10_000), { loop: false, holdLastFrame: true }),
  videoCue('v-trim', videoRef('e2e-gray.webm', 2_000), { loop: false, inMs: 500, outMs: 1_200 }),
  videoCue('v-trim-loop', videoRef('e2e-gray.webm', 2_000), { loop: true, inMs: 500, outMs: 1_000 }),
  videoCue('v-gray-fade', videoRef('e2e-gray.webm', 2_000), { timing: timing({ fadeOutMs: 800 }) }),
  videoCue('v-orange-slow', videoRef('e2e-orange.webm', 2_000), { timing: timing({ fadeInMs: 2_000 }) }),
  videoCue('v-no-frame', videoRef('e2e-audio-only.webm', 4_000), { timing: timing({ fadeInMs: 500 }) }),
  // Fired with delayVideoLoads(): 700 ms of picture that the output window is slow to bring up,
  // each with an after-previous follower on another layer (one launch never replaces itself).
  videoCue('v-late', videoRef('e2e-gray.webm', 2_000), { loop: false, inMs: 500, outMs: 1_200 }),
  videoCue('v-late-next', videoRef('e2e-orange.webm', 2_000), { start: { trigger: 'after-previous' }, layer: 1, release: { on: 'none' } }),
  // The same clip with a duration of its own: an operator deadline on the show clock.
  videoCue('v-deadline', videoRef('e2e-gray.webm', 2_000), { loop: false, inMs: 500, outMs: 1_200, timing: timing({ durationMs: 700 }) }),
  videoCue('v-deadline-next', videoRef('e2e-orange.webm', 2_000), { start: { trigger: 'after-previous' }, layer: 1, release: { on: 'none' } }),
]

function writeShow(): string {
  tmp = mkdtempSync(join(tmpdir(), 'cue-media-e2e-'))
  const show = {
    version: 1,
    id: 'media-e2e',
    name: 'Media e2e',
    videoOutputs: [{ id: 'out-a', name: 'Test output', displayId: null }],
    scenes: [{ id: 'scene-1', name: 'One', cues }],
  }
  const file = join(tmp, 'media.cueshow')
  writeFileSync(file, JSON.stringify(show, null, 2))
  return file
}

async function launch(env: Record<string, string> = { CUE_TEST_HOOKS: '1' }, chromiumArgs: string[] = []): Promise<{ control: Page }> {
  const show = writeShow()
  app = await electron.launch({
    // Own profile: the single-instance lock is per profile, so a Cue Control already running on
    // this machine (or another checkout's tests) cannot swallow this launch.
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${join(tmp as string, 'profile')}`, ...chromiumArgs, '--show', show],
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1', ...env },
  })
  // The control window by its page, not by which window opened first.
  const launched = app
  await expect.poll(() => launched.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = launched.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await control.waitForLoadState('domcontentloaded')
  return { control }
}

async function windowFor(kind: 'audio' | 'output'): Promise<Page> {
  const a = app as ElectronApplication
  await expect.poll(() => a.windows().filter((w) => !w.isClosed() && w.url().includes(`/renderer/${kind}/`)).length, { timeout: 15_000 }).toBeGreaterThan(0)
  const page = a.windows().filter((w) => !w.isClosed() && w.url().includes(`/renderer/${kind}/`)).at(-1) as Page
  await page.waitForFunction(() => document.readyState === 'complete')
  return page
}

// ---------------------------------------------------------------- engine helpers

const status = (control: Page): Promise<EngineStatus> => control.evaluate(() => window.cue.invoke('transport.status'))
const fire = (control: Page, cueId: string) => control.evaluate((id) => window.cue.invoke('transport.fire', { cueId: id }), cueId)

async function instanceOf(control: Page, cueId: string): Promise<string> {
  let id: string | undefined
  await expect.poll(async () => (id = (await status(control)).instances.find((i) => i.cueId === cueId)?.instanceId), { timeout: 5_000 }).toBeTruthy()
  return id as string
}

interface Layer {
  instanceId: string
  cueId: string
  presented: boolean
  frozen: boolean
  opacity: number | null
}
interface Voice {
  instanceId: string
  state: string
  mode: string | null
  receivedAt: number
  startedAt: number | null
  lateByMs: number
  position: number | null
  loops: number | null
  sinkId: string | null
  at: number
}
interface TraceSample {
  at: number
  rms: number | null
  now: number | null
}
type Hooks = {
  levels(): Record<string, number>
  events(): Array<{ kind: string; instanceId: string; at: number; durationMs?: number | null }>
  commands(): Array<{ kind: string; instanceId: string | null; at: number }>
  voices(): Voice[]
  contexts(): Array<{ key: string; state: string; sinkId: string | null }>
  devices(): Promise<Array<{ kind: string; deviceId: string; label: string }>>
  bufferedBytes(): number
  trace(instanceId: string, ms: number): Promise<TraceSample[]>
  layers(): Layer[]
  positions(): Record<string, number | null>
  videoSinks(): Record<string, string | null>
}
const hooks = <T>(page: Page, fn: (h: Hooks) => T | Promise<T>) =>
  page.evaluate<T>(`(${fn.toString()})(window.__cueTest)`)
/** In-page level trace of one audio instance (5 ms steps), so timing is the audio window's own. */
const trace = (audio: Page, instanceId: string, ms: number) =>
  audio.evaluate(([i, d]) => (window as unknown as { __cueTest: Hooks }).__cueTest.trace(i, d), [instanceId, ms] as const)
const outputEvents = async (output: Page, id: string) => (await hooks(output, (h) => h.events())).filter((e) => e.instanceId === id).map((e) => e.kind)
const layerOf = async (output: Page, id: string) => (await hooks(output, (h) => h.layers())).find((l) => l.instanceId === id)
/** Block main's event loop (and so the engine clock) for `ms`. */
const stallMain = (ms: number) =>
  (app as ElectronApplication).evaluate((_e, d) => {
    const end = Date.now() + d
    while (Date.now() < end) {
      // busy
    }
  }, ms)

/** Capture the output window as composited and return its mean colour (and the PNG). */
async function captureOutput(): Promise<{ r: number; g: number; b: number; luma: number; png: Buffer }> {
  const res = await (app as ElectronApplication).evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/renderer/output/'))
    if (!w) throw new Error('no output window')
    const img = await w.webContents.capturePage()
    const bmp = img.toBitmap() // BGRA
    let r = 0
    let g = 0
    let b = 0
    const n = bmp.length / 4
    for (let i = 0; i < bmp.length; i += 4) {
      b += bmp[i] as number
      g += bmp[i + 1] as number
      r += bmp[i + 2] as number
    }
    return { r: r / n, g: g / n, b: b / n, png: img.toPNG().toString('base64') }
  })
  return { ...res, luma: 0.299 * res.r + 0.587 * res.g + 0.114 * res.b, png: Buffer.from(res.png, 'base64') }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface FrameSample {
  /** Epoch ms on the output window's clock. */
  at: number
  /** The <video>'s currentTime (s) as the frame was presented. */
  position: number
}
interface LayerWatch {
  /** When the layer entered and left the output window (epoch ms on its clock). */
  addedAt: number
  removedAt: number | null
  frames: FrameSample[]
}
type FrameWatchWindow = Window & { __frameWatch?: Map<string, LayerWatch> }

/**
 * Record, inside the output window, the position of every frame a layer presents while it is
 * visible: from the moment the layer is marked presented (its first frame after the start seek;
 * the box is transparent before that) and then once per requestVideoFrameCallback, the same
 * per-frame clock the layer enforces its trim on. Call before firing; read with watched().
 */
const watchFrames = (output: Page) =>
  output.evaluate(() => {
    const w = window as FrameWatchWindow
    if (w.__frameWatch) return
    const records = new Map<string, LayerWatch>()
    w.__frameWatch = records
    const now = () => performance.timeOrigin + performance.now()
    const recordOf = (id: string) => {
      let record = records.get(id)
      if (!record) records.set(id, (record = { addedAt: now(), removedAt: null, frames: [] }))
      return record
    }
    const follow = (box: HTMLElement) => {
      const id = box.dataset['instanceId']
      const video = box.querySelector('video')
      if (id === undefined || video === null) return
      const record = recordOf(id)
      const onFrame = () => {
        if (!box.isConnected) return
        // Frames before the layer is presented (the file's first frame, ahead of the start seek) are never visible.
        if (box.dataset['presented'] === '1') record.frames.push({ at: now(), position: video.currentTime })
        video.requestVideoFrameCallback(onFrame)
      }
      video.requestVideoFrameCallback(onFrame)
    }
    const isLayer = (node: Node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains('layer')
    const stage = document.getElementById('stage') ?? document.body
    new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const node of m.addedNodes) if (isLayer(node)) follow(node)
          for (const node of m.removedNodes) {
            const record = isLayer(node) ? records.get(node.dataset['instanceId'] ?? '') : undefined
            if (record) record.removedAt = now()
          }
        } else if (isLayer(m.target) && m.target.dataset['presented'] === '1') {
          // The frame that made the layer visible, whichever frame callback ran first.
          const id = m.target.dataset['instanceId']
          const video = m.target.querySelector('video')
          if (id !== undefined && video !== null) recordOf(id).frames.push({ at: now(), position: video.currentTime })
        }
      }
    }).observe(stage, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-presented'] })
  })
const watched = (output: Page, instanceId: string) =>
  output.evaluate((id) => {
    const r = (window as FrameWatchWindow).__frameWatch?.get(id)
    return r ? { ...r, frames: r.frames.slice() } : null
  }, instanceId)

/**
 * In the output window: every <video> gets its file `ms` late (the assignment of `src` is held
 * back), so its metadata, its decoder and its first frame all come at least that long after
 * `play`. A slow disk, a cold decoder or a busy machine, made exact. 0 turns it off again.
 */
const delayVideoLoads = (output: Page, ms: number) =>
  output.evaluate((delay) => {
    const w = window as Window & { __videoLoadDelay?: number }
    const patched = w.__videoLoadDelay !== undefined
    w.__videoLoadDelay = delay
    if (patched) return
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
    if (!src?.set || !src.get) throw new Error('HTMLMediaElement.src is not patchable')
    const assign = (el: HTMLMediaElement, value: string) => src.set?.call(el, value)
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: true,
      enumerable: src.enumerable ?? true,
      get(this: HTMLMediaElement) {
        return src.get?.call(this) as string
      },
      set(this: HTMLMediaElement, value: string) {
        const wait = w.__videoLoadDelay ?? 0
        if (wait <= 0 || !(this instanceof HTMLVideoElement)) assign(this, value)
        else setTimeout(() => assign(this, value), wait)
      },
    })
  }, ms)

interface LateRun {
  instanceId: string
  events: string[]
  /** All relative to the fire, ms; null = never. */
  addedMs: number
  firstFrameMs: number | null
  removedMs: number | null
  /** How long the picture was up: first frame to the layer leaving. */
  visibleMs: number | null
  positions: number[]
  /** When the after-previous follower's layer entered the output window (its `play` arrived). */
  followerAddedMs: number | null
  report: string
}

/** Fire `cueId`, wait until its layer has left the output window, and say what was on screen and when. */
async function runLate(control: Page, output: Page, cueId: string, followerCueId: string, act?: (instanceId: string) => Promise<void>): Promise<LateRun> {
  const firedAt = Date.now()
  await fire(control, cueId)
  const instanceId = await instanceOf(control, cueId)
  await act?.(instanceId)
  await expect.poll(async () => (await watched(output, instanceId))?.removedAt ?? null, { timeout: FIRST_FRAME_TIMEOUT_MS + 6_000 }).not.toBeNull()
  // The follower's `play` is sent in the same engine step that ended the cue: give it a moment to land.
  await sleep(300)
  const watch = await watched(output, instanceId)
  if (!watch) throw new Error(`no layer was ever added for ${cueId}`)
  const follower = (await status(control)).instances.find((i) => i.cueId === followerCueId)?.instanceId
  const followerWatch = follower === undefined ? null : await watched(output, follower)
  const rel = (at: number | null | undefined) => (typeof at === 'number' ? Math.round(at - firedAt) : null)
  const firstFrameAt = watch.frames[0]?.at ?? null
  const run = {
    instanceId,
    events: await outputEvents(output, instanceId),
    addedMs: Math.round(watch.addedAt - firedAt),
    firstFrameMs: rel(firstFrameAt),
    removedMs: rel(watch.removedAt),
    visibleMs: firstFrameAt === null || watch.removedAt === null ? null : Math.round(watch.removedAt - firstFrameAt),
    positions: watch.frames.map((f) => f.position),
    followerAddedMs: rel(followerWatch?.addedAt),
  }
  const report =
    `${cueId}: ${run.events.join(', ') || 'no events'}; after fire: layer added ${run.addedMs} ms, first frame ${run.firstFrameMs ?? 'never'} ms, layer removed ${run.removedMs ?? 'never'} ms, ` +
    `visible ${run.visibleMs ?? 0} ms, ${run.positions.length} frames ${run.positions.length > 0 ? `${run.positions[0]?.toFixed(2)}..${run.positions.at(-1)?.toFixed(2)} s` : ''}; ` +
    `${followerCueId} layer added ${run.followerAddedMs ?? 'never'} ms; engine errors ${JSON.stringify((await status(control)).errors.map((e) => e.message))}`
  console.log(report)
  return { ...run, report }
}

function expectFollowerAtEnd(run: LateRun): void {
  if (run.followerAddedMs === null || run.removedMs === null) throw new Error(run.report)
  const delay = run.followerAddedMs - run.removedMs
  expect(delay, run.report).toBeGreaterThanOrEqual(-50)
  expect(delay, run.report).toBeLessThanOrEqual(250)
}

// ---------------------------------------------------------------- tests

test('operator: Queue changes Next without playing; manual Fade out ramps a zero-fade cue', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  const next = control.getByTestId('playhead')
  const current = control.getByTestId('now-running')
  const queue = (id: string) => control.locator(`[data-testid="cue-row"][data-cue-id="${id}"] [data-testid="set-standby"]`)
  await expect(current).toHaveText('Nothing playing')
  await expect(queue('a-short-tone')).toHaveText('Queue')
  await queue('a-short-tone').click()
  await expect(queue('a-short-tone')).toHaveText('NEXT')
  await expect(next).toContainText('a-short-tone')
  await expect(current).toHaveText('Nothing playing')
  await control.getByTestId('go').click()
  const id = await instanceOf(control, 'a-short-tone')
  await expect(current).toContainText('a-short-tone')
  await expect(next).toContainText('a-soundtrack')
  const playingRow = control.locator('[data-testid="cue-row"][data-cue-id="a-short-tone"]')
  await expect(playingRow).toHaveAttribute('data-playing', 'true')
  await expect(playingRow.getByTestId('cue-playing')).toHaveText('Playing')
  await expect(playingRow).toHaveCSS('background-color', 'rgb(73, 28, 41)')
  await expect(control.locator('[data-testid="cue-row"][data-cue-id="a-soundtrack"]')).toHaveAttribute('data-playing', 'false')
  await expect.poll(async () => (await hooks(audio, (h) => h.events())).some((e) => e.instanceId === id && e.kind === 'started')).toBe(true)
  const recording = trace(audio, id, 1_300)
  await sleep(240)
  const instance = control.locator(`[data-testid="instance"][data-instance-id="${id}"]`)
  await instance.getByTestId('instance-release').click()
  await expect(instance).toHaveAttribute('data-state', 'fading-out')
  const samples = (await recording).filter((x) => x.now !== null)
  const start = (await hooks(audio, (h) => h.commands())).find((x) => x.kind === 'fade-out' && x.instanceId === id)?.at
  expect(start).toBeDefined()
  const before = samples.filter((x) => x.at < (start as number) - 20).map((x) => x.now as number)
  const mid = samples.filter((x) => x.at > (start as number) + 300 && x.at < (start as number) + 530).map((x) => x.now as number)
  expect(before.length).toBeGreaterThan(0)
  expect(mid.length).toBeGreaterThan(0)
  expect(Math.max(...mid)).toBeGreaterThan(0)
  expect(Math.max(...mid)).toBeLessThan(Math.max(...before) * 0.8)
  await expect(instance).toHaveCount(0)
  await expect(current).toHaveText('Nothing playing')
  await expect(next).toContainText('a-soundtrack')
})

test('audio: the measured level follows the fade-in, holds, and reaches silence at the end of the fade-out', async () => {
  // FIXME(macOS): on GitHub's macOS runners the in-page trace below (a 5 ms setTimeout chain in the
  // hidden audio window) only gets a sample every ~25 ms (24-33 samples over the 600 ms fade-out,
  // where this test needs > 80), although the sampled levels follow the ramp within tolerance.
  // Timers in the never-shown audio window run coarse on macOS; App Nap off did not change it. The
  // fades themselves run on the audio thread, not on these timers. Needs a sampler that does not
  // depend on page timers (e.g. an AudioWorklet tap) before this can run on macOS.
  test.fixme(process.platform === 'darwin', 'in-page level trace samples every ~25 ms on macOS runners; see comment')
  const { control } = await launch()
  const audio = await windowFor('audio')
  expect(await audio.evaluate(() => typeof (window as unknown as { __cueTest?: unknown }).__cueTest)).toBe('object')

  await fire(control, 'a-tone')
  const id = await instanceOf(control, 'a-tone')
  // Measured inside the audio window, against its own clock: the level over the last 10 ms of
  // output (not the analyser's whole 43 ms window, which lags the envelope by ~21 ms), relative to
  // the moment the window started the instance (`started`) and received the fade-out.
  const traced = trace(audio, id, 2_600)
  await sleep(1_300)
  await control.evaluate((i) => window.cue.invoke('transport.release', { instanceId: i }), id)
  const samples = (await traced).filter((x) => x.now !== null) as Array<{ at: number; now: number }>
  const started = (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started') as { at: number; durationMs?: number | null }
  const fadeOutAt = (await hooks(audio, (h) => h.commands())).find((c) => c.kind === 'fade-out' && c.instanceId === id)?.at as number
  const lin = (x: number) => Math.min(1, Math.max(0, x / 600))
  const plateau = samples.filter((x) => x.at > started.at + 700 && x.at < fadeOutAt - 20).map((x) => x.now)
  const p = plateau.reduce((a, b) => a + b, 0) / plateau.length
  const r = (x: { now: number }) => x.now / p
  console.log(`fade-out ${samples.filter((x) => x.at >= fadeOutAt).map((x) => `${(x.at - fadeOutAt).toFixed(0)}:${r(x).toFixed(3)}`).join(' ')}`)
  // ffmpeg's sine source peaks at 1/8; x0.5 -> 0.0625 peak, 0.044 RMS, and a mono file panned centre
  // (equal-power law) is -3 dB per channel: ~0.031.
  expect(p).toBeGreaterThan(0.02)
  // Holds: flat within a few %.
  for (const v of plateau) expect(v / p).toBeGreaterThan(0.95)
  for (const v of plateau) expect(v / p).toBeLessThan(1.05)
  // Fade-in: follows the 600 ms ramp from `started` (allowing the 10 ms window and up to 30 ms of output pipeline).
  for (const x of samples.filter((s) => s.at >= started.at && s.at < started.at + 600)) {
    const e = x.at - started.at
    expect(r(x), `fade-in at ${e.toFixed(0)} ms`).toBeGreaterThanOrEqual(lin(e - 40) - 0.06)
    expect(r(x), `fade-in at ${e.toFixed(0)} ms`).toBeLessThanOrEqual(lin(e + 5) + 0.06)
  }
  // Fade-out: follows the 600 ms ramp down from the moment the window received it...
  const out = samples.filter((s) => s.at >= fadeOutAt)
  expect(out.length).toBeGreaterThan(80)
  for (const x of out) {
    const e = x.at - fadeOutAt
    expect(r(x), `fade-out at ${e.toFixed(0)} ms`).toBeLessThanOrEqual(1 - lin(e - 40) + 0.06)
    expect(r(x), `fade-out at ${e.toFixed(0)} ms`).toBeGreaterThanOrEqual(1 - lin(e + 5) - 0.06)
  }
  // ... reaches silence by its end, and the instance is released right after (on time, not late).
  for (const x of out.filter((s) => s.at - fadeOutAt >= 610)) expect(r(x)).toBeLessThan(0.02)
  const stopped = (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'stopped')
  expect((stopped?.at ?? 0) - fadeOutAt).toBeGreaterThanOrEqual(600)
  expect((stopped?.at ?? 0) - fadeOutAt).toBeLessThan(700)
  // ... and the instance reports started then stopped, exactly once each.
  expect((await hooks(audio, (h) => h.events())).filter((e) => e.instanceId === id).map((e) => e.kind)).toEqual(['started', 'stopped'])
  expect(started.durationMs).toBeGreaterThan(5_900)
  await expect.poll(async () => (await status(control)).instances.length).toBe(0)
  expect((await status(control)).errors).toEqual([])

  // The file fits the decoded buffer budget once we check its real length.
  await fire(control, 'a-soundtrack')
  const sid = await instanceOf(control, 'a-soundtrack')
  await expect.poll(async () => (await hooks(audio, (h) => h.voices())).find((v) => v.instanceId === sid)?.mode, { timeout: 5_000 }).toBe('buffer')
  await expect.poll(async () => (await hooks(audio, (h) => h.levels()))[sid] ?? 0, { timeout: 5_000 }).toBeGreaterThan(0.02)
  const sStarted = (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === sid && e.kind === 'started')
  expect(Math.abs((sStarted?.durationMs ?? 0) - 1_000)).toBeLessThan(100)
  // The engine adopted the reported length and ends the cue on its own (its stop or the file's end, whichever is first).
  await expect.poll(async () => (await hooks(audio, (h) => h.events())).filter((e) => e.instanceId === sid).length, { timeout: 5_000 }).toBe(2)
  expect((await hooks(audio, (h) => h.events())).filter((e) => e.instanceId === sid).map((e) => e.kind)).toEqual(['started', expect.stringMatching(/^(ended|stopped)$/)])
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)
  expect((await status(control)).errors).toEqual([])
})

test('audio: an unknown output device falls back to the default and the cue still plays; device ids match the control page', async () => {
  // Chromium's fake capture devices give both pages real (hashed) device ids and labels to compare;
  // this build host has no sound hardware, so it has no audio outputs to list.
  const { control } = await launch(undefined, ['--use-fake-device-for-media-stream'])
  const audio = await windowFor('audio')
  // Autoplay needs no user gesture: the default context is running before anything was clicked.
  await expect.poll(async () => (await hooks(audio, (h) => h.contexts())).find((c) => c.key === '')?.state, { timeout: 5_000 }).toBe('running')

  await fire(control, 'a-bad-device')
  const id = await instanceOf(control, 'a-bad-device')
  await expect.poll(async () => (await hooks(audio, (h) => h.levels()))[id] ?? 0, { timeout: 5_000 }).toBeGreaterThan(0.02)
  expect((await status(control)).errors).toEqual([])

  const fromControl = await control.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).map((d) => ({ kind: d.kind, id: d.deviceId, label: d.label })))
  const fromAudio = (await hooks(audio, (h) => h.devices())).map((d) => ({ kind: d.kind, id: d.deviceId, label: d.label }))
  console.log(`devices seen by the control page: ${JSON.stringify(fromControl)}`)
  // Same ids on both pages, so a device chosen in the control UI is the one the audio page opens.
  expect(fromAudio).toEqual(fromControl)
  const audioDevices = fromControl.filter((d) => d.kind.startsWith('audio'))
  expect(audioDevices.length).toBeGreaterThan(0)
  for (const d of audioDevices) {
    expect(d.id).not.toBe('')
    expect(d.label).not.toBe('') // exposed by the scoped `media` (audio) permission check
  }
  // Cameras stay hidden: only audio is granted.
  for (const d of fromControl.filter((x) => x.kind === 'videoinput')) expect(d.label).toBe('')

  // A cue routed to a specific output (an id taken from the control page) gets its own AudioContext on that sink.
  const target = fromControl.find((d) => d.kind === 'audiooutput' && d.id !== 'default')
  expect(target).toBeDefined()
  await control.evaluate(async (deviceId) => {
    const { show } = await window.cue.invoke('show.get')
    for (const sc of show.scenes) for (const c of sc.cues) if (c.id === 'a-tone' && c.type === 'audio') c.outputDeviceId = deviceId
    const res = await window.cue.invoke('show.replace', show)
    if (!res.ok) throw new Error(res.error)
    await window.cue.invoke('show.save') // the temp show file; keeps quitting free of the unsaved-changes dialog
  }, target?.id as string)
  await fire(control, 'a-tone')
  const routed = await instanceOf(control, 'a-tone')
  await expect.poll(async () => (await hooks(audio, (h) => h.voices())).find((v) => v.instanceId === routed)?.sinkId, { timeout: 5_000 }).toBe(target?.id)
  await expect.poll(async () => (await hooks(audio, (h) => h.contexts())).find((c) => c.key === target?.id)?.state, { timeout: 5_000 }).toBe('running')
  await expect.poll(async () => (await hooks(audio, (h) => h.levels()))[routed] ?? 0, { timeout: 5_000 }).toBeGreaterThan(0.02)
  expect((await status(control)).errors).toEqual([])
})

test('video: the output shows the clip while it plays and is black after it is released (and plays H.264)', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  const black = await captureOutput()
  expect(black.luma).toBeLessThan(3)

  await fire(control, 'v-gray')
  const id = await instanceOf(control, 'v-gray')
  await expect.poll(async () => (await hooks(output, (h) => h.layers())).find((l) => l.instanceId === id)?.opacity, { timeout: 5_000 }).toBe(1)
  const shown = await captureOutput()
  writeFileSync(join(artifacts, 'media-output-gray.png'), shown.png)
  // 0xC8 gray (VP8 reproduces it within a few levels); a 16:9 clip fills the 16:9 preview.
  expect(shown.luma).toBeGreaterThan(150)

  await control.evaluate((i) => window.cue.invoke('transport.stop', { instanceId: i }), id)
  await expect.poll(async () => (await hooks(output, (h) => h.layers())).length, { timeout: 5_000 }).toBe(0)
  await expect.poll(async () => (await captureOutput()).luma, { timeout: 3_000 }).toBeLessThan(3)
  writeFileSync(join(artifacts, 'media-output-released.png'), (await captureOutput()).png)

  // H.264/AAC in MP4 decodes too.
  await fire(control, 'v-blue')
  const blue = await instanceOf(control, 'v-blue')
  await expect.poll(async () => (await hooks(output, (h) => h.layers())).find((l) => l.instanceId === blue)?.opacity, { timeout: 5_000 }).toBe(1)
  const b = await captureOutput()
  writeFileSync(join(artifacts, 'media-output-h264.png'), b.png)
  expect(b.b).toBeGreaterThan(b.r + 60)
  expect((await status(control)).errors).toEqual([])
})

test('video: a layer-0 crossfade never dips, and the old layer leaves only after the new one is fully in', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  await fire(control, 'v-gray')
  const gray = await instanceOf(control, 'v-gray')
  await expect.poll(async () => (await hooks(output, (h) => h.layers())).find((l) => l.instanceId === gray)?.opacity, { timeout: 5_000 }).toBe(1)
  const grayLuma = (await captureOutput()).luma

  await fire(control, 'v-orange') // release: replaced -> handoff with replaces: [gray]
  const orange = await instanceOf(control, 'v-orange')
  const samples: Array<{ t: number; luma: number; layers: Layer[] }> = []
  const t0 = Date.now()
  let mid: Buffer | null = null
  while (Date.now() - t0 < 2_600) {
    const [cap, layers] = await Promise.all([captureOutput(), hooks(output, (h) => h.layers())])
    samples.push({ t: Date.now() - t0, luma: cap.luma, layers })
    const o = layers.find((l) => l.instanceId === orange)
    if (mid === null && o?.opacity !== null && o !== undefined && (o.opacity ?? 0) > 0.4 && (o.opacity ?? 0) < 0.6) mid = cap.png
    await sleep(Math.max(0, 50 - (Date.now() - t0 - (samples.at(-1)?.t ?? 0))))
  }
  if (mid) writeFileSync(join(artifacts, 'media-output-crossfade-mid.png'), mid)
  const end = await captureOutput()
  writeFileSync(join(artifacts, 'media-output-crossfade-end.png'), end.png)
  const orangeLuma = end.luma
  console.log(`crossfade: gray ${grayLuma.toFixed(1)} orange ${orangeLuma.toFixed(1)}; samples ${samples.map((s) => `${s.t}:${s.luma.toFixed(0)}/${s.layers.map((l) => `${l.cueId}@${l.opacity?.toFixed(2)}`).join(',')}`).join(' ')}`)
  expect(samples.length).toBeGreaterThan(15)

  // No dip: never darker than both sources.
  const floor = Math.min(grayLuma, orangeLuma) - 6
  for (const s of samples) expect(s.luma, `luma at ${s.t} ms`).toBeGreaterThanOrEqual(floor)
  // It really crossfaded (intermediate frames with both layers up).
  expect(samples.some((s) => s.layers.length === 2 && (s.layers.find((l) => l.instanceId === orange)?.opacity ?? 0) > 0.2 && (s.layers.find((l) => l.instanceId === orange)?.opacity ?? 1) < 0.8)).toBe(true)
  // While held, the old layer stays frozen underneath at full opacity.
  for (const s of samples) {
    const g = s.layers.find((l) => l.instanceId === gray)
    if (g && s.layers.some((l) => l.instanceId === orange)) {
      expect(g.frozen).toBe(true)
      expect(g.opacity).toBe(1)
    }
  }
  // The old layer is removed only after the new one is fully in and presented.
  const firstWithout = samples.findIndex((s) => !s.layers.some((l) => l.instanceId === gray))
  expect(firstWithout).toBeGreaterThan(0)
  const o = samples[firstWithout]?.layers.find((l) => l.instanceId === orange)
  expect(o?.presented).toBe(true)
  expect(o?.opacity).toBe(1)
  for (const s of samples.slice(0, firstWithout)) {
    const ol = s.layers.find((l) => l.instanceId === orange)
    if ((ol?.opacity ?? 0) >= 0.999) continue
    expect(s.layers.some((l) => l.instanceId === gray)).toBe(true)
  }
  // The player reported the handoff: gray stopped, orange live, no errors.
  const events = await hooks(output, (h) => h.events())
  expect(events.filter((e) => e.instanceId === gray).map((e) => e.kind)).toEqual(['started', 'stopped'])
  const st = await status(control)
  expect(st.instances.map((i) => i.cueId)).toEqual(['v-orange'])
  expect(st.errors).toEqual([])
})

test('a missing media file or output is an error in engine status, and the next cue still runs', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  const audio = await windowFor('audio')
  await fire(control, 'a-missing')
  await fire(control, 'v-missing')
  await fire(control, 'v-no-output')
  await expect.poll(async () => (await status(control)).errors.map((e) => e.cueId).sort(), { timeout: 15_000 }).toEqual(['a-missing', 'v-missing', 'v-no-output'])
  const errors = (await status(control)).errors
  expect(errors.find((e) => e.cueId === 'a-missing')?.message).toMatch(/not found/i)
  expect(errors.find((e) => e.cueId === 'v-missing')?.message).toMatch(/not found|not supported/i)
  expect(errors.find((e) => e.cueId === 'v-no-output')?.message).toMatch(/does not exist/)
  expect((await status(control)).instances).toEqual([])

  await fire(control, 'a-tone')
  const a = await instanceOf(control, 'a-tone')
  await expect.poll(async () => (await hooks(audio, (h) => h.levels()))[a] ?? 0, { timeout: 5_000 }).toBeGreaterThan(0.02)
  await fire(control, 'v-gray')
  const v = await instanceOf(control, 'v-gray')
  await expect.poll(async () => (await hooks(output, (h) => h.layers())).find((l) => l.instanceId === v)?.opacity, { timeout: 5_000 }).toBe(1)
})

test('closing an output window mid-cue reports the cue and the window comes back', async () => {
  const { control } = await launch()
  await windowFor('output')
  await fire(control, 'v-gray')
  const id = await instanceOf(control, 'v-gray')
  const first = await windowFor('output')
  await expect.poll(async () => (await hooks(first, (h) => h.layers())).find((l) => l.instanceId === id)?.opacity, { timeout: 5_000 }).toBe(1)

  await (app as ElectronApplication).evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().includes('/renderer/output/'))
      ?.close()
  })
  await expect.poll(async () => (await status(control)).errors.find((e) => e.cueId === 'v-gray')?.message, { timeout: 5_000 }).toMatch(/closed/)
  expect((await status(control)).instances).toEqual([])

  // A new output window opens, and the next cue plays on it.
  await expect.poll(() => (app as ElectronApplication).windows().filter((w) => !w.isClosed() && w.url().includes('/renderer/output/')).length, { timeout: 10_000 }).toBe(1)
  const second = await windowFor('output')
  expect(second).not.toBe(first)
  await fire(control, 'v-gray')
  await expect.poll(async () => (await status(control)).instances.find((i) => i.cueId === 'v-gray')?.instanceId, { timeout: 5_000 }).toBeTruthy()
  const again = (await status(control)).instances.find((i) => i.cueId === 'v-gray')?.instanceId as string
  await expect.poll(async () => (await hooks(second, (h) => h.layers())).find((l) => l.instanceId === again)?.opacity, { timeout: 8_000 }).toBe(1)
  const cap = await captureOutput()
  writeFileSync(join(artifacts, 'media-output-recovered.png'), cap.png)
  expect(cap.luma).toBeGreaterThan(150)
})

test('a failed Stop delivery closes the looping player and the next audio cue plays', async () => {
  const { control } = await launch()
  const first = await windowFor('audio')
  await fire(control, 'a-loop-stream')
  const id = await instanceOf(control, 'a-loop-stream')
  await expect.poll(async () => (await hooks(first, (h) => h.voices())).find((v) => v.instanceId === id)?.state).toBe('playing')

  await (app as ElectronApplication).evaluate(({ BrowserWindow }, instanceId) => {
    const player = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/audio/'))?.webContents
    if (!player) throw new Error('Audio player missing')
    const send = player.send.bind(player)
    player.send = (channel: string, ...args: unknown[]) => {
      const command = args[0] as { kind?: string; instanceId?: string } | undefined
      if (channel === 'media.command' && command?.kind === 'stop' && command.instanceId === instanceId) throw new Error('Stop IPC failed')
      send(channel, ...args)
    }
  }, id)
  await control.evaluate((instanceId) => window.cue.invoke('transport.stop', { instanceId }), id)
  await expect.poll(() => first.isClosed()).toBe(true)
  await expect.poll(() => pagesOf('audio').some((p) => p !== first), { timeout: 10_000 }).toBe(true)

  const replacement = await windowFor('audio')
  await fire(control, 'a-tone')
  const next = await instanceOf(control, 'a-tone')
  await expect.poll(async () => (await hooks(replacement, (h) => h.levels()))[next] ?? 0).toBeGreaterThan(0.02)
})

test('preloaded buffered and streamed audio start quickly after GO; the picker reads actual metadata', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  await expect.poll(async () => await audio.evaluate<number>(`window.__cueTest && window.__cueTest.voices ? 1 : 0`)).toBe(1)
  for (const [cueId, mode] of [['a-short-tone', 'buffer'], ['a-tone', 'stream']] as const) {
    await control.evaluate((id) => window.cue.invoke('transport.setPlayhead', { cueId: id }), cueId)
    await sleep(600) // let the standby preload finish
    const goAt = await control.evaluate(async () => {
      const at = performance.timeOrigin + performance.now()
      await window.cue.invoke('transport.go')
      return at
    })
    const id = await instanceOf(control, cueId)
    await expect.poll(async () => (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started')?.at ?? 0, { timeout: 3_000 }).toBeGreaterThan(0)
    const started = (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started')?.at as number
    const latency = started - goAt
    const voice = (await hooks(audio, (h) => h.voices())).find((v) => v.instanceId === id)
    console.log(`${mode} GO -> play received: ${((voice?.receivedAt ?? Number.NaN) - goAt).toFixed(1)} ms; -> started: ${latency.toFixed(1)} ms`)
    test.info().annotations.push({ type: `${mode}-go-to-started-ms`, description: latency.toFixed(1) })
    expect(voice?.mode).toBe(mode)
    expect(latency).toBeLessThan(50)
  }

  // media.pick: the native dialog is replaced in main for the test; the probe is the real one.
  const pick = async (file: string, kind: 'audio' | 'video' | 'image') => {
    await (app as ElectronApplication).evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, join(mediaDir, file))
    return control.evaluate((k) => window.cue.invoke('media.pick', { kind: k }), kind)
  }
  expect(await pick('e2e-gray.webm', 'video')).toMatchObject({ kind: 'video', durationMs: expect.any(Number), width: 160, height: 90 })
  const v = await pick('e2e-gray.webm', 'video')
  expect(Math.abs((v?.durationMs ?? 0) - 2_000)).toBeLessThan(100)
  const a = await pick('e2e-tone.ogg', 'audio')
  expect(a).toMatchObject({ kind: 'audio', width: null, height: null })
  expect(Math.abs((a?.durationMs ?? 0) - 6_000)).toBeLessThan(100)
  expect(await pick('logo.png', 'image')).toMatchObject({ kind: 'image', durationMs: null, width: expect.any(Number), height: expect.any(Number) })
  // A file that does not probe still returns a ref, with nulls.
  expect(await pick('e2e-missing.webm', 'video')).toMatchObject({ kind: 'video', durationMs: null, width: null, height: null })
})

test('test hooks are absent from a normal run', async () => {
  await launch({ CUE_TEST_HOOKS: '' })
  const audio = await windowFor('audio')
  const output = await windowFor('output')
  for (const p of [audio, output]) expect(await p.evaluate(() => typeof (window as unknown as { __cueTest?: unknown }).__cueTest)).toBe('undefined')
})

// ---------------------------------------------------------------- edge cases in a real browser

test('audio: a fade-out arriving mid fade-in falls from the level reached, never jumping up', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  await fire(control, 'a-fade-mid') // fade-in 2000 ms, fade-out 1000 ms
  const id = await instanceOf(control, 'a-fade-mid')
  const traced = trace(audio, id, 2_200)
  await sleep(700)
  await control.evaluate((i) => window.cue.invoke('transport.release', { instanceId: i }), id)
  const samples = (await traced).filter((x) => x.now !== null) as Array<{ at: number; now: number }>
  const fadeOutAt = (await hooks(audio, (h) => h.commands())).find((c) => c.kind === 'fade-out' && c.instanceId === id)?.at as number
  // The hidden audio window can sample about every 25 ms on macOS CI.
  const before = samples.filter((x) => x.at < fadeOutAt && x.at > fadeOutAt - 50).map((x) => x.now)
  expect(before.length, 'samples just before the fade-out').toBeGreaterThan(0)
  const reached = Math.max(...before)
  const after = samples.filter((x) => x.at >= fadeOutAt)
  console.log(`mid fade-in release: reached ${reached.toFixed(4)}; after ${after.slice(0, 40).map((x) => `${(x.at - fadeOutAt).toFixed(0)}:${x.now.toFixed(4)}`).join(' ')}`)
  expect(reached).toBeGreaterThan(0.004) // part-way in (~0.35 of full)
  expect(reached).toBeLessThan(0.025)
  // Never above the level reached (beyond the 10 ms window still rising for a moment), and falling.
  for (const x of after) expect(x.now, `${(x.at - fadeOutAt).toFixed(0)} ms after the fade-out`).toBeLessThanOrEqual(reached * 1.08)
  const half = after.filter((x) => x.at - fadeOutAt > 480 && x.at - fadeOutAt < 520).map((x) => x.now)
  for (const v of half) expect(v / reached).toBeLessThan(0.62)
  for (const v of half) expect(v / reached).toBeGreaterThan(0.38)
  await expect.poll(async () => (await hooks(audio, (h) => h.events())).filter((e) => e.instanceId === id).map((e) => e.kind), { timeout: 3_000 }).toEqual(['started', 'stopped'])
})

test('audio: a streamed loop from an in point (no out point) loops at least twice and never ends (item 2)', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  await fire(control, 'a-loop-stream') // 100 s file, loop from 98.5 s
  const id = await instanceOf(control, 'a-loop-stream')
  const positions: number[] = []
  const t0 = Date.now()
  while (Date.now() - t0 < 4_200) {
    const v = (await hooks(audio, (h) => h.voices())).find((x) => x.instanceId === id)
    // Only once it is playing: while starting, the element still sits at 0 before its seek.
    if (v?.state === 'playing' && v.position !== null && v.mode === 'stream') positions.push(v.position)
    await sleep(40)
  }
  let wraps = 0
  for (let k = 1; k < positions.length; k++) if ((positions[k] as number) < (positions[k - 1] as number) - 0.3) wraps++
  console.log(`streamed loop positions: ${positions.map((x) => x.toFixed(2)).join(' ')}`)
  expect(wraps).toBeGreaterThanOrEqual(2)
  for (const x of positions) expect(x).toBeGreaterThanOrEqual(98.45)
  const v = (await hooks(audio, (h) => h.voices())).find((x) => x.instanceId === id)
  expect(v?.loops).toBeGreaterThanOrEqual(2)
  expect((await hooks(audio, (h) => h.levels()))[id] ?? 0).toBeGreaterThan(0.01)
  expect((await hooks(audio, (h) => h.events())).filter((e) => e.instanceId === id).map((e) => e.kind)).toEqual(['started'])
  expect((await status(control)).instances.map((i) => i.cueId)).toEqual(['a-loop-stream'])
})

test('audio: a late start seeks forward by lateByMs', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  await sleep(500) // let the default output warm up
  await fire(control, 'a-late') // pre-wait 100 ms
  await stallMain(400) // the engine clock cannot run: the cue starts ~300 ms late
  const id = await instanceOf(control, 'a-late')
  await expect.poll(async () => (await hooks(audio, (h) => h.voices())).find((x) => x.instanceId === id)?.startedAt ?? null, { timeout: 5_000 }).not.toBeNull()
  const v = (await hooks(audio, (h) => h.voices())).find((x) => x.instanceId === id) as Voice
  console.log(`late start: lateByMs ${v.lateByMs}; position ${v.position?.toFixed(3)} s, ${(v.at - (v.startedAt as number)).toFixed(0)} ms after start`)
  expect(v.lateByMs).toBeGreaterThan(200)
  const expected = (v.lateByMs + v.at - v.receivedAt) / 1000
  expect(Math.abs((v.position as number) - expected)).toBeLessThan(0.06)
})

test('audio: a file whose stored length is stale is streamed when it would decode past the byte budget (item 6)', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  await fire(control, 'a-long-stale')
  const id = await instanceOf(control, 'a-long-stale')
  await expect.poll(async () => (await hooks(audio, (h) => h.voices())).find((x) => x.instanceId === id)?.mode, { timeout: 8_000 }).toBe('stream')
  await expect.poll(async () => (await hooks(audio, (h) => h.levels()))[id] ?? 0, { timeout: 5_000 }).toBeGreaterThan(0.01)
  const started = (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started')
  expect(started?.durationMs).toBeGreaterThan(99_000) // its real length
  expect(await hooks(audio, (h) => h.bufferedBytes())).toBeLessThan(32 * 1_048_576)
  expect((await status(control)).errors).toEqual([])
})

test('video: a non-looping clip ends on its own; holdLastFrame keeps its last frame up until released', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  await fire(control, 'v-once') // 2 s clip, stored length 10 s: the player's end comes first
  const once = await instanceOf(control, 'v-once')
  await expect.poll(async () => (await layerOf(output, once))?.opacity, { timeout: 5_000 }).toBe(1)
  await expect.poll(() => outputEvents(output, once), { timeout: 5_000 }).toEqual(['started', 'ended'])
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 3_000 }).toBe(0)
  await expect.poll(async () => (await captureOutput()).luma, { timeout: 3_000 }).toBeLessThan(3)

  await fire(control, 'v-hold')
  const hold = await instanceOf(control, 'v-hold')
  await expect.poll(async () => (await layerOf(output, hold))?.opacity, { timeout: 5_000 }).toBe(1)
  await sleep(3_000) // well past the clip's 2 s
  expect(await outputEvents(output, hold)).toEqual(['started'])
  expect((await layerOf(output, hold))?.opacity).toBe(1)
  const held = await captureOutput()
  writeFileSync(join(artifacts, 'media-output-hold-last-frame.png'), held.png)
  expect(held.luma).toBeGreaterThan(150)
  expect((await status(control)).instances.map((i) => i.cueId)).toEqual(['v-hold'])
  await control.evaluate((i) => window.cue.invoke('transport.release', { instanceId: i }), hold)
  await expect.poll(() => outputEvents(output, hold), { timeout: 3_000 }).toEqual(['started', 'stopped'])
  await expect.poll(async () => (await captureOutput()).luma, { timeout: 3_000 }).toBeLessThan(3)
  expect((await status(control)).errors).toEqual([])
})

test('video: a trimmed clip plays only its region, and a trimmed loop wraps inside it', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  // Every frame is recorded inside the output window (see watchFrames): a 700 ms cue cannot slip
  // between two polls from this process.
  await watchFrames(output)

  const trimFiredAt = Date.now()
  await fire(control, 'v-trim') // 500..1200 ms of a 2 s clip
  const trim = await instanceOf(control, 'v-trim')
  // Until it is over. Two things end it, about a frame apart: the layer reaching its out point
  // ("ended"), and the engine releasing it out - in = 700 ms after its first frame was reported
  // ("stopped"). That clock waits for the picture (DESIGN.md 4.3; the late-first-frame tests below).
  await expect.poll(async () => (await outputEvents(output, trim)).at(-1), { timeout: FIRST_FRAME_TIMEOUT_MS + 5_000 }).toMatch(/^(ended|stopped|error)$/)
  const trimEvents = await outputEvents(output, trim)
  const trimWatch = await watched(output, trim)
  const trimFrames = trimWatch?.frames ?? []
  const tp = trimFrames.map((f) => f.position)
  const ms = (a: number | null | undefined, b: number | null | undefined) => (typeof a === 'number' && typeof b === 'number' ? `${Math.round(a - b)} ms` : 'never')
  const trimReport =
    `v-trim: ${trimEvents.join(', ')}; after fire: layer added ${ms(trimWatch?.addedAt, trimFiredAt)}, first frame ${ms(trimFrames[0]?.at, trimFiredAt)}, layer removed ${ms(trimWatch?.removedAt, trimFiredAt)}; ` +
    `${tp.length} frames; engine errors ${JSON.stringify((await status(control)).errors)}`
  console.log(`trim positions: ${tp.map((x) => x.toFixed(2)).join(' ')}\n${trimReport}`)
  expect(trimEvents[0], trimReport).toBe('started')
  expect(trimEvents.at(-1), trimReport).not.toBe('error')
  expect(tp.length, trimReport).toBeGreaterThan(5)
  expect(tp[0]).toBeGreaterThanOrEqual(0.45)
  // The video skips time spent starting to stay on the show clock.
  const firstFrameDelay = Math.max(0, (trimFrames[0]?.at ?? trimFiredAt) - trimFiredAt) / 1000
  expect(tp[0], trimReport).toBeLessThan(0.75 + firstFrameDelay)
  for (const x of tp) expect(x).toBeLessThanOrEqual(1.25)
  for (const x of tp) expect(x).toBeGreaterThanOrEqual(0.45)
  // It played forward, and when the layer ended by itself the last frame shown is the one at its
  // out point (1200 ms, less a frame and the 20 ms margin). When the engine's clock ended it
  // first (a picture that stalled after its first frame), there is no position to hold it to.
  for (let k = 1; k < tp.length; k++) expect(tp[k]).toBeGreaterThanOrEqual(tp[k - 1] as number)
  if (trimEvents.at(-1) === 'ended') expect(tp.at(-1), trimReport).toBeGreaterThanOrEqual(1.1)
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 3_000 }).toBe(0)

  await fire(control, 'v-trim-loop') // loop 500..1000 ms
  const loop = await instanceOf(control, 'v-trim-loop')
  // The loop has no end of its own: wait for its first frame (bounded by the output window's own
  // first-frame timeout), then take 2 s of the picture on the output window's clock.
  await expect.poll(async () => ({ frames: ((await watched(output, loop))?.frames.length ?? 0) > 0, errors: (await status(control)).errors }), { timeout: FIRST_FRAME_TIMEOUT_MS + 5_000 }).toEqual({ frames: true, errors: [] })
  await sleep(2_200)
  const loopFrames = (await watched(output, loop))?.frames ?? []
  const lp = loopFrames.filter((f) => f.at - (loopFrames[0]?.at ?? 0) <= 2_000).map((f) => f.position)
  console.log(`trim loop positions: ${lp.map((x) => x.toFixed(2)).join(' ')}`)
  let wraps = 0
  for (let k = 1; k < lp.length; k++) if ((lp[k] as number) < (lp[k - 1] as number) - 0.2) wraps++
  expect(wraps).toBeGreaterThanOrEqual(2)
  for (const x of lp) expect(x).toBeLessThanOrEqual(1.06)
  for (const x of lp) expect(x).toBeGreaterThanOrEqual(0.45)
  expect(await outputEvents(output, loop)).toEqual(['started'])
  expect((await status(control)).errors).toEqual([])
})

test('video: a layer replaced before its first frame never shows, and leaves once the new one is in (item 1)', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  // Both in one go: the gray clip has no frame yet when orange (fade-in 1.5 s) replaces it.
  await control.evaluate(() => Promise.all([window.cue.invoke('transport.fire', { cueId: 'v-gray' }), window.cue.invoke('transport.fire', { cueId: 'v-orange' })]))
  const gray = await instanceOf(control, 'v-gray').catch(() => null)
  const orange = await instanceOf(control, 'v-orange')
  const samples: Array<{ t: number; b: number; gray?: Layer; orange?: Layer }> = []
  const t0 = Date.now()
  while (Date.now() - t0 < 2_300) {
    const [cap, layers] = await Promise.all([captureOutput(), hooks(output, (h) => h.layers())])
    samples.push({ t: Date.now() - t0, b: cap.b, gray: layers.find((l) => l.cueId === 'v-gray'), orange: layers.find((l) => l.instanceId === orange) })
    await sleep(30)
  }
  console.log(`replaced before first frame: ${samples.map((s) => `${s.t}:b${s.b.toFixed(0)}/g${s.gray?.opacity?.toFixed(2) ?? '-'}/o${s.orange?.opacity?.toFixed(2) ?? '-'}`).join(' ')}`)
  // Gray (0xC8C8C8: blue 200) never appears: orange's blue is 64 at most, over black.
  for (const s of samples) expect(s.b, `blue at ${s.t} ms`).toBeLessThan(80)
  for (const s of samples) if (s.gray) expect(s.gray.opacity, `gray opacity at ${s.t} ms`).toBe(0)
  expect(samples.some((s) => s.gray !== undefined)).toBe(true) // it was there, frozen underneath
  expect(samples.at(-1)?.gray).toBeUndefined() // ... and left once orange was in
  expect(samples.at(-1)?.orange?.opacity).toBe(1)
  if (gray) expect((await outputEvents(output, gray)).at(-1)).toBe('stopped')
  expect((await status(control)).errors).toEqual([])
})

test('video: a cancelled handoff keeps the old layer until its own fade; a frozen layer reaching its end holds its frame', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  // 1. Cancelled: B (orange) is cut before it is in; A (gray, fade-out 800 ms) stays, then fades by its own rule.
  await fire(control, 'v-gray-fade')
  const a = await instanceOf(control, 'v-gray-fade')
  await expect.poll(async () => (await layerOf(output, a))?.opacity, { timeout: 5_000 }).toBe(1)
  await fire(control, 'v-orange') // fade-in 1.5 s, fade-out 0
  const b = await instanceOf(control, 'v-orange')
  await expect.poll(async () => (await layerOf(output, b))?.opacity ?? 0, { timeout: 5_000 }).toBeGreaterThan(0.2)
  await control.evaluate((i) => window.cue.invoke('transport.release', { instanceId: i }), b) // B leaves (a cut) before full
  await expect.poll(() => outputEvents(output, b), { timeout: 3_000 }).toContain('stopped')
  const right = await layerOf(output, a)
  expect(right).toBeDefined() // not taken away by the cancelled handoff
  expect(right?.opacity ?? 0).toBeGreaterThan(0.5)
  const fadeSamples: number[] = []
  for (let k = 0; k < 12; k++) {
    const l = await layerOf(output, a)
    if (l?.opacity !== undefined && l.opacity !== null) fadeSamples.push(l.opacity)
    await sleep(50)
  }
  console.log(`cancelled handoff, A fading: ${fadeSamples.map((x) => x.toFixed(2)).join(' ')}`)
  expect(fadeSamples.some((x) => x > 0.05 && x < 0.95)).toBe(true) // a fade, not a cut
  for (let k = 1; k < fadeSamples.length; k++) expect(fadeSamples[k]).toBeLessThanOrEqual((fadeSamples[k - 1] as number) + 0.01)
  await expect.poll(() => outputEvents(output, a), { timeout: 3_000 }).toEqual(['started', 'stopped'])
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 3_000 }).toBe(0)

  // 2. Frozen until the end: A (a 2 s clip) is replaced at ~1.2 s by a 2 s fade-in; its media
  //    ends while it is frozen, and it holds its last frame until B is in. No dip, no `ended`.
  await fire(control, 'v-once')
  const once = await instanceOf(control, 'v-once')
  await expect.poll(async () => (await layerOf(output, once))?.opacity, { timeout: 5_000 }).toBe(1)
  const grayLuma = (await captureOutput()).luma
  await sleep(1_000)
  await fire(control, 'v-orange-slow')
  const slow = await instanceOf(control, 'v-orange-slow')
  const lumas: Array<{ t: number; luma: number; a: boolean }> = []
  const t0 = Date.now()
  while (Date.now() - t0 < 2_600) {
    const [cap, layers] = await Promise.all([captureOutput(), hooks(output, (h) => h.layers())])
    lumas.push({ t: Date.now() - t0, luma: cap.luma, a: layers.some((l) => l.instanceId === once) })
    await sleep(40)
  }
  const orangeLuma = (await captureOutput()).luma
  console.log(`frozen to the end: ${lumas.map((x) => `${x.t}:${x.luma.toFixed(0)}${x.a ? '' : '*'}`).join(' ')}`)
  for (const x of lumas) expect(x.luma, `luma at ${x.t} ms`).toBeGreaterThanOrEqual(Math.min(grayLuma, orangeLuma) - 6)
  expect(await outputEvents(output, once)).toEqual(['started', 'stopped'])
  expect((await layerOf(output, slow))?.opacity).toBe(1)
  expect((await status(control)).errors).toEqual([])
})

test('video: a B that never shows a frame fails within the first-frame timeout, and A fades by its own rule (item 3)', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  await fire(control, 'v-gray-fade') // A: fade-out 800 ms
  const a = await instanceOf(control, 'v-gray-fade')
  await expect.poll(async () => (await layerOf(output, a))?.opacity, { timeout: 5_000 }).toBe(1)
  const firedAt = Date.now()
  await fire(control, 'v-no-frame') // an audio-only file as a video: no frame will ever come
  const b = await instanceOf(control, 'v-no-frame')
  // Until B fails, A stays up, frozen at full (the engine's safety stop would only come at 0.5 + 5 s).
  await sleep(2_500)
  expect((await layerOf(output, a))?.opacity).toBe(1)
  expect((await captureOutput()).luma).toBeGreaterThan(150)
  await expect.poll(async () => (await status(control)).errors.find((e) => e.instanceId === b)?.message, { timeout: 3_000 }).toMatch(/did not show a frame within 3000 ms/)
  const failedAfter = Date.now() - firedAt
  console.log(`B failed after ~${failedAfter} ms`)
  expect(failedAfter).toBeLessThan(4_500)
  // A fades out by its own rule (800 ms), not cut.
  const seen: number[] = []
  for (let k = 0; k < 10; k++) {
    const l = await layerOf(output, a)
    if (l?.opacity !== null && l?.opacity !== undefined) seen.push(l.opacity)
    await sleep(60)
  }
  console.log(`A after B failed: ${seen.map((x) => x.toFixed(2)).join(' ')}`)
  expect(seen.some((x) => x > 0.05 && x < 0.95)).toBe(true)
  await expect.poll(() => outputEvents(output, a), { timeout: 3_000 }).toEqual(['started', 'stopped'])
})

test("video: soundtracks play on the show's audio output device and follow changes to it (item 4)", async () => {
  const { control } = await launch(undefined, ['--use-fake-device-for-media-stream'])
  const output = await windowFor('output')
  const outputs = await control.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput').map((d) => d.deviceId))
  const target = outputs.find((d) => d !== 'default') as string
  expect(target).toBeDefined()
  const setDevice = (deviceId: string | null) =>
    control.evaluate(async (d) => {
      const { show } = await window.cue.invoke('show.get')
      show.settings.audioOutputDeviceId = d
      const res = await window.cue.invoke('show.replace', show)
      if (!res.ok) throw new Error(res.error)
      await window.cue.invoke('show.save')
    }, deviceId)
  await setDevice(target)
  await fire(control, 'v-blue') // H.264 + AAC: has a soundtrack
  const first = await instanceOf(control, 'v-blue')
  await expect.poll(async () => (await hooks(output, (h) => h.videoSinks()))[first], { timeout: 5_000 }).toBe(target)
  expect((await hooks(output, (h) => h.contexts())).find((c) => c.key === target)?.state).toBe('running')
  await control.evaluate(() => window.cue.invoke('transport.stopAll'))
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)
  // Back to the system default, live: the next video uses it.
  await setDevice(null)
  await fire(control, 'v-blue')
  const second = await instanceOf(control, 'v-blue')
  await expect.poll(async () => (await hooks(output, (h) => h.videoSinks()))[second], { timeout: 5_000 }).toBe('')
  expect((await status(control)).errors).toEqual([])
})

// ---------------------------------------------------------------- media.pick / media.reprobe reliability

/** Width and height from a PNG's IHDR chunk. */
function pngSize(file: string): { width: number; height: number } {
  const b = readFileSync(file)
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

test('media.pick reads the right length of every test file, 20 times in a row: at launch, after the audio window is recreated, under CPU load', async () => {
  test.setTimeout(240_000)
  const logo = pngSize(join(mediaDir, 'logo.png'))
  // Ground truth from ffprobe (ms), with what the browser may round to.
  const files: Array<{ file: string; kind: 'audio' | 'video' | 'image'; ms: [number, number] | null; size: { width: number; height: number } | null }> = [
    { file: 'tone.ogg', kind: 'audio', ms: [3_000, 3_015], size: null },
    { file: 'e2e-tone.ogg', kind: 'audio', ms: [6_000, 6_015], size: null },
    { file: 'e2e-gray.webm', kind: 'video', ms: [1_990, 2_010], size: { width: 160, height: 90 } },
    { file: 'e2e-blue-h264.mp4', kind: 'video', ms: [990, 1_030], size: { width: 160, height: 90 } },
    // No length in the header: read from the end of the file (the seek technique).
    { file: 'e2e-no-length.webm', kind: 'video', ms: [2_400, 2_560], size: { width: 160, height: 90 } },
    { file: 'logo.png', kind: 'image', ms: null, size: logo },
  ]
  const { control } = await launch()
  const pick = async (file: string, kind: 'audio' | 'video' | 'image') => {
    await (app as ElectronApplication).evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, join(mediaDir, file))
    return control.evaluate((k) => window.cue.invoke('media.pick', { kind: k }), kind)
  }
  const failures: string[] = []
  const round = async (label: string) => {
    for (const f of files) {
      const t0 = Date.now()
      const ref = await pick(f.file, f.kind)
      const took = Date.now() - t0
      const okLen = f.ms === null ? ref?.durationMs === null : ref?.durationMs !== null && ref?.durationMs !== undefined && ref.durationMs >= f.ms[0] && ref.durationMs <= f.ms[1]
      const okSize = f.size === null ? ref?.width === null && ref?.height === null : ref?.width === f.size.width && ref?.height === f.size.height
      if (!okLen || !okSize || ref?.kind !== f.kind) failures.push(`${label} ${f.file}: ${JSON.stringify(ref)} after ${took} ms`)
    }
  }
  // 1. The first round starts the instant the control window can invoke (the audio window is not up yet).
  await round('at launch')
  for (let i = 2; i <= 10; i++) await round(`round ${i}`)
  // 2. The audio window is closed (recreated by main): the next round starts at once.
  await (app as ElectronApplication).evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().includes('/renderer/audio/'))
      ?.close()
  })
  await round('right after the audio window was recreated')
  // 3. Under artificial CPU load: a busy loop per core (each also bounded by its own timeout).
  const burners: ChildProcess[] = []
  for (let i = 0; i < cpus().length; i++) burners.push(spawn(process.execPath, ['-e', 'for(;;){}'], { stdio: 'ignore', timeout: 120_000 }))
  try {
    for (let i = 12; i <= 20; i++) await round(`round ${i} under load`)
  } finally {
    for (const b of burners) b.kill('SIGKILL')
  }
  expect(failures, failures.join('\n')).toEqual([])
})

test('media.reprobe reads a cue\'s length again from the loaded show', async () => {
  const { control } = await launch()
  const res = await control.evaluate(() => window.cue.invoke('media.reprobe', { cueId: 'v-no-length' }))
  expect(res.ok).toBe(true)
  if (!res.ok) return
  expect(res.ref.path).toBe(join(mediaDir, 'e2e-no-length.webm')) // the stored path, unchanged
  expect(res.ref.durationMs).toBeGreaterThanOrEqual(2_400)
  expect(res.ref.durationMs).toBeLessThanOrEqual(2_560)
  expect(res.ref).toMatchObject({ kind: 'video', width: 160, height: 90 })
  expect(res.error).toBeNull()
  // Only cues of the loaded show; never a path from the renderer.
  expect(await control.evaluate(() => window.cue.invoke('media.reprobe', { cueId: 'no-such-cue' }))).toMatchObject({ ok: false })
  await expect(control.evaluate(() => window.cue.invoke('media.reprobe', { path: '/etc/passwd' } as never))).rejects.toThrow(/Invalid payload/)
})

// ---------------------------------------------------------------- audit repairs

const pagesOf = (kind: 'audio' | 'output') => (app as ElectronApplication).windows().filter((w) => !w.isClosed() && w.url().includes(`/renderer/${kind}/`))
const closeWindowOf = (kind: 'audio' | 'output') =>
  (app as ElectronApplication).evaluate(({ BrowserWindow }, k) => {
    BrowserWindow.getAllWindows()
      .find((w) => !w.isDestroyed() && w.webContents.getURL().includes(`/renderer/${k}/`))
      ?.close()
  }, kind)

test('a cancelled Quit leaves the media windows recoverable: a closed output or audio window comes back and the next cue plays (audit finding 5)', async () => {
  const { control } = await launch()
  const a = app as ElectronApplication
  await windowFor('audio')
  const firstOutput = await windowFor('output')
  await fire(control, 'v-gray') // loops: the show is running
  const running = await instanceOf(control, 'v-gray')
  await expect.poll(async () => (await layerOf(firstOutput, running))?.opacity, { timeout: 5_000 }).toBe(1)

  const edited = await control.evaluate(async () => {
    const { show } = await window.cue.invoke('show.get')
    return window.cue.invoke('show.replace', { ...show, name: 'Unsaved media show' })
  })
  expect(edited.ok).toBe(true)

  // The operator cancels the combined running-show and unsaved-changes confirmation.
  await a.evaluate(({ app: electronApp, dialog }) => {
    const g = globalThis as { __quitAsked?: string[] }
    g.__quitAsked = []
    dialog.showMessageBox = ((...args: unknown[]) => {
      const opts = args.find((x): x is { message: string; cancelId: number } => typeof x === 'object' && x !== null && 'message' in x)
      g.__quitAsked?.push(opts?.message ?? '')
      return Promise.resolve({ response: opts?.cancelId ?? 0, checkboxChecked: false })
    })
    electronApp.quit()
  })
  await expect.poll(() => a.evaluate(() => (globalThis as { __quitAsked?: string[] }).__quitAsked ?? []), { timeout: 5_000 }).toEqual(['A show is running. Stop it and close Cue Control?'])
  expect(a.windows().some((w) => !w.isClosed() && w.url().includes('/renderer/control/'))).toBe(true)

  // The quit attempt asked every window to close before the answer: the players must still be
  // there, the same windows, with the cue still playing.
  await sleep(1_500)
  expect(pagesOf('output')).toEqual([firstOutput])
  expect(pagesOf('audio')).toHaveLength(1)
  expect((await layerOf(firstOutput, running))?.opacity).toBe(1)
  expect((await status(control)).instances.map((i) => i.instanceId)).toEqual([running])
  expect((await status(control)).errors).toEqual([])

  // Output window closed afterwards: it is recreated and plays.
  await control.evaluate(() => window.cue.invoke('transport.stopAll'))
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)
  const before = await windowFor('output')
  await closeWindowOf('output')
  await expect.poll(() => pagesOf('output').some((p) => p !== before), { timeout: 10_000 }).toBe(true)
  const output = await windowFor('output')
  await fire(control, 'v-gray')
  const v = await instanceOf(control, 'v-gray')
  await expect.poll(async () => (await layerOf(output, v))?.opacity, { timeout: 8_000 }).toBe(1)

  // The hidden audio window too.
  const audioBefore = await windowFor('audio')
  await closeWindowOf('audio')
  await expect.poll(() => pagesOf('audio').some((p) => p !== audioBefore), { timeout: 10_000 }).toBe(true)
  const audio = await windowFor('audio')
  await fire(control, 'a-tone')
  const tone = await instanceOf(control, 'a-tone')
  await expect.poll(async () => (await hooks(audio, (h) => h.events())).filter((e) => e.instanceId === tone).map((e) => e.kind), { timeout: 8_000 }).toContain('started')
  await expect.poll(async () => (await hooks(audio, (h) => h.levels()))[tone] ?? 0, { timeout: 5_000 }).toBeGreaterThan(0.02)
  expect((await control.evaluate(() => window.cue.invoke('show.save'))).ok).toBe(true)
})

/**
 * In the output window: make AudioContexts that `stuck` picks report `suspended` and never resume.
 * Their `resume()` settles without effect, or (`hangs`) never settles at all.
 */
const stickContexts = (output: Page, which: 'with-a-device' | 'all', resumes: 'settles' | 'hangs' = 'settles') =>
  output.evaluate(([w, r]) => {
    const real = Object.getOwnPropertyDescriptor(AudioContext.prototype, 'state') ?? Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'state')
    const stuck = (ctx: AudioContext) => w === 'all' || (ctx as AudioContext & { sinkId?: unknown }).sinkId !== ''
    Object.defineProperty(AudioContext.prototype, 'state', {
      configurable: true,
      get(this: AudioContext) {
        return stuck(this) ? 'suspended' : (real?.get?.call(this) as AudioContextState)
      },
    })
    const resume = Object.getOwnPropertyDescriptor(AudioContext.prototype, 'resume')?.value as (this: AudioContext) => Promise<void>
    AudioContext.prototype.resume = function (this: AudioContext) {
      if (!stuck(this)) return resume.call(this)
      return r === 'hangs' ? new Promise<void>(() => undefined) : Promise.resolve()
    }
  }, [which, resumes] as const)

test("video: when the show's audio device will not run, the soundtrack plays on the system default (audit finding 9)", async () => {
  const { control } = await launch(undefined, ['--use-fake-device-for-media-stream'])
  const output = await windowFor('output')
  const outputs = await control.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput').map((d) => d.deviceId))
  const target = outputs.find((d) => d !== 'default') as string
  expect(target).toBeDefined()
  await stickContexts(output, 'with-a-device')
  await control.evaluate(async (d) => {
    const { show } = await window.cue.invoke('show.get')
    show.settings.audioOutputDeviceId = d
    const res = await window.cue.invoke('show.replace', show)
    if (!res.ok) throw new Error(res.error)
  }, target)
  await fire(control, 'v-blue') // H.264 + AAC: has a soundtrack
  const id = await instanceOf(control, 'v-blue')
  // The device accepted the selection and never ran; the sound is on the default, which does.
  await expect.poll(async () => (await hooks(output, (h) => h.videoSinks()))[id], { timeout: 5_000 }).toBe('')
  const contexts = await hooks(output, (h) => h.contexts())
  expect(contexts.find((c) => c.key === target)).toMatchObject({ state: 'suspended', sinkId: target })
  expect(contexts.find((c) => c.key === '')?.state).toBe('running')
  await expect.poll(async () => (await layerOf(output, id))?.opacity, { timeout: 5_000 }).toBe(1)
  expect((await status(control)).errors).toEqual([])
})

test("video: the first video on a device whose resume never settles has its sound on the system default, not muted (audit finding 9)", async () => {
  const { control } = await launch(undefined, ['--use-fake-device-for-media-stream'])
  const output = await windowFor('output')
  const outputs = await control.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput').map((d) => d.deviceId))
  const target = outputs.find((d) => d !== 'default') as string
  expect(target).toBeDefined()
  // Opening the device waits for its first resume, which never comes: longer than the whole sound
  // route budget. The default is running all along.
  await stickContexts(output, 'with-a-device', 'hangs')
  await control.evaluate(async (d) => {
    const { show } = await window.cue.invoke('show.get')
    show.settings.audioOutputDeviceId = d
    const res = await window.cue.invoke('show.replace', show)
    if (!res.ok) throw new Error(res.error)
  }, target)
  await fire(control, 'v-blue') // the first video of this output window on that device
  const id = await instanceOf(control, 'v-blue')
  await expect.poll(async () => (await layerOf(output, id))?.opacity, { timeout: 5_000 }).toBe(1)
  expect((await hooks(output, (h) => h.videoSinks()))[id]).toBe('')
  expect(await output.evaluate((i) => document.querySelector<HTMLVideoElement>(`.layer[data-instance-id="${i}"] video`)?.muted, id)).toBe(false)
  expect((await hooks(output, (h) => h.contexts())).find((c) => c.key === '')?.state).toBe('running')
  expect((await status(control)).errors).toEqual([])
})

/**
 * In the output window, after its contexts are open: every AudioContext reports `suspended`, as
 * after an OS audio interruption. One on a chosen device never answers `resume()`. The system
 * default runs `defaultRunsAfterMs` after it is asked to resume (null: it never answers either).
 */
const suspendOpenContexts = (output: Page, defaultRunsAfterMs: number | null) =>
  output.evaluate((ms) => {
    const real = Object.getOwnPropertyDescriptor(AudioContext.prototype, 'state') ?? Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'state')
    const resumed = new WeakSet<AudioContext>()
    Object.defineProperty(AudioContext.prototype, 'state', {
      configurable: true,
      get(this: AudioContext) {
        return resumed.has(this) ? (real?.get?.call(this) as AudioContextState) : 'suspended'
      },
    })
    AudioContext.prototype.resume = function (this: AudioContext) {
      if (ms === null || (this as AudioContext & { sinkId?: unknown }).sinkId !== '') return new Promise<void>(() => undefined)
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          resumed.add(this)
          this.dispatchEvent(new Event('statechange'))
          resolve()
        }, ms)
      })
    }
  }, defaultRunsAfterMs)

/** A show on a chosen audio device whose output window has already played a video on it: both contexts are open. */
async function afterAVideoOnADevice(): Promise<{ control: Page; output: Page; target: string }> {
  const { control } = await launch(undefined, ['--use-fake-device-for-media-stream'])
  const output = await windowFor('output')
  const outputs = await control.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput').map((d) => d.deviceId))
  const target = outputs.find((d) => d !== 'default') as string
  expect(target).toBeDefined()
  await control.evaluate(async (d) => {
    const { show } = await window.cue.invoke('show.get')
    show.settings.audioOutputDeviceId = d
    const res = await window.cue.invoke('show.replace', show)
    if (!res.ok) throw new Error(res.error)
  }, target)
  await fire(control, 'v-blue')
  const first = await instanceOf(control, 'v-blue')
  await expect.poll(async () => (await hooks(output, (h) => h.videoSinks()))[first], { timeout: 5_000 }).toBe(target)
  await control.evaluate(() => window.cue.invoke('transport.stopAll'))
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)
  expect((await hooks(output, (h) => h.contexts())).map((c) => [c.key, c.state]).sort()).toEqual([['', 'running'], [target, 'running']].sort())
  return { control, output, target }
}

/** Fire v-blue and wait for its picture; how long the output window took from GO to `started`. */
async function fireAndTime(control: Page, output: Page): Promise<{ id: string; startedAfterMs: number }> {
  const before = await output.evaluate(() => performance.timeOrigin + performance.now())
  await fire(control, 'v-blue')
  const id = await instanceOf(control, 'v-blue')
  await expect.poll(async () => (await layerOf(output, id))?.opacity, { timeout: 8_000 }).toBe(1)
  const started = (await hooks(output, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started')
  expect(started).toBeDefined()
  return { id, startedAfterMs: Math.round((started?.at ?? 0) - before) }
}

test("video: a later video, with the show's device hung and the default slow to resume, has its sound on the default (audit finding 9)", async () => {
  const { control, output, target } = await afterAVideoOnADevice()
  // Longer than one resume step (500 ms), well inside the sound route budget (2 s).
  await suspendOpenContexts(output, 900)
  const { id, startedAfterMs } = await fireAndTime(control, output)
  console.log(`finding 9, later video, device hung, default runs 900 ms after resume: picture started ${startedAfterMs} ms after GO`)
  expect((await hooks(output, (h) => h.videoSinks()))[id]).toBe('')
  expect(await output.evaluate((i) => document.querySelector<HTMLVideoElement>(`.layer[data-instance-id="${i}"] video`)?.muted, id)).toBe(false)
  const contexts = await hooks(output, (h) => h.contexts())
  expect(contexts.find((c) => c.key === '')?.state).toBe('running')
  expect(contexts.find((c) => c.key === target)?.state).toBe('suspended')
  expect((await status(control)).errors).toEqual([])
  expect(startedAfterMs).toBeLessThan(2_000)
})

test('video: a later video with neither output resuming still shows its picture at the sound route budget, with one warning (audit finding 9)', async () => {
  const { control, output, target } = await afterAVideoOnADevice()
  await suspendOpenContexts(output, null)
  const { id, startedAfterMs } = await fireAndTime(control, output)
  console.log(`finding 9, later video, neither output resumes: picture started ${startedAfterMs} ms after GO`)
  // The whole budget (2 s) is spent waiting for the default, and no more: the picture is far from its first-frame timeout.
  expect(startedAfterMs).toBeGreaterThanOrEqual(1_900)
  expect(startedAfterMs).toBeLessThan(3_000)
  // Routed to the show's device all the same: the sound is back the moment that device runs.
  expect((await hooks(output, (h) => h.videoSinks()))[id]).toBe(target)
  await expect.poll(async () => (await status(control)).errors, { timeout: 5_000 }).toEqual([
    expect.objectContaining({ instanceId: id, cueId: 'v-blue', warning: true, message: 'No working audio output: the video is playing without sound' }),
  ])
  expect((await status(control)).instances.map((i) => i.instanceId)).toEqual([id])
})

test('video: with no audio output running at all, the picture plays and the operator is warned once (audit finding 9)', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  await stickContexts(output, 'all')
  await fire(control, 'v-blue')
  const id = await instanceOf(control, 'v-blue')
  await expect.poll(async () => (await layerOf(output, id))?.opacity, { timeout: 8_000 }).toBe(1)
  await expect.poll(async () => (await status(control)).errors, { timeout: 5_000 }).toEqual([
    expect.objectContaining({ instanceId: id, cueId: 'v-blue', warning: true, message: 'No working audio output: the video is playing without sound' }),
  ])
  // Still running: a warning does not stop the cue, and the control window says what is wrong.
  expect((await status(control)).instances.map((i) => i.instanceId)).toEqual([id])
  await expect(control.getByTestId('engine-error')).toHaveText(/v-blue: No working audio output: the video is playing without sound/)
  await control.screenshot({ path: join(artifacts, 'media-video-sound-warning.png') })
})

test('opening a saved copy of the show stands by on its first cue; Save As keeps standby where it is (audit finding 8)', async () => {
  const { control } = await launch()
  const a = app as ElectronApplication
  const first = cues[0]?.id as string
  const second = cues[1]?.id as string
  const playhead = async () => (await status(control)).playhead?.cueId
  expect(await playhead()).toBe(first)
  await control.evaluate(() => window.cue.invoke('transport.go'))
  await expect.poll(playhead, { timeout: 5_000 }).toBe(second)
  await control.evaluate(() => window.cue.invoke('transport.stopAll'))
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)

  // Save As: the same show under another name. Standby does not move.
  const copy = join(tmp as string, 'copy.cueshow')
  await a.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: path }))
    dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [path] }))
  }, copy)
  expect((await control.evaluate(() => window.cue.invoke('show.saveAs'))).ok).toBe(true)
  expect(await playhead()).toBe(second)
  // The copy carries the id of the show it was saved from (files saved by earlier versions do too).
  expect((JSON.parse(readFileSync(copy, 'utf8')) as { id: string }).id).toBe('media-e2e')

  // Open that copy: a document being opened starts at its first step, same id or not.
  const opened = await control.evaluate(() => window.cue.invoke('show.open'))
  expect(opened.ok).toBe(true)
  await expect.poll(playhead, { timeout: 5_000 }).toBe(first)
})

const LOAD_DELAY_MS = 1_500

test('video: a first frame that comes late does not eat a short clip: it plays its whole region, and its follower starts when it really ends', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  await watchFrames(output)
  await delayVideoLoads(output, LOAD_DELAY_MS)

  // 500..1200 ms of a 2 s clip (700 ms), whose file reaches the <video> 1.5 s after `play`.
  const late = await runLate(control, output, 'v-late', 'v-late-next')
  const { positions: tp, report } = late
  // The picture came up, after the injected delay, and nothing was reported as a problem.
  expect(late.events[0], report).toBe('started')
  expect(late.events.at(-1), report).toMatch(/^(ended|stopped)$/)
  expect(late.firstFrameMs, report).toBeGreaterThanOrEqual(LOAD_DELAY_MS)
  expect((await status(control)).errors).toEqual([])
  // Its region, and only its region, played forward: from the in point to the out point.
  expect(tp.length, report).toBeGreaterThan(5)
  expect(tp[0], report).toBeGreaterThanOrEqual(0.45)
  expect(tp[0], report).toBeLessThan(0.75)
  for (const x of tp) expect(x, report).toBeGreaterThanOrEqual(0.45)
  for (const x of tp) expect(x, report).toBeLessThanOrEqual(1.25)
  for (let k = 1; k < tp.length; k++) expect(tp[k], report).toBeGreaterThanOrEqual(tp[k - 1] as number)
  // The layer reaching its out point ends it; the engine's own end, 700 ms after the first frame
  // was reported, is a frame behind and only wins when the picture stalls.
  if (late.events.at(-1) === 'ended') expect(tp.at(-1), report).toBeGreaterThanOrEqual(1.1)
  // It was up for its 700 ms, counted from that first frame (not from the fire).
  expect(late.visibleMs, report).toBeGreaterThanOrEqual(550)
  expect(late.visibleMs, report).toBeLessThanOrEqual(1_000)
  // The follower started when the clip really ended: not 700 ms after the fire, and not long after the end.
  expectFollowerAtEnd(late)
  expect(late.followerAddedMs as number, report).toBeGreaterThanOrEqual(LOAD_DELAY_MS + 550)
  test.info().annotations.push({ type: 'late-first-frame', description: report })

  // Without a delay nothing changed: the same cue is up at once and lasts as long.
  await control.evaluate(() => window.cue.invoke('transport.stopAll'))
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)
  await delayVideoLoads(output, 0)
  const prompt = await runLate(control, output, 'v-late', 'v-late-next')
  expect(prompt.events[0], prompt.report).toBe('started')
  expect(prompt.firstFrameMs as number, prompt.report).toBeLessThan(LOAD_DELAY_MS)
  if (prompt.events.at(-1) === 'ended') expect(prompt.positions.at(-1), prompt.report).toBeGreaterThanOrEqual(1.1)
  expect(prompt.visibleMs, prompt.report).toBeGreaterThanOrEqual(550)
  expect(prompt.visibleMs, prompt.report).toBeLessThanOrEqual(1_000)
  expectFollowerAtEnd(prompt)
  expect((await status(control)).errors).toEqual([])
  await control.evaluate(() => window.cue.invoke('transport.panic')) // the looping follower: nothing left running at close
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)
})

test('video: with a late first frame, a cue duration is still a show-clock deadline, stop and Panic act at once, and a frame that never comes is an error', async () => {
  const { control } = await launch()
  const output = await windowFor('output')
  await watchFrames(output)
  await delayVideoLoads(output, LOAD_DELAY_MS)
  const clear = async () => {
    await control.evaluate(() => window.cue.invoke('transport.panic'))
    await expect.poll(async () => (await status(control)).instances.length, { timeout: 5_000 }).toBe(0)
    await expect.poll(() => hooks(output, (h) => h.layers().length), { timeout: 5_000 }).toBe(0)
  }

  // durationMs 700: the operator's deadline. It ends 700 ms after the fire, before its picture
  // could come, without an error, and its follower starts then.
  const deadline = await runLate(control, output, 'v-deadline', 'v-deadline-next')
  expect(deadline.events, deadline.report).toEqual(['stopped'])
  expect(deadline.positions, deadline.report).toEqual([])
  expect(deadline.removedMs as number, deadline.report).toBeGreaterThanOrEqual(600)
  expect(deadline.removedMs as number, deadline.report).toBeLessThan(LOAD_DELAY_MS)
  expect(deadline.followerAddedMs as number, deadline.report).toBeLessThan(LOAD_DELAY_MS)
  expectFollowerAtEnd(deadline)
  expect((await status(control)).errors).toEqual([])
  await clear()

  // Stop before the first frame: the layer leaves at once and never shows.
  const stopped = await runLate(control, output, 'v-late', 'v-late-next', async (id) => {
    await sleep(200)
    await control.evaluate((i) => window.cue.invoke('transport.stop', { instanceId: i }), id)
  })
  expect(stopped.events, stopped.report).toEqual(['stopped'])
  expect(stopped.positions, stopped.report).toEqual([])
  expect(stopped.removedMs as number, stopped.report).toBeLessThan(LOAD_DELAY_MS)
  expect((await status(control)).errors).toEqual([])
  await clear()

  // Release before the first frame: the same (there is nothing on screen to fade).
  const released = await runLate(control, output, 'v-late', 'v-late-next', async (id) => {
    await sleep(200)
    await control.evaluate((i) => window.cue.invoke('transport.release', { instanceId: i }), id)
  })
  expect(released.events, released.report).toEqual(['stopped'])
  expect(released.positions, released.report).toEqual([])
  expect(released.removedMs as number, released.report).toBeLessThan(LOAD_DELAY_MS)
  expect((await status(control)).errors).toEqual([])
  await clear()

  // Panic before the first frame: everything is gone, nothing follows, and nothing shows later.
  const panicked = await runLate(control, output, 'v-late', 'v-late-next', async () => {
    await sleep(200)
    await control.evaluate(() => window.cue.invoke('transport.panic'))
  })
  expect(panicked.positions, panicked.report).toEqual([])
  expect(panicked.removedMs as number, panicked.report).toBeLessThan(LOAD_DELAY_MS)
  expect(panicked.followerAddedMs, panicked.report).toBeNull()
  await sleep(LOAD_DELAY_MS + 500) // past the moment its picture would have come
  expect(await hooks(output, (h) => h.layers().length)).toBe(0)
  expect(((await watched(output, panicked.instanceId))?.frames ?? []).length).toBe(0)
  expect((await status(control)).instances).toEqual([])
  expect((await status(control)).errors).toEqual([])

  // A frame that never comes inside the output window's own timeout is still reported as an
  // error, at that timeout; the cue does not wait for ever, and its follower runs.
  await delayVideoLoads(output, FIRST_FRAME_TIMEOUT_MS + 1_500)
  const never = await runLate(control, output, 'v-late', 'v-late-next')
  expect(never.events, never.report).toEqual(['error'])
  expect(never.positions, never.report).toEqual([])
  expect(never.removedMs as number, never.report).toBeGreaterThanOrEqual(FIRST_FRAME_TIMEOUT_MS - 50)
  expect(never.removedMs as number, never.report).toBeLessThan(FIRST_FRAME_TIMEOUT_MS + 1_500)
  expect((await status(control)).errors.map((e) => e.message)).toEqual([expect.stringMatching(/did not show a frame within 3000 ms/)])
  expectFollowerAtEnd(never)
  await clear()
})

for (const { mode, cueId } of [
  { mode: 'buffer', cueId: 'a-short-tone' },
  { mode: 'stream', cueId: 'a-long-stale' },
]) {
  test(`audio: ${mode} playback seeks past time spent starting in the player`, async () => {
    const { control } = await launch()
    const audio = await windowFor('audio')
    await audio.evaluate((pause) => {
      if (pause === 'buffer') {
        const fetchFile = window.fetch.bind(window)
        window.fetch = async (...args: Parameters<typeof fetch>) => {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 250))
          return fetchFile(...args)
        }
      } else {
        const play = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'play')?.value as typeof HTMLMediaElement.prototype.play
        HTMLMediaElement.prototype.play = async function (this: HTMLMediaElement) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 250))
          await play.call(this)
        }
      }
    }, mode)
    await fire(control, cueId)
    const id = await instanceOf(control, cueId)
    const voice = async () => (await hooks(audio, (h) => h.voices())).find((v) => v.instanceId === id)
    await expect.poll(async () => (await voice())?.startedAt ?? null).not.toBeNull()
    const v = await voice()
    if (!v || v.startedAt === null || v.position === null) throw new Error('playing voice missing')
    expect(v.mode).toBe(mode)
    expect(v.startedAt - v.receivedAt).toBeGreaterThanOrEqual(220)
    const expected = (v.lateByMs + v.at - v.receivedAt) / 1000
    expect(Math.abs(v.position - expected)).toBeLessThan(0.1)
  })
}
