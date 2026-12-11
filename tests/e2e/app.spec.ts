// The whole product, live path: an operator builds a show from nothing in the real UI, runs it, and
// the sound, the picture and the light really happen. Measured at the outputs, not in the UI:
//   - sound: the audio window's own level meter (CUE_TEST_HOOKS) for the cue's voice
//   - picture: pixels captured from the output window
//   - light: Art-Net packets received on a loopback address unique to this run
// Then save, relaunch with --show, and run it again.
// Only the native open/save dialogs are replaced (in main); probing, playback and output are real.

import { spawnSync } from 'node:child_process'
import { createSocket, type Socket } from 'node:dgram'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { EngineStatus } from '../../src/shared/engine'
import type { CueApi, ShowState } from '../../src/shared/ipc'

type CueWindow = Window & { cue: CueApi }
interface AudioHooks {
  traceStart(ms: number): number
  traceResult(): Promise<Array<{ at: number; now: Record<string, number> }>>
  levels(windowSamples?: number): Record<string, number>
}

const root = join(__dirname, '../..')
const media = join(root, 'examples/media')
let app: ElectronApplication | undefined
let dir: string | undefined
let artnet: Socket | undefined

// A loopback address no other run uses, so this test hears only its own Art-Net. Linux and Windows
// route all of 127.0.0.0/8 to loopback; macOS has only 127.0.0.1 unless more are configured, so the
// listener falls back to that (the e2e tests run one at a time, so nothing else sends there).
let listenAddress = `127.${10 + Math.floor(Math.random() * 200)}.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`

/** The last two channels received, and every reading with its time. */
const dmx = { ch1: 0, ch2: 0, frames: 0, history: [] as Array<{ at: number; ch1: number; ch2: number }> }

function onArtNet(msg: Buffer): void {
  // ArtDmx: "Art-Net\0", OpCode 0x5000 (LE), ..., data from byte 18.
  if (msg.length < 20 || msg.toString('latin1', 0, 8) !== 'Art-Net\0' || msg.readUInt16LE(8) !== 0x5000) return
  dmx.ch1 = msg[18] as number
  dmx.ch2 = msg[19] as number
  dmx.frames++
  dmx.history.push({ at: Date.now(), ch1: dmx.ch1, ch2: dmx.ch2 })
  if (dmx.history.length > 2_000) dmx.history.splice(0, 1_000)
}

test.beforeAll(async () => {
  for (const address of [listenAddress, '127.0.0.1']) {
    const s = createSocket({ type: 'udp4', reuseAddr: true })
    const bound = await new Promise<boolean>((resolve) => {
      s.once('error', () => resolve(false))
      s.bind(6454, address, () => resolve(true))
    })
    if (bound) {
      s.on('message', onArtNet)
      artnet = s
      listenAddress = address
      return
    }
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  throw new Error('could not bind an Art-Net listener on loopback port 6454')
})

test.afterAll(async () => {
  await new Promise<void>((resolve) => (artnet ? artnet.close(() => resolve()) : resolve()))
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) // child processes may still be writing into the profile just after the kill
})

async function launch(showPath?: string): Promise<Page> {
  app = await electron.launch({
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${join(dir as string, 'profile')}`, ...(showPath ? ['--show', showPath] : [])],
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1', CUE_TEST_HOOKS: '1' },
  })
  const a = app
  await expect.poll(() => a.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = a.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await a.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().includes('/renderer/control/'))
      ?.setContentSize(1440, 900)
  })
  await expect(control.getByTestId('show-name')).toBeVisible()
  return control
}

async function kill(): Promise<void> {
  const a = app
  app = undefined
  if (!a) return
  let proc: ReturnType<ElectronApplication['process']>
  try {
    proc = a.process()
  } catch {
    return // the app already closed itself (Playwright has dropped its process)
  }
  // 'close' (not 'exit'): Playwright waits for the process's pipes to close, and on Windows the
  // renderer, GPU and utility processes keep them (and files in the profile) open after the main
  // process dies. Kill the whole tree there, as Playwright itself does.
  const closed = new Promise<void>((done) => proc.once('close', () => done()))
  if (proc.exitCode === null && proc.signalCode === null) {
    if (process.platform === 'win32' && proc.pid !== undefined) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
    else proc.kill('SIGKILL')
  }
  await Promise.race([closed, new Promise<void>((r) => setTimeout(r, 15_000))])
}

test.afterEach(kill)

const status = (control: Page): Promise<EngineStatus> => control.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.status'))
const showState = (control: Page): Promise<ShowState> => control.evaluate(() => (window as unknown as CueWindow).cue.invoke('show.get'))

async function instanceOf(control: Page, cueId: string): Promise<string> {
  let id: string | undefined
  await expect.poll(async () => (id = (await status(control)).instances.find((i) => i.cueId === cueId && i.state !== 'prewait')?.instanceId), { timeout: 5_000 }).toBeTruthy()
  return id as string
}

async function audioWindow(): Promise<Page> {
  const a = app as ElectronApplication
  await expect.poll(() => a.windows().some((w) => w.url().includes('/renderer/audio/')), { timeout: 15_000 }).toBe(true)
  const page = a.windows().find((w) => w.url().includes('/renderer/audio/')) as Page
  await page.waitForFunction(() => typeof (window as unknown as { __cueTest?: unknown }).__cueTest === 'object')
  return page
}

const audioLevel = (audio: Page, instanceId: string) =>
  audio.evaluate((id) => (window as unknown as { __cueTest: AudioHooks }).__cueTest.levels(480)[id] ?? 0, instanceId)

/** Mean brightness (0..255) of the output window showing this output. */
async function outputLuma(outputId: string): Promise<number> {
  return (app as ElectronApplication).evaluate(async ({ BrowserWindow }, id) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/renderer/output/') && x.webContents.getURL().includes(`outputId=${id}`))
    if (!w) return -1
    const bmp = (await w.webContents.capturePage()).toBitmap() // BGRA
    let sum = 0
    for (let i = 0; i < bmp.length; i += 4) sum += 0.114 * (bmp[i] as number) + 0.587 * (bmp[i + 1] as number) + 0.299 * (bmp[i + 2] as number)
    return sum / (bmp.length / 4)
  }, outputId)
}

const stubOpen = (file: string) =>
  (app as ElectronApplication).evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [path] }))
  }, file)

const stubSave = (file: string) =>
  (app as ElectronApplication).evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: path }))
  }, file)

const cueRow = (control: Page, name: string) => control.getByTestId('cue-row').filter({ has: control.getByTestId('cue-name').getByText(name, { exact: true }) })

async function typeInto(control: Page, testId: string, text: string) {
  const field = control.getByTestId(testId)
  await field.fill(text)
  await field.press('Enter')
}

/**
 * GO, then prove all three outputs at once: the audio voice's level rises over its fade-in, the
 * output window shows the picture, and the light's DMX channels rise over the fade. Then Esc
 * (fade all out) and prove silence, black and zero.
 */
async function goAndMeasure(control: Page, ids: { audio: string; video: string; light: string }, outputId: string) {
  const audio = await audioWindow()
  expect(await outputLuma(outputId)).toBeLessThan(10)
  dmx.history.length = 0
  expect(dmx.ch1).toBe(0)

  await control.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()) // nothing that keeps Space
  // Sound: sampled in the audio page from before GO, so the voice's first moments are measured from
  // when it became audible, not from whenever the status polls (which back off: 100, 250, 500 ms)
  // tell this test its instance id: on a cold runner that can be most of the way into the fade-in.
  // Returns once the first sample is taken: the sampling runs before GO.
  expect(await audio.evaluate((ms) => (window as unknown as { __cueTest: AudioHooks }).__cueTest.traceStart(ms), 3_000)).toBe(1)
  await control.keyboard.press('Space')
  const goAt = Date.now()

  // The level 'now' over the first moments is well below the level once the 1 s fade-in is done.
  const audioId = await instanceOf(control, ids.audio)
  const samples = await audio.evaluate(() => (window as unknown as { __cueTest: AudioHooks }).__cueTest.traceResult())
  const trace = samples.map((t) => ({ at: t.at, now: t.now[audioId] ?? 0 }))
  // By time, not by sample count: the page asks for a sample every 5 ms, but page timers in the
  // hidden audio window can run much coarser (every ~25 ms on macOS runners).
  const start = trace.find((t) => t.now > 0)?.at ?? Number.POSITIVE_INFINITY // first audible
  const early = Math.max(...trace.filter((t) => t.at >= start && t.at - start <= 100).map((t) => t.now)) // the first 100 ms
  const late = Math.max(...trace.filter((t) => t.at - start >= 1_200 && t.at - start <= 1_400).map((t) => t.now)) // the fade-in is done
  console.log(`audio level: early ${early.toFixed(3)}, after the fade-in ${late.toFixed(3)} (audible ${Math.round(start - goAt)} ms after GO)`)
  // e2e-tone.ogg peaks at 1/16 (ffmpeg sine x0.5), ~0.031 RMS per channel at full: see media.spec.
  expect(late).toBeGreaterThan(0.02)
  expect(early).toBeLessThan(late * 0.6)

  // Picture: the gray clip is on the output (and was not before GO).
  await expect.poll(() => outputLuma(outputId), { timeout: 5_000 }).toBeGreaterThan(100)

  // Light: both channels rise over the fade and reach full.
  await expect.poll(() => Math.min(dmx.ch1, dmx.ch2), { timeout: 6_000 }).toBe(255)
  const rising = dmx.history.filter((h) => h.at >= goAt)
  const firstLit = rising.find((h) => h.ch1 > 0)
  expect(firstLit, 'Art-Net rose above zero').toBeTruthy()
  const partial = rising.filter((h) => h.ch1 > 0 && h.ch1 < 255)
  console.log(`DMX rise: ${partial.length} frames between 0 and 255 (${partial.map((h) => h.ch1).join(' ').slice(0, 200)})`)
  expect(partial.length).toBeGreaterThan(10) // a fade, not a jump
  for (let i = 1; i < partial.length; i++) expect((partial[i] as { ch1: number }).ch1).toBeGreaterThanOrEqual((partial[i - 1] as { ch1: number }).ch1)
  expect((await status(control)).instances.map((i) => i.cueId).sort()).toEqual([ids.audio, ids.light, ids.video].sort())

  // Esc: fade all out. Silence, black, zero.
  await control.keyboard.press('Escape')
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 6_000 }).toBe(0)
  await expect.poll(() => audioLevel(audio, audioId), { timeout: 3_000 }).toBeLessThan(0.001)
  await expect.poll(() => outputLuma(outputId), { timeout: 3_000 }).toBeLessThan(10)
  await expect.poll(() => Math.max(dmx.ch1, dmx.ch2), { timeout: 3_000 }).toBe(0)
}

test('from a new show to sound, picture and light: build it in the UI, run it, save, relaunch, run it again', async () => {
  test.setTimeout(120_000)
  dir = mkdtempSync(join(tmpdir(), 'cue-app-e2e-'))
  let control = await launch()
  await expect(control.getByTestId('show-name')).toHaveText('Untitled show')

  // ---- Setup: an Art-Net output aimed at this run's loopback address, two fixtures, a windowed video output.
  await control.getByTestId('open-setup').click()
  await control.getByTestId('add-artnet').click()
  // A new output is switched off: nothing may reach the network until the operator turns it on.
  await expect(control.getByTestId('output-enabled')).not.toBeChecked()
  const sendTo = control.getByLabel('Send to (IP or broadcast)')
  await sendTo.fill(listenAddress)
  await sendTo.press('Enter')
  await expect(control.getByTestId('output-health')).toHaveText('Off: nothing is sent')
  await control.waitForTimeout(1_000)
  expect(dmx.frames, 'Art-Net packets before the output was switched on').toBe(0)
  await control.getByTestId('output-enabled').check()
  await expect(control.getByTestId('output-health')).toHaveText('Sending', { timeout: 10_000 })
  await expect.poll(() => dmx.frames, { timeout: 5_000 }).toBeGreaterThan(10)
  await control.getByTestId('setup-tab-fixtures').click()
  await control.getByTestId('add-dmx-fixture').click()
  await control.getByTestId('add-dmx-fixture').click()
  await expect(control.getByTestId('fixture')).toHaveCount(2)
  await expect(control.getByTestId('fixture-address').nth(1)).toHaveValue('2')
  await control.getByTestId('setup-tab-video').click()
  await control.getByRole('button', { name: '+ Video output' }).click()
  await expect(control.getByTestId('video-output-item')).toHaveCount(2)
  await expect(control.getByTestId('video-fullscreen').nth(1)).not.toBeChecked()
  await control.keyboard.press('Escape')
  const outputId = (await showState(control)).show.videoOutputs[1]?.id as string

  // ---- Cues: audio and video through the picker, a light cue with a look.
  await stubOpen(join(media, 'e2e-tone.ogg'))
  await control.getByTestId('add-audio').click()
  await expect(cueRow(control, 'e2e-tone')).toHaveCount(1)
  await expect(control.getByTestId('media-file')).toContainText(/Audio, 6(\.\d+)? s/)
  await typeInto(control, 'timing-fadein', '1')
  await typeInto(control, 'timing-fadeout', '1')
  await expect(control.getByTestId('env-handle-fadein')).toHaveAttribute('aria-valuenow', '1000')
  await expect(control.getByTestId('env-handle-fadeout')).toHaveAttribute('aria-valuenow', '1000')

  await stubOpen(join(media, 'e2e-gray.webm'))
  await control.getByTestId('add-video').click()
  await expect(cueRow(control, 'e2e-gray')).toHaveCount(1)
  await expect(control.getByTestId('media-file')).toContainText('160×90')
  await control.getByTestId('video-output').selectOption({ label: 'Output 2' })
  await control.getByTestId('video-section').getByText('Loop', { exact: true }).click()
  await control.getByTestId('start-trigger').selectOption('with-previous')

  await control.getByTestId('add-light').click()
  for (const row of await control.getByTestId('look-row').all()) await row.getByTestId('look-in').check()
  await control.getByTestId('start-trigger').selectOption('with-previous')
  // The light's fade, by dragging the envelope's fade-in corner to the right.
  const handle = control.getByTestId('env-handle-fadein')
  await control.getByTestId('envelope-editor').scrollIntoViewIfNeeded()
  const before = Number(await handle.getAttribute('aria-valuenow'))
  const box = (await handle.boundingBox()) as { x: number; y: number; width: number; height: number }
  await control.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await control.mouse.down()
  await control.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 8 })
  await control.mouse.up()
  const lightFade = Number(await handle.getAttribute('aria-valuenow'))
  expect(lightFade).toBeGreaterThan(before)

  const show = (await showState(control)).show
  const cues = show.scenes[0]?.cues ?? []
  expect(cues.map((c) => [c.type, c.start.trigger])).toEqual([
    ['audio', 'go'],
    ['video', 'with-previous'],
    ['light', 'with-previous'],
  ])
  const ids = { audio: cues[0]?.id as string, video: cues[1]?.id as string, light: cues[2]?.id as string }
  await control.getByTestId('set-standby').first().click()
  await expect(control.getByTestId('playhead')).toHaveText('1 e2e-tone')

  // ---- Run it: GO with the keyboard; sound, picture and light really happen; Esc ends them.
  await goAndMeasure(control, ids, outputId)

  // ---- Save (untitled: Save asks where), relaunch with --show, run it again.
  const saved = join(dir, 'app-e2e.cueshow')
  await stubSave(saved)
  await control.keyboard.press('ControlOrMeta+s')
  await expect(control.getByTestId('unsaved')).toHaveCount(0)
  expect(existsSync(saved)).toBe(true)
  await kill()

  control = await launch(saved)
  await expect(control.getByTestId('show-name')).toHaveText('Untitled show')
  await expect(cueRow(control, 'e2e-tone')).toHaveCount(1)
  await expect(control.getByTestId('playhead')).toHaveText('1 e2e-tone')
  await goAndMeasure(control, ids, outputId)
})
