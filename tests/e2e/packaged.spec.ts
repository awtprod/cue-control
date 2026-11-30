// Packaged-app smoke test: the installed/packaged executable (not out/main/index.js), with its own
// profile and the CUE_TEST_HOOKS probes, opening the demo show shipped inside the package.
//
// Skipped unless CUE_PACKAGED_EXE is set. Run it through `npm run smoke:packaged`
// (scripts/smoke-packaged.mts), which installs or unpacks each built installer, points this test at
// the executable, enforces an overall timeout, kills the process tree on failure and cleans up.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { EngineStatus } from '../../src/shared/engine'
import type { CueApi } from '../../src/shared/ipc'

type CueWindow = Window & { cue: CueApi }
interface AudioHooks {
  levels(): Record<string, number>
}
interface OutputHooks {
  layers(): Array<{ instanceId: string; cueId: string; presented: boolean }>
}

const exe = process.env['CUE_PACKAGED_EXE']
const label = process.env['CUE_PACKAGED_LABEL'] ?? 'packaged'
const root = join(__dirname, '../..')
const artifacts = join(root, 'artifacts')
const LAUNCH_MS = 90_000

let app: ElectronApplication | undefined
let ownProfile: string | undefined

test.skip(exe === undefined || exe === '', 'set CUE_PACKAGED_EXE (see scripts/smoke-packaged.mts)')

test.afterEach(async () => {
  if (app) {
    const proc = app.process()
    const closed = app.close()
    const done = await Promise.race([closed.then(() => true), sleep(15_000).then(() => false)])
    if (!done) {
      // Playwright launched the app in its own process group (POSIX) / via a shell (Windows) and its
      // kill() takes the whole tree; this is the last resort if close() hangs.
      if (proc.exitCode === null) proc.kill('SIGKILL')
      closed.catch(() => undefined)
    }
  }
  app = undefined
  if (ownProfile) rmSync(ownProfile, { recursive: true, force: true })
  ownProfile = undefined
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const status = (control: Page): Promise<EngineStatus> => control.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.status'))

async function pageFor(a: ElectronApplication, kind: 'control' | 'audio' | 'output'): Promise<Page> {
  const find = () => a.windows().filter((w) => !w.isClosed() && w.url().includes(`/renderer/${kind}/`))
  await expect.poll(() => find().length, { timeout: 30_000, message: `${kind} window` }).toBeGreaterThan(0)
  const page = find().at(-1) as Page
  await page.waitForFunction(() => document.readyState === 'complete', undefined, { timeout: 30_000 })
  return page
}

async function instanceOf(control: Page, cueId: string, timeout = 10_000): Promise<string> {
  let id: string | undefined
  await expect
    .poll(async () => (id = (await status(control)).instances.find((i) => i.cueId === cueId)?.instanceId), { timeout, message: `instance of ${cueId}` })
    .toBeTruthy()
  return id as string
}

test('the packaged app opens the bundled demo, plays audio, video and light, and quits cleanly', async () => {
  test.setTimeout(240_000)
  mkdirSync(artifacts, { recursive: true })
  // Own profile: the single-instance lock is per profile. The driver passes one so it can check for
  // stray processes afterwards.
  let profile = process.env['CUE_SMOKE_PROFILE']
  if (profile === undefined || profile === '') profile = ownProfile = mkdtempSync(join(tmpdir(), 'cue-packaged-'))

  app = await electron.launch({
    executablePath: exe as string,
    args: [`--user-data-dir=${profile}`, '--demo'],
    env: { ...process.env, CUE_TEST_HOOKS: '1', ELECTRON_ENABLE_LOGGING: '1' },
    timeout: LAUNCH_MS,
  })
  const launched = app
  const proc = launched.process()
  launched.process().stdout?.on('data', (d: Buffer) => process.stdout.write(`[app] ${d.toString()}`))
  launched.process().stderr?.on('data', (d: Buffer) => process.stdout.write(`[app:err] ${d.toString()}`))
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    if (proc.exitCode !== null) resolve({ code: proc.exitCode, signal: proc.signalCode })
    else proc.once('exit', (code, signal) => resolve({ code, signal }))
  })

  // 1. It is the packaged app, and the demo came from inside the package.
  const info = await launched.evaluate(({ app: a }) => ({
    packaged: a.isPackaged,
    name: a.getName(),
    version: a.getVersion(),
    resources: process.resourcesPath,
    platform: process.platform,
    arch: process.arch,
  }))
  console.log(`packaged app: ${JSON.stringify(info)}`)
  expect(info.packaged).toBe(true)
  expect(info.name).toBe('Cue Control')

  const control = await pageFor(launched, 'control')
  await expect
    .poll(async () => (await control.evaluate(() => (window as unknown as CueWindow).cue.invoke('show.get'))).show.name, { timeout: 15_000 })
    .toBe('The Lighthouse Keeper (demo)')
  const showPath = (await control.evaluate(() => (window as unknown as CueWindow).cue.invoke('show.get'))).filePath ?? ''
  expect(showPath.startsWith(info.resources)).toBe(true)

  // 2. The native serialport module loaded from the package: listing ports resolves (an empty list
  // on a machine without serial ports is fine), and the addon came from app.asar.unpacked.
  const ports = await control.evaluate(() => (window as unknown as CueWindow).cue.invoke('system.serialPorts'))
  expect(Array.isArray(ports)).toBe(true)
  // Electron serves a native addon required from inside app.asar from app.asar.unpacked (where
  // asarUnpack put it); check the loaded addon is there and, on Linux, that the mapped file is that one.
  const native = await launched.evaluate(() => {
    const main = (process as unknown as { mainModule?: { require: (id: string) => unknown } }).mainModule
    if (!main) return null
    const fs = main.require('node:fs') as { existsSync: (p: string) => boolean; readFileSync: (p: string, e: 'utf8') => string }
    const cache = (main.require('node:module') as { _cache: Record<string, unknown> })._cache
    const loaded = Object.keys(cache).filter((k) => k.endsWith('.node'))
    const unpacked = loaded.map((k) => k.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'))
    const maps = process.platform === 'linux' ? fs.readFileSync('/proc/self/maps', 'utf8').split('\n').filter((l) => l.endsWith('.node')).map((l) => l.slice(l.indexOf('/'))) : null
    return { loaded, unpackedExists: unpacked.map((p) => fs.existsSync(p)), maps: maps === null ? null : [...new Set(maps)] }
  })
  console.log(`native addons: ${JSON.stringify(native)}`)
  expect(native).not.toBeNull()
  const addon = native?.loaded.findIndex((p) => p.includes('bindings-cpp') && p.includes(`${info.platform}-`)) ?? -1
  expect(addon, 'serialport addon loaded').toBeGreaterThanOrEqual(0)
  expect(native?.unpackedExists[addon], 'addon present in app.asar.unpacked').toBe(true)
  if (native?.maps) expect(native.maps.some((m) => m.includes('app.asar.unpacked') && m.includes('bindings-cpp'))).toBe(true)

  // 3. GO from the control page, pressed like an operator would (the operator window's GO button):
  // house music (audio), the pre-show wash (light), then the logo (video layer).
  const audio = await pageFor(launched, 'audio')
  const output = await pageFor(launched, 'output')
  await expect(control.getByTestId('show-name')).toContainText('The Lighthouse Keeper (demo)', { timeout: 15_000 })
  await expect(control.getByTestId('go')).toBeEnabled({ timeout: 15_000 })
  await control.getByTestId('go').click()
  const music = await instanceOf(control, 'cue-house-music')
  await instanceOf(control, 'cue-preshow-wash')
  // A measured level above silence in the audio window (Web Audio analyser on the instance's output).
  await expect
    .poll(async () => (await audio.evaluate(() => (window as unknown as { __cueTest: AudioHooks }).__cueTest.levels()))[music] ?? 0, {
      timeout: 15_000,
      message: 'house music level',
    })
    .toBeGreaterThan(0.01)
  // The logo layer reports a presented frame in the output window.
  const logo = await instanceOf(control, 'cue-logo', 15_000)
  await expect
    .poll(async () => (await output.evaluate(() => (window as unknown as { __cueTest: OutputHooks }).__cueTest.layers())).find((l) => l.instanceId === logo)?.presented ?? false, {
      timeout: 15_000,
      message: 'logo presented',
    })
    .toBe(true)
  await control.screenshot({ path: join(artifacts, `packaged-${label}-control.png`) })
  // ...and everything finishes on its own.
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 20_000, message: 'first step finished' }).toBe(0)

  // 4. The next GO starts the opening clip: a real video file decoded and presented.
  await control.getByTestId('go').click()
  const clip = await instanceOf(control, 'cue-opening-clip')
  await expect
    .poll(async () => (await output.evaluate(() => (window as unknown as { __cueTest: OutputHooks }).__cueTest.layers())).find((l) => l.instanceId === clip)?.presented ?? false, {
      timeout: 15_000,
      message: 'opening clip presented',
    })
    .toBe(true)
  const shot = await launched.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().includes('/renderer/output/'))
    return w ? (await w.webContents.capturePage()).toPNG().toString('base64') : null
  })
  if (shot !== null) {
    writeFileSync(join(artifacts, `packaged-${label}-output.png`), Buffer.from(shot, 'base64'))
  }
  await control.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.stopAll'))
  await expect.poll(async () => (await status(control)).instances.length, { timeout: 20_000, message: 'stop all' }).toBe(0)
  expect((await status(control)).errors).toEqual([])

  // 5. The demo's script, from inside the package: pdf.js and its worker load from app.asar and
  // draw the three pages. Then a Word file is converted by the utility process (its entry is inside
  // app.asar too). Calling script.pick directly does not change the show, so quitting stays clean.
  await control.getByTestId('toggle-script').click()
  await expect(control.getByTestId('script-pane')).toHaveAttribute('data-format', 'pdf', { timeout: 15_000 })
  await expect(control.getByTestId('script-page')).toHaveCount(3)
  await expect
    .poll(() => control.evaluate(() => document.querySelector<HTMLCanvasElement>('[data-testid="script-page"] canvas')?.width ?? 0), { timeout: 15_000, message: 'first page drawn' })
    .toBeGreaterThan(0)
  await launched.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [p] })
  }, join(root, 'examples/script/lighthouse-keeper.docx'))
  const word = await control.evaluate(() => (window as unknown as CueWindow).cue.invoke('script.pick'))
  expect(word?.ok === true && word.content.format === 'word' ? word.content.html : word).toContain('Not while I keep the light.')
  await control.getByTestId('toggle-script').click()

  // 6. Quit: the app exits on its own with code 0.
  await launched.close()
  app = undefined
  const result = await Promise.race([exited, sleep(30_000).then(() => null)])
  expect(result, 'the app exits within 30 s of quitting').not.toBeNull()
  expect(result).toEqual({ code: 0, signal: null })
})
