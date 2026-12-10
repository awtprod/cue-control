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

/**
 * A release fade measured on the real audio graph (the analyser after the cue envelope), using only
 * samples taken while the voice is still live: after teardown the probes report null, which proves
 * nothing. The voice must live through the fade (~800 ms), its level must fall across it, and its
 * last live samples (just before teardown) must already be silent.
 */
type LiveSample = Sample & { playlist: PlaylistInfo; level: number }

function expectFadeToSilence(samples: Sample[], fadeMs: number): LiveSample[] {
  const live = samples.filter((s): s is LiveSample => s.playlist !== null && s.level !== null)
  const report = live.map((s) => `${Math.round(s.at)}:${s.level.toFixed(3)}`).join(' ')
  expect(live.length, `live samples ${report}`).toBeGreaterThanOrEqual(Math.floor(fadeMs / 10 / 2))
  const last = live.at(-1) as Sample
  // Torn down at the end of the fade, not before (a cut) and not long after.
  expect(last.at, report).toBeGreaterThan(fadeMs * 0.85)
  expect(last.at, report).toBeLessThan(fadeMs + 400)
  const end = last.at
  const mean = (from: number, to: number) => {
    const xs = live.filter((s) => s.at >= from && s.at < to).map((s) => s.level)
    expect(xs.length, `samples in ${Math.round(from)}..${Math.round(to)} ms: ${report}`).toBeGreaterThanOrEqual(5)
    return xs.reduce((a, b) => a + b, 0) / xs.length
  }
  const early = mean(0, 150)
  const middle = mean(end / 2 - 75, end / 2 + 75)
  const late = mean(end - 210, end - 110)
  expect(early, report).toBeGreaterThan(0.05)
  expect(middle, report).toBeLessThan(early * 0.8) // falling: a fade, not a hold
  expect(middle, report).toBeGreaterThan(0.005) // and not a cut
  expect(late, report).toBeLessThan(middle)
  // In the ~200 ms before teardown there are live samples, and the last ones are silent.
  const tail = live.filter((s) => s.at >= end - 200)
  expect(tail.length, report).toBeGreaterThanOrEqual(10)
  for (const s of tail.slice(-3)) expect(s.level, report).toBeLessThan(0.01)
  return live
}

/** Make every <audio> in the audio window load its file `ms` late (a slow disk or network folder). */
const delayAudioLoads = (audio: Page, ms: number) =>
  audio.evaluate((delay) => {
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
    if (!src?.set || !src.get) throw new Error('HTMLMediaElement.src is not patchable')
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: true,
      enumerable: src.enumerable ?? true,
      get(this: HTMLMediaElement) {
        return src.get?.call(this) as string
      },
      set(this: HTMLMediaElement, value: string) {
        if (!(this instanceof HTMLAudioElement)) src.set?.call(this, value)
        else setTimeout(() => src.set?.call(this, value), delay)
      },
    })
  }, ms)

/** Wait inside the audio window until the playlist is mid-crossfade (two tracks open, both partly up). */
const untilCrossfading = (audio: Page, instanceId: string, timeoutMs: number) =>
  audio.evaluate(
    ([id, timeout]) =>
      new Promise<PlaylistInfo>((resolve, reject) => {
        const h = (window as unknown as { __cueTest: Hooks }).__cueTest
        const end = performance.now() + timeout
        const tick = () => {
          const p = h.playlists().find((x) => x.instanceId === id)
          if (p && p.tracks.length === 2 && p.tracks.every((t) => t.gain > 0.05 && t.gain < 0.95)) resolve(p)
          else if (performance.now() > end) reject(new Error('no crossfade'))
          else window.setTimeout(tick, 5)
        }
        tick()
      }),
    [instanceId, timeoutMs] as const,
  )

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

test('the fade-in runs in full from silence even when the first track is slow to open', async () => {
  const { control } = await launch([playlistCue('slow-start', { timing: timing({ fadeInMs: 2_000, fadeOutMs: 800 }) })])
  const audio = await audioWindow()
  // 1.5 s to open each file: a playlist never seeks, so that time must not eat the fade-in.
  await delayAudioLoads(audio, 1_500)
  await go(control)
  const id = await instanceOf(control, 'slow-start')
  const samples = await sample(audio, id, 3_200)
  const playing = samples.filter((s) => s.playlist?.current !== null && s.playlist !== null)
  expect(playing.length).toBeGreaterThan(50)
  const first = playing[0] as Sample
  expect(first.at).toBeGreaterThan(1_400) // the delay really happened
  // The envelope starts at silence and rises over the whole 2 s.
  expect((first.playlist as PlaylistInfo).envelope).toBeLessThan(0.1)
  const at = (ms: number) => playing.filter((s) => s.at >= first.at + ms - 30 && s.at <= first.at + ms + 30)
  const envAt = (ms: number) => Math.max(...at(ms).map((s) => (s.playlist as PlaylistInfo).envelope))
  expect(envAt(500)).toBeLessThan(0.5)
  expect(envAt(1_000)).toBeGreaterThan(envAt(500))
  expect(envAt(1_000)).toBeLessThan(0.85)
  // On the real audio graph: quiet at first, loud once the fade is done.
  const level = (ms: number) => Math.max(...at(ms).map((s) => s.level ?? 0))
  expect(level(100)).toBeLessThan(level(1_700))
  expect(level(100)).toBeLessThan(0.1)
})

test('a release in the middle of a crossfade takes both tracks to silence by the end of the fade-out', async () => {
  // A long crossfade, so the release lands inside it.
  const { control } = await launch([playlistCue('walk-in-music', { crossfadeMs: 1_600 })])
  const audio = await audioWindow()
  await go(control)
  const id = await instanceOf(control, 'walk-in-music')
  await expect.poll(() => current(audio, id), { timeout: 5_000 }).toBe('01 low.wav')
  const crossing = await untilCrossfading(audio, id, TRACK_MS + 2_000)
  expect(crossing.tracks.map((t) => t.name)).toEqual(['01 low.wav', '02 mid.wav'])
  await go(control) // release: next-go, an 800 ms fade-out
  const samples = await sample(audio, id, 1_400)
  const live = expectFadeToSilence(samples, 800)
  // Released while both tracks were sounding, and they were still crossfading under the fade-out:
  // two tracks open well into it, so silence at the end means every track went through the envelope.
  const first = live[0] as LiveSample
  expect(first.playlist.tracks.map((t) => t.name)).toEqual(['01 low.wav', '02 mid.wav'])
  for (const t of first.playlist.tracks) {
    expect(t.gain).toBeGreaterThan(0.05)
    expect(t.gain).toBeLessThan(0.95)
  }
  expect(live.filter((s) => s.at > 400 && s.playlist.tracks.length === 2).length).toBeGreaterThan(5)
  await expect.poll(async () => (await status(control)).instances.some((i) => i.instanceId === id), { timeout: 3_000 }).toBe(false)
  expect((await events(audio, id)).map((e) => e.kind)).toContain('stopped')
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
  // Falls across the fade and is silent before the voice is torn down; then the voice is gone.
  expectFadeToSilence(samples, 800)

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
