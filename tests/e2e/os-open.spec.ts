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

test('a second launch with a show file opens it in the running instance and exits', async () => {
  const { file, work } = showCopy('Opened by a second launch')
  const profile = join(work, 'profile')
  const control = await launch(profile)
  expect((await shown(control)).show.name).toBe('Untitled show')

  // The second launch: same profile (so the same single-instance lock), the show as a plain
  // argument relative to its own working directory, like a file manager passes it.
  // The electron package, required from Node, is the path of its binary.
  const electronBin = createRequire(__filename)('electron') as string
  const second = spawn(electronBin, [main, '--no-sandbox', `--user-data-dir=${profile}`, 'Opened by a second launch.cueshow'], {
    cwd: work,
    env: { ...process.env, CUE_MEDIA: 'simulated' },
    stdio: 'ignore',
  })
  const exit = await Promise.race([
    new Promise<number | null>((r) => second.once('exit', (code) => r(code))),
    new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 20_000)),
  ])
  if (exit === 'timeout') second.kill('SIGKILL')
  expect(exit, 'the second instance exits at once').toBe(0)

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
