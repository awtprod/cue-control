// Playlist cue end to end: a folder of generated tones played by the real audio window (Web Audio
// under xvfb), measured through the CUE_TEST_HOOKS probes (`playlists()` track gains, `levels()`,
// the audio window's own event log) and through the control window's active panel.
//
// The folder is written per test into a temp show folder: three 16-bit mono WAV sine tones, 4 s
// each, at different pitches, named so 'name' order plays them 01, 02, 03.

import { spawnSync } from 'node:child_process'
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
const artifacts = join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })

let app: ElectronApplication | undefined
let tmp: string | undefined

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test.afterEach(async () => {
  if (app) {
    const proc = app.process()
    const control = app.windows().find((w) => !w.isClosed() && w.url().includes('/renderer/control/'))
    await control?.evaluate(() => window.cue.invoke('transport.stopAll')).catch(() => undefined)
    const closed = app.close()
    const done = await Promise.race([closed.then(() => true), sleep(10_000).then(() => false)])
    if (!done && proc.exitCode === null) {
      if (process.platform === 'win32' && proc.pid !== undefined) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
      else proc.kill('SIGKILL')
    }
    if (!done) closed.catch(() => undefined)
  }
  app = undefined
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  tmp = undefined
})

// ---------------------------------------------------------------- fixture

const TRACK_MS = 4_000
const CROSSFADE_MS = 600
const TRACKS = [
  { name: '01 low.wav', hz: 330 },
  { name: '02 mid.wav', hz: 550 },
  { name: '03 high.wav', hz: 880 },
]

/** A 16-bit mono PCM WAV sine tone at half scale, with 10 ms ramps so the edges do not click. */
function wav(hz: number, ms: number, rate = 22_050): Buffer {
  const n = Math.round((rate * ms) / 1000)
  const ramp = Math.round(rate * 0.01)
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) {
    const edge = Math.min(1, i / ramp, (n - 1 - i) / ramp)
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 0.5 * edge * 32767), i * 2)
  }
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'ascii')
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVE', 8, 'ascii')
  head.write('fmt ', 12, 'ascii')
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20) // PCM
  head.writeUInt16LE(1, 22) // mono
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36, 'ascii')
  head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

const timing = (t: Partial<Record<string, unknown>> = {}) => ({ preWaitMs: 0, fadeInMs: 0, fadeInCurve: 'linear', fadeOutMs: 0, fadeOutCurve: 'linear', durationMs: null, ...t })

function playlistCue(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    type: 'playlist',
    start: { trigger: 'go' },
    timing: timing({ fadeOutMs: 800 }),
    release: { on: 'next-go' },
    // Relative to the show file, as a folder inside the show's folder is saved.
    folder: 'walk-in',
    order: 'name',
    loop: true,
    crossfadeMs: CROSSFADE_MS,
    ...extra,
  }
}

function writeShow(cues: unknown[]): { show: string; folder: string } {
  tmp = mkdtempSync(join(tmpdir(), 'cue-playlist-e2e-'))
  const folder = join(tmp, 'walk-in')
  mkdirSync(folder)
  for (const t of TRACKS) writeFileSync(join(folder, t.name), wav(t.hz, TRACK_MS))
  writeFileSync(join(folder, 'notes.txt'), 'not audio') // never listed
  writeFileSync(join(folder, '.hidden.wav'), wav(220, 500)) // hidden: never listed
  const show = join(tmp, 'playlist.cueshow')
  writeFileSync(show, JSON.stringify({ version: 1, id: 'playlist-e2e', name: 'Playlist e2e', scenes: [{ id: 'scene-1', name: 'One', cues }] }, null, 2))
  return { show, folder }
}

async function launch(cues: unknown[] = [playlistCue('walk-in-music')]): Promise<{ control: Page; folder: string }> {
  const { show, folder } = writeShow(cues)
  app = await electron.launch({
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${join(tmp as string, 'profile')}`, '--show', show],
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1', CUE_TEST_HOOKS: '1' },
  })
  const launched = app
  await expect.poll(() => launched.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = launched.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await control.waitForLoadState('domcontentloaded')
  return { control, folder }
}

async function audioWindow(): Promise<Page> {
  const a = app as ElectronApplication
  await expect.poll(() => a.windows().filter((w) => !w.isClosed() && w.url().includes('/renderer/audio/')).length, { timeout: 15_000 }).toBeGreaterThan(0)
  const page = a.windows().filter((w) => !w.isClosed() && w.url().includes('/renderer/audio/')).at(-1) as Page
  await page.waitForFunction(() => document.readyState === 'complete')
  await expect.poll(() => page.evaluate(() => typeof (window as unknown as { __cueTest?: unknown }).__cueTest)).toBe('object')
  return page
}

// ---------------------------------------------------------------- probes

const status = (control: Page): Promise<EngineStatus> => control.evaluate(() => window.cue.invoke('transport.status'))
const go = (control: Page) => control.evaluate(() => window.cue.invoke('transport.go'))

async function instanceOf(control: Page, cueId: string): Promise<string> {
  let id: string | undefined
  await expect.poll(async () => (id = (await status(control)).instances.find((i) => i.cueId === cueId)?.instanceId), { timeout: 5_000 }).toBeTruthy()
  return id as string
}

interface PlaylistTrackInfo {
  name: string
  gain: number
  positionMs: number
  current: boolean
}
interface PlaylistInfo {
  instanceId: string
  envelope: number
  current: string | null
  number: number
  tracks: PlaylistTrackInfo[]
}
interface Sample {
  at: number
  playlist: PlaylistInfo | null
  level: number | null
}
type Hooks = {
  playlists(): PlaylistInfo[]
  levels(windowSamples?: number): Record<string, number>
  events(): Array<{ kind: string; instanceId: string; at: number; index?: number; count?: number; name?: string; message?: string }>
}

/** Sample one playlist instance every 10 ms inside the audio window for `ms` (no IPC jitter). */
const sample = (audio: Page, instanceId: string, ms: number): Promise<Sample[]> =>
  audio.evaluate(
    ([id, d]) =>
      new Promise<Sample[]>((resolve) => {
        const h = (window as unknown as { __cueTest: Hooks }).__cueTest
        const out: Sample[] = []
        const start = performance.now()
        const tick = () => {
          out.push({ at: performance.now() - start, playlist: h.playlists().find((p) => p.instanceId === id) ?? null, level: h.levels(480)[id] ?? null })
          if (performance.now() - start < d) window.setTimeout(tick, 10)
          else resolve(out)
        }
        tick()
      }),
    [instanceId, ms] as const,
  )

const events = (audio: Page, instanceId: string) => audio.evaluate((id) => (window as unknown as { __cueTest: Hooks }).__cueTest.events().filter((e) => e.instanceId === id), instanceId)
const trackEvents = async (audio: Page, instanceId: string) => (await events(audio, instanceId)).filter((e) => e.kind === 'track')
const current = async (audio: Page, instanceId: string) =>
  (await audio.evaluate(() => (window as unknown as { __cueTest: Hooks }).__cueTest.playlists())).find((p) => p.instanceId === instanceId)?.current ?? null

const instanceRow = (control: Page, cueId: string) => control.locator(`[data-testid="instance"][data-cue-id="${cueId}"]`)

// ---------------------------------------------------------------- tests

test('GO plays the first track, then crossfades into the second', async () => {
  const { control } = await launch()
  const audio = await audioWindow()
  await go(control)
  const id = await instanceOf(control, 'walk-in-music')
  await expect.poll(() => current(audio, id), { timeout: 5_000 }).toBe('01 low.wav')

  // Through the first track and the crossfade into the second (starts ~3.4 s in, lasts 0.6 s).
  const samples = await sample(audio, id, TRACK_MS + 600)
  const withPlaylist = samples.filter((s) => s.playlist !== null)
  expect(withPlaylist.length).toBeGreaterThan(100)
  // Sound all the way through: no gap at the change (10 ms windows, a -30 dB floor).
  const quiet = withPlaylist.filter((s) => (s.level ?? 0) < 0.03)
  expect(quiet.length, `quiet samples at ${quiet.map((s) => Math.round(s.at)).join(', ')}`).toBeLessThanOrEqual(2)

  // Mid-crossfade: the first track on its way down, the second on its way up, both audible.
  const mid = withPlaylist.filter((s) => {
    const p = s.playlist as PlaylistInfo
    const a = p.tracks.find((t) => t.name === '01 low.wav')
    const b = p.tracks.find((t) => t.name === '02 mid.wav')
    return a && b && !a.current && b.current && a.gain > 0.1 && a.gain < 0.9 && b.gain > 0.1 && b.gain < 0.9
  })
  expect(mid.length, 'samples with both tracks partly up').toBeGreaterThan(5)

  // Then the second alone, at full gain, and the first released.
  const last = withPlaylist.at(-1)?.playlist as PlaylistInfo
  expect(last.current).toBe('02 mid.wav')
  expect(last.number).toBe(2)
  expect(last.tracks.map((t) => t.name)).toEqual(['02 mid.wav'])
  expect(last.tracks[0]?.gain).toBeGreaterThan(0.95)

  // The track changes the engine heard, and what the operator sees.
  expect((await trackEvents(audio, id)).map((e) => [e.index, e.count, e.name])).toEqual([
    [0, 3, '01 low.wav'],
    [1, 3, '02 mid.wav'],
  ])
  await expect.poll(async () => (await status(control)).instances.find((i) => i.instanceId === id)?.track).toEqual({ name: '02 mid.wav', number: 2, count: 3 })
  await expect(instanceRow(control, 'walk-in-music').getByTestId('instance-track-name')).toHaveText('02 mid.wav')
  await expect(instanceRow(control, 'walk-in-music').getByTestId('instance-track')).toContainText('2 of 3')
})

test('Skip crossfades to the next track at once', async () => {
  const { control } = await launch()
  const audio = await audioWindow()
  await go(control)
  const id = await instanceOf(control, 'walk-in-music')
  const row = instanceRow(control, 'walk-in-music')
  await expect(row.getByTestId('instance-track-name')).toHaveText('01 low.wav')
  await sleep(400)

  const skip = row.getByTestId('instance-skip')
  await expect(skip).toBeEnabled()
  const clicked = Date.now()
  await skip.click()
  await expect.poll(() => current(audio, id), { timeout: 2_000 }).toBe('02 mid.wav')
  // Well before the natural change (~3.4 s in), and from the top of the second track.
  expect(Date.now() - clicked).toBeLessThan(1_500)
  const info = (await audio.evaluate(() => (window as unknown as { __cueTest: Hooks }).__cueTest.playlists()))[0] as PlaylistInfo
  expect(info.tracks.find((t) => t.current)?.positionMs ?? Infinity).toBeLessThan(1_500)
  await expect(row.getByTestId('instance-track-name')).toHaveText('02 mid.wav')

  // A crossfade, not a cut: sound throughout the change.
  const samples = await sample(audio, id, CROSSFADE_MS + 200)
  expect(samples.filter((s) => (s.level ?? 0) < 0.03).length).toBeLessThanOrEqual(2)
  await expect.poll(async () => (await audio.evaluate(() => (window as unknown as { __cueTest: Hooks }).__cueTest.playlists()))[0]?.tracks.length).toBe(1)

  // Skip again: on to the third.
  await skip.click()
  await expect.poll(() => current(audio, id), { timeout: 2_000 }).toBe('03 high.wav')
  await expect(row.getByTestId('instance-track')).toContainText('3 of 3')
  expect((await trackEvents(audio, id)).map((e) => e.name)).toEqual(['01 low.wav', '02 mid.wav', '03 high.wav'])
})

test('a release GO fades the playlist out to silence over its fade-out time', async () => {
  const { control } = await launch()
  const audio = await audioWindow()
  await go(control)
  const id = await instanceOf(control, 'walk-in-music')
  await expect.poll(() => current(audio, id), { timeout: 5_000 }).toBe('01 low.wav')
  await expect.poll(async () => (await audio.evaluate((i) => (window as unknown as { __cueTest: Hooks }).__cueTest.levels(480)[i] ?? 0, id)) > 0.1).toBe(true)
  await sleep(400) // past the GO debounce

  // The next GO releases it (release: next-go), fading over the cue's 800 ms.
  const released = Date.now()
  await go(control)
  const samples = await sample(audio, id, 1_400)
  const levelAt = (ms: number) => samples.filter((s) => s.at >= ms - 30 && s.at <= ms + 30 && s.level !== null).map((s) => s.level as number)
  const early = Math.max(...levelAt(100))
  const middle = Math.max(...levelAt(450))
  expect(early).toBeGreaterThan(0.05)
  expect(middle).toBeLessThan(early)
  expect(middle).toBeGreaterThan(0.005) // a fade, not a cut
  // By the end of the fade, silence; then the voice is gone.
  const tail = samples.filter((s) => s.at > 950)
  expect(tail.every((s) => s.level === null || s.level < 0.005), `tail levels ${tail.map((s) => s.level?.toFixed(3)).join(' ')}`).toBe(true)

  await expect.poll(async () => (await status(control)).instances.some((i) => i.instanceId === id), { timeout: 3_000 }).toBe(false)
  const kinds = (await events(audio, id)).map((e) => e.kind)
  expect(kinds).toContain('stopped')
  expect(kinds).not.toContain('error')
  expect(Date.now() - released).toBeLessThan(4_000)
})

test('Add a playlist: pick a folder, and the inspector lists its audio files', async () => {
  const { control, folder } = await launch([])
  await control.setViewportSize({ width: 1400, height: 900 }).catch(() => undefined)
  await (app as ElectronApplication).evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [f] }))
  }, folder)
  await control.getByTestId('add-playlist').click()
  const inspector = control.getByTestId('inspector')
  await expect(inspector.getByTestId('playlist-section')).toBeVisible()
  // Saved relative to the show file, so only the folder's own name shows.
  await expect(inspector.getByTestId('playlist-folder-path')).toHaveText('walk-in')
  await expect(inspector.getByTestId('playlist-track-count')).toContainText('3')
  await expect(inspector.getByTestId('playlist-tracks').locator('li')).toHaveText(['01 low.wav', '02 mid.wav', '03 high.wav'])
  await expect(control.locator('[data-testid="cue-row"].t-playlist')).toContainText('walk-in (3 tracks)')
  const section = inspector.getByTestId('playlist-section')
  await section.scrollIntoViewIfNeeded()
  await section.screenshot({ path: join(artifacts, 'playlist-inspector.png') })

  // Fire it from the inspector: the active panel shows the track and a Skip button.
  await control.getByTestId('inspector-fire').click()
  const row = control.getByTestId('instance').first()
  await expect(row.getByTestId('instance-track-name')).toHaveText(/\.wav$/)
  await expect(row.getByTestId('instance-skip')).toBeEnabled()
  await sleep(300)
  await row.screenshot({ path: join(artifacts, 'playlist-active.png') })
  await control.screenshot({ path: join(artifacts, 'playlist-window.png') })

  // Ctrl+5 adds another the same way.
  await control.keyboard.press('Control+5')
  await expect(control.locator('[data-testid="cue-row"].t-playlist')).toHaveCount(2)
})
