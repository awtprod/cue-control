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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { EngineStatus } from '../../src/shared/engine'
import type { CueApi } from '../../src/shared/ipc'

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
    const closed = app.close()
    // A native dialog (e.g. unsaved changes) must never hang the suite.
    const done = await Promise.race([closed.then(() => true), sleep(10_000).then(() => false)])
    if (!done && proc.exitCode === null) proc.kill('SIGKILL')
    if (!done) closed.catch(() => undefined)
  }
  app = undefined
  if (tmp) rmSync(tmp, { recursive: true, force: true })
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
  audioCue('a-tone', audioRef('e2e-tone.ogg', 6_000), { timing: timing({ fadeInMs: 600, fadeOutMs: 600 }) }),
  // Never probed -> streamed. A video container's soundtrack, which audio cues may also play.
  audioCue('a-stream', audioRef('e2e-blue-h264.mp4', null)),
  audioCue('a-bad-device', audioRef('e2e-tone.ogg', 6_000), { outputDeviceId: 'no-such-device-id' }),
  audioCue('a-missing', audioRef('e2e-missing.ogg', 1_000)),
  videoCue('v-gray', videoRef('e2e-gray.webm', 2_000)),
  videoCue('v-orange', videoRef('e2e-orange.webm', 2_000), { timing: timing({ fadeInMs: 1_500 }) }),
  videoCue('v-blue', videoRef('e2e-blue-h264.mp4', 1_000)),
  videoCue('v-missing', videoRef('e2e-missing.webm', 2_000)),
  videoCue('v-no-output', videoRef('e2e-gray.webm', 2_000), { outputId: 'out-nope' }),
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
  const control = await app.firstWindow()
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
type Hooks = {
  levels(): Record<string, number>
  events(): Array<{ kind: string; instanceId: string; at: number; durationMs?: number | null }>
  voices(): Array<{ instanceId: string; mode: string | null; receivedAt: number; startedAt: number | null; sinkId: string | null }>
  contexts(): Promise<Array<{ key: string; state: string; sinkId: string | null }>>
  devices(): Promise<Array<{ kind: string; deviceId: string; label: string }>>
  layers(): Layer[]
}
const hooks = <T>(page: Page, fn: (h: Hooks) => T | Promise<T>) =>
  page.evaluate<T>(`(${fn.toString()})(window.__cueTest)`)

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

// ---------------------------------------------------------------- tests

test('audio: the measured level follows the fade-in, holds, and reaches silence at the end of the fade-out', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  expect(await audio.evaluate(() => typeof (window as unknown as { __cueTest?: unknown }).__cueTest)).toBe('object')

  const t0 = Date.now()
  await fire(control, 'a-tone')
  const id = await instanceOf(control, 'a-tone')
  const samples: Array<{ t: number; rms: number | undefined }> = []
  let released = 0
  while (Date.now() - t0 < 2_600) {
    if (released === 0 && Date.now() - t0 >= 1_500) {
      await control.evaluate((i) => window.cue.invoke('transport.release', { instanceId: i }), id)
      released = Date.now() - t0
    }
    samples.push({ t: Date.now() - t0, rms: (await hooks(audio, (h) => h.levels()))[id] })
    await sleep(40)
  }
  const at = (from: number, to: number) => samples.filter((s) => s.t >= from && s.t < to && s.rms !== undefined).map((s) => s.rms as number)
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)
  const plateau = at(900, 1_450)
  const p = mean(plateau)
  console.log(`audio RMS samples: ${samples.map((s) => `${s.t}:${s.rms?.toFixed(3) ?? '-'}`).join(' ')}`)
  // ffmpeg's sine source peaks at 1/8; x0.5 -> 0.0625 peak, 0.044 RMS, and a mono file panned centre
  // (equal-power law) is -3 dB per channel: ~0.031.
  expect(p).toBeGreaterThan(0.02)
  // It holds: the plateau is flat.
  expect(Math.max(...plateau) - Math.min(...plateau)).toBeLessThan(p * 0.15)
  // It rises over the 600 ms fade-in (from near silence).
  const early = at(0, 200)
  const mid = at(250, 450)
  expect(early.length).toBeGreaterThan(0)
  expect(Math.min(...early)).toBeLessThan(p * 0.45)
  expect(mean(mid)).toBeGreaterThan(mean(early))
  expect(mean(mid)).toBeLessThan(p * 0.95)
  // It falls over the 600 ms fade-out and reaches silence at the end.
  const fall = at(released + 250, released + 400)
  expect(mean(fall)).toBeLessThan(p * 0.8)
  const tail = at(released + 560, released + 2_000)
  for (const v of tail) expect(v).toBeLessThan(p * 0.08)
  // ... and the instance reports started then stopped, exactly once each.
  await expect.poll(async () => (await hooks(audio, (h) => h.events())).filter((e) => e.instanceId === id).map((e) => e.kind), { timeout: 3_000 }).toEqual(['started', 'stopped'])
  const started = (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started')
  expect(started?.durationMs).toBeGreaterThan(5_900)
  await expect.poll(async () => (await status(control)).instances.length).toBe(0)
  expect((await status(control)).errors).toEqual([])

  // A file whose length was never probed is streamed, and still plays and reports its real length.
  await fire(control, 'a-stream')
  const sid = await instanceOf(control, 'a-stream')
  await expect.poll(async () => (await hooks(audio, (h) => h.voices())).find((v) => v.instanceId === sid)?.mode, { timeout: 5_000 }).toBe('stream')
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

test('a preloaded standby cue starts within a few milliseconds of GO; a file picked with media.pick is probed', async () => {
  const { control } = await launch()
  const audio = await windowFor('audio')
  await control.evaluate(() => window.cue.invoke('transport.setPlayhead', { cueId: 'a-tone' }))
  await expect.poll(async () => await audio.evaluate<number>(`window.__cueTest && window.__cueTest.voices ? 1 : 0`)).toBe(1)
  await sleep(600) // let the preload decode
  const goAt = await control.evaluate(async () => {
    const at = performance.timeOrigin + performance.now()
    await window.cue.invoke('transport.go')
    return at
  })
  const id = await instanceOf(control, 'a-tone')
  await expect.poll(async () => (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started')?.at ?? 0, { timeout: 3_000 }).toBeGreaterThan(0)
  const started = (await hooks(audio, (h) => h.events())).find((e) => e.instanceId === id && e.kind === 'started')?.at as number
  const latency = started - goAt
  const received = (await hooks(audio, (h) => h.voices())).find((v) => v.instanceId === id)?.receivedAt ?? Number.NaN
  console.log(`GO -> play received in the audio window: ${(received - goAt).toFixed(1)} ms; -> started: ${latency.toFixed(1)} ms`)
  test.info().annotations.push({ type: 'go-to-started-ms', description: latency.toFixed(1) })
  expect((await hooks(audio, (h) => h.voices())).find((v) => v.instanceId === id)?.mode).toBe('buffer')
  expect(latency).toBeLessThan(50)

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
