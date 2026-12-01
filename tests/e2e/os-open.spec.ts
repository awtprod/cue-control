// Opening a show from the OS (file association): a second launch with a .cueshow argument (what
// Windows and Linux do when a show file is double-clicked while the app runs) hands the path to the
// running instance and exits; macOS's 'open-file' event goes through the same validated open path.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { CueApi } from '../../src/shared/ipc'

type CueWindow = Window & { cue: CueApi }
const root = join(__dirname, '../..')
const main = join(root, 'out/main/index.js')
let app: ElectronApplication | undefined
let dir: string | undefined

test.afterEach(async () => {
  if (app) {
    const proc = app.process()
    const closed = app.close()
    const done = await Promise.race([closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))])
    if (!done && proc.exitCode === null) proc.kill('SIGKILL')
    if (!done) closed.catch(() => undefined)
  }
  app = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

/** A copy of the demo show (with its media) renamed, so a successful open is unambiguous. */
function showCopy(name: string): { file: string; work: string } {
  // Real path: on macOS the temp dir is under /var, a symlink to /private/var; the app reports resolved paths.
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'cue-os-open-e2e-')))
  dir = work
  cpSync(join(root, 'examples'), work, { recursive: true })
  const file = join(work, `${name}.cueshow`)
  const show = JSON.parse(readFileSync(join(work, 'demo.cueshow'), 'utf8'))
  show.name = name
  writeFileSync(file, JSON.stringify(show))
  return { file, work }
}

async function launch(profile: string): Promise<Page> {
  app = await electron.launch({ args: [main, '--no-sandbox', `--user-data-dir=${profile}`], cwd: root, env: { ...process.env, CUE_MEDIA: 'simulated' } })
  const launched = app
  await expect.poll(() => launched.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = launched.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await control.waitForLoadState('domcontentloaded')
  return control
}

const shown = (control: Page) => control.evaluate(() => (window as unknown as CueWindow).cue.invoke('show.get'))
const liveCues = async (control: Page) =>
  (await control.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.status'))).instances.map((i) => i.cueId)

/** A second launch on the same profile (so the same single-instance lock); resolves with its exit code. */
async function secondLaunch(profile: string, cwd: string, ...args: string[]): Promise<number | null | 'timeout'> {
  // The electron package, required from Node, is the path of its binary.
  const electronBin = createRequire(__filename)('electron') as string
  const second = spawn(electronBin, [main, '--no-sandbox', `--user-data-dir=${profile}`, ...args], { cwd, env: { ...process.env, CUE_MEDIA: 'simulated' }, stdio: 'ignore' })
  const exit = await Promise.race([
    new Promise<number | null>((r) => second.once('exit', (code) => r(code))),
    new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 20_000)),
  ])
  if (exit === 'timeout') second.kill('SIGKILL')
  return exit
}

/** Replace main's message boxes: record each message and give `answer` (a button label; Cancel otherwise). */
async function answerMessageBoxes(a: ElectronApplication, answer: string | null): Promise<void> {
  await a.evaluate(({ dialog }, label) => {
    const g = globalThis as unknown as { __boxes?: string[] }
    g.__boxes ??= []
    const boxes = g.__boxes
    const reply = (...args: unknown[]) => {
      const opts = args.at(-1) as { message: string; buttons?: string[]; cancelId?: number }
      boxes.push(opts.message)
      const i = label === null ? -1 : (opts.buttons ?? []).indexOf(label)
      return Promise.resolve({ response: i >= 0 ? i : (opts.cancelId ?? 0), checkboxChecked: false })
    }
    dialog.showMessageBox = reply
  }, answer)
}
const boxes = (a: ElectronApplication) => a.evaluate(() => (globalThis as unknown as { __boxes?: string[] }).__boxes ?? [])

test('a second launch with a show file opens it in the running instance and exits', async () => {
  const { file, work } = showCopy('Opened by a second launch')
  const profile = join(work, 'profile')
  const control = await launch(profile)
  expect((await shown(control)).show.name).toBe('Untitled show')

  // The second launch: the show as a plain argument relative to its own working directory, like a
  // file manager passes it.
  expect(await secondLaunch(profile, work, 'Opened by a second launch.cueshow'), 'the second instance exits at once').toBe(0)

  await expect.poll(async () => (await shown(control)).show.name, { timeout: 10_000 }).toBe('Opened by a second launch')
  expect((await shown(control)).filePath).toBe(file)
})

test("macOS 'open-file' opens the show through the validated path; other files are refused", async () => {
  const { file, work } = showCopy('Opened by open-file')
  const control = await launch(join(work, 'profile'))
  const a = app as ElectronApplication

  // A file that is not a show: refused before anything is read (an error box would be shown; the
  // running show stays). Checked first, then the real show.
  const notAShow = join(work, 'notes.txt')
  writeFileSync(notAShow, 'hello')
  await a.evaluate(({ app: electronApp, dialog }, p) => {
    // Answer the error box instead of showing it, and record that it was asked.
    const g = globalThis as unknown as { __errors: string[] }
    g.__errors = []
    const answer = (...args: unknown[]) => {
      const opts = args.at(-1) as { message: string }
      g.__errors.push(opts.message)
      return Promise.resolve({ response: 0, checkboxChecked: false })
    }
    dialog.showMessageBox = answer
    electronApp.emit('open-file', { preventDefault: () => undefined }, p)
  }, notAShow)
  await expect.poll(() => a.evaluate(() => (globalThis as unknown as { __errors: string[] }).__errors.length), { timeout: 10_000 }).toBe(1)
  expect(await a.evaluate(() => (globalThis as unknown as { __errors: string[] }).__errors[0])).toContain('Not a Cue Control show file')
  expect((await shown(control)).show.name).toBe('Untitled show')

  await a.evaluate(({ app: electronApp }, p) => electronApp.emit('open-file', { preventDefault: () => undefined }, p), file)
  await expect.poll(async () => (await shown(control)).show.name, { timeout: 10_000 }).toBe('Opened by open-file')
  expect((await shown(control)).filePath).toBe(file)
})

test('a show opened from the OS while cues run asks first; Cancel keeps the show and its cues running', async () => {
  const { file: running, work } = showCopy('The running show')
  const other = join(work, 'Another show.cueshow')
  const show = JSON.parse(readFileSync(running, 'utf8'))
  show.name = 'Another show'
  writeFileSync(other, JSON.stringify(show))
  const profile = join(work, 'profile')
  app = await electron.launch({
    args: [main, '--no-sandbox', `--user-data-dir=${profile}`, '--show', running],
    cwd: root,
    env: { ...process.env, CUE_MEDIA: 'simulated' },
  })
  const a = app
  await expect.poll(() => a.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = a.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await control.waitForLoadState('domcontentloaded')
  expect((await shown(control)).show.name).toBe('The running show')
  // The show is saved (clean) and a cue is live: the opening look has no end of its own.
  await control.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.fire', { cueId: 'cue-opening-look' }))
  await expect.poll(() => liveCues(control), { timeout: 5_000 }).toContain('cue-opening-look')
  expect((await shown(control)).dirty).toBe(false)

  // Double-clicking another show: the question comes up; Cancel.
  await answerMessageBoxes(a, null)
  expect(await secondLaunch(profile, work, other)).toBe(0)
  await expect.poll(() => boxes(a), { timeout: 10_000 }).toHaveLength(1)
  expect((await boxes(a))[0]).toBe('A show is running. Stop it and open "Another show"?')
  expect((await shown(control)).show.name).toBe('The running show')
  expect(await liveCues(control)).toContain('cue-opening-look')

  // Again, and this time confirm: the cue stops and the other show opens.
  await answerMessageBoxes(a, 'Stop and Open')
  expect(await secondLaunch(profile, work, other)).toBe(0)
  await expect.poll(async () => (await shown(control)).show.name, { timeout: 10_000 }).toBe('Another show')
  expect(await boxes(a)).toHaveLength(2)
  await expect.poll(() => liveCues(control), { timeout: 5_000 }).toEqual([])
})

test('a show opened from the OS while a cue name is half typed: the edit is committed and offered for saving first', async () => {
  const { file: current, work } = showCopy('The show being edited')
  const other = join(work, 'Another show.cueshow')
  const show = JSON.parse(readFileSync(current, 'utf8'))
  show.name = 'Another show'
  writeFileSync(other, JSON.stringify(show))
  app = await electron.launch({
    args: [main, '--no-sandbox', `--user-data-dir=${join(work, 'profile')}`, '--show', current],
    cwd: root,
    env: { ...process.env, CUE_MEDIA: 'simulated' },
  })
  const a = app
  await expect.poll(() => a.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = a.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await control.waitForLoadState('domcontentloaded')
  const openFromOs = (p: string) => a.evaluate(({ app: electronApp }, path) => void electronApp.emit('open-file', { preventDefault: () => undefined }, path), p)

  // Type a new cue name and leave the field focused: the edit exists only in the window.
  await control.getByTestId('cue-row').filter({ has: control.getByTestId('cue-name').getByText('House music', { exact: true }) }).click()
  await control.getByTestId('cue-name-input').fill('Typed, never entered')
  expect((await shown(control)).dirty).toBe(false)
  expect(JSON.stringify((await shown(control)).show)).not.toContain('Typed, never entered')

  // The OS hands over another show: the typed name is committed and the question is asked. Cancel.
  await answerMessageBoxes(a, null)
  await openFromOs(other)
  await expect.poll(() => boxes(a), { timeout: 10_000 }).toEqual(['Save changes to "The show being edited"?'])
  const kept = await shown(control)
  expect(kept.show.name).toBe('The show being edited')
  expect(kept.filePath).toBe(current)
  expect(kept.dirty).toBe(true)
  expect(JSON.stringify(kept.show)).toContain('Typed, never entered')
  expect(readFileSync(current, 'utf8')).not.toContain('Typed, never entered')

  // Again, saving this time: the edit is on disk before the other show replaces it.
  await answerMessageBoxes(a, 'Save')
  await openFromOs(other)
  await expect.poll(async () => (await shown(control)).show.name, { timeout: 10_000 }).toBe('Another show')
  expect(readFileSync(current, 'utf8')).toContain('Typed, never entered')
  expect(await boxes(a)).toHaveLength(2)
})
