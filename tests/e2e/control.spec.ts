// The operator UI end to end: build on the demo show, edit envelopes, run it, save, relaunch.

import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createAudioCue, createLightCue, createScene, createShow, createVideoCue } from '../../src/shared/defaults'
import type { Show } from '../../src/shared/schema'

const root = join(__dirname, '../..')
let app: ElectronApplication | undefined
let dir: string | undefined

async function launch(showPath: string): Promise<Page> {
  // A private user-data folder: the app is single-instance per user-data folder, so a shared one
  // would collide with any other copy running on the same machine (another test run, a dev build).
  const config = join(dir as string, 'config')
  app = await electron.launch({
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${join(config, 'cue-control')}`, '--show', showPath],
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1', XDG_CONFIG_HOME: config },
  })
  // The control window by its page: the hidden audio window and output windows open too.
  const launched = app
  await expect.poll(() => launched.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const page = launched.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await sizeControl(1440, 900)
  // The resize lands asynchronously: wait for the page to have it, so later clicks and drags are
  // aimed at the final layout (a drag measured before it can miss its drop target).
  // (Compared with the window's size as it is now: a small screen clamps it, on macOS a moment later.)
  await expect
    .poll(async () => {
      const win = await launched.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('/renderer/control/'))?.getContentSize() ?? [0, 0])
      const inner = await page.evaluate(() => [window.innerWidth, window.innerHeight])
      return inner[0] === win[0] && inner[1] === win[1]
    }, { timeout: 10_000, message: 'the page has the window size' })
    .toBe(true)
  await expect(page.getByTestId('show-name')).toBeVisible()
  // The audio window and the show's output windows open just after the control window. Wait for
  // them: a window appearing while a drag is starting makes Chromium drop the drag (a row dragged
  // within the first second after launch never moved).
  const outputs = await page.evaluate(async () => (await (window as unknown as { cue: { invoke(c: 'show.get'): Promise<{ show: { videoOutputs: unknown[] } }> } }).cue.invoke('show.get')).show.videoOutputs.length)
  await expect
    .poll(
      () =>
        launched.evaluate(({ BrowserWindow }) => {
          const open = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !w.webContents.isLoading())
          const urls = open.map((w) => w.webContents.getURL())
          return [urls.some((u) => u.includes('/renderer/audio/')), urls.filter((u) => u.includes('/renderer/output/')).length]
        }),
      { timeout: 15_000, message: 'audio and output windows open' },
    )
    .toEqual([true, outputs])
  return page
}

/** Size the control window (not whichever window happens to be first). */
async function sizeControl(width: number, height: number): Promise<void> {
  await (app as ElectronApplication).evaluate(({ BrowserWindow }, [w, h]) => {
    BrowserWindow.getAllWindows()
      .find((x) => x.webContents.getURL().includes('/renderer/control/'))
      ?.setContentSize(w as number, h as number)
  }, [width, height])
}

/** Replace main's native open dialog so media.pick picks this file (the probe stays real). */
async function stubPicker(path: string): Promise<void> {
  await (app as ElectronApplication).evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [file] }))
  }, path)
}

/** Close without the unsaved-changes dialog getting in the way. */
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

/**
 * A temporary copy of the demo show. Its Art-Net output is pointed at 127.0.0.1: with real lighting
 * output running, the demo's broadcast address would put test frames on the local network.
 */
function tempDemo(): string {
  dir = mkdtempSync(join(tmpdir(), 'cue-control-e2e-'))
  cpSync(join(root, 'examples'), dir, { recursive: true })
  const file = join(dir, 'demo.cueshow')
  const show = JSON.parse(readFileSync(file, 'utf8')) as { lighting: { outputs: Array<{ kind: string; host?: string; enabled?: boolean }> } }
  // The demo ships with its output switched off; this copy sends, to loopback only.
  for (const o of show.lighting.outputs) {
    if (o.kind !== 'artnet') continue
    o.host = '127.0.0.1'
    o.enabled = true
  }
  writeFileSync(file, JSON.stringify(show, null, 2))
  return file
}

test.afterEach(async () => {
  await kill()
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) // child processes may still be writing into the profile just after the kill
  dir = undefined
})

const rows = (page: Page) => page.getByTestId('cue-row')
const row = (page: Page, name: string) => rows(page).filter({ has: page.getByTestId('cue-name').getByText(name, { exact: true }) })
const scene = (page: Page, name: string) => page.getByTestId('scene').filter({ has: page.getByTestId('scene-name').getByText(name, { exact: true }) })
const instance = (page: Page, cueId: string) => page.locator(`[data-testid="instance"][data-cue-id="${cueId}"]`)

async function selectScene(page: Page, name: string) {
  await scene(page, name).locator('button.scene-select').click()
  await expect(page.getByTestId('scene-title')).toHaveText(name)
}

async function typeInto(field: Locator, text: string) {
  await field.click()
  await field.fill(text)
  await field.press('Enter')
}

test('build on the demo show, edit an envelope, run it, save and relaunch', async () => {
  const showPath = tempDemo()
  let page = await launch(showPath)

  // ---- open the demo: scenes, standby step spelled out
  await expect(page.getByTestId('show-name')).toHaveText('The Lighthouse Keeper (demo)')
  await expect(page.getByTestId('scene')).toHaveCount(3)
  await expect(page.getByTestId('playhead')).toHaveText('1 House music')
  await expect(page.getByTestId('standby-cue')).toHaveCount(3)
  await expect(scene(page, 'Pre-show').getByTestId('scene-standby')).toBeVisible()
  await expect(rows(page)).toHaveCount(3)

  // ---- switch scenes
  await selectScene(page, 'Act One')
  await expect(rows(page)).toHaveCount(5)
  await selectScene(page, 'Curtain call')
  await expect(rows(page)).toHaveCount(3)

  // ---- add a scene and name it
  await page.getByTestId('add-scene').click()
  const rename = page.getByTestId('scene-rename')
  await expect(rename).toBeFocused()
  await rename.fill('Encore')
  await rename.press('Enter')
  await expect(page.getByTestId('scene')).toHaveCount(4)
  await expect(page.getByTestId('scene-title')).toHaveText('Encore')
  await expect(rows(page)).toHaveCount(0)

  // ---- one cue of each type. Audio and video open the native picker (stubbed in main; the probe
  // is real): the cue is created with the file's probed length and named after it.
  await stubPicker(join(dir as string, 'media', 'tone.ogg'))
  await page.getByTestId('add-audio').click()
  await expect(rows(page)).toHaveCount(1)
  await expect(page.getByTestId('media-file')).toContainText('tone.ogg')
  await expect(page.getByTestId('media-file')).toContainText('Audio, 3.01 s')
  await expect(rows(page).first().getByTestId('cue-name')).toHaveText('tone')
  await expect(rows(page).first().getByTestId('cue-problem')).toHaveCount(0)

  await stubPicker(join(dir as string, 'media', 'test-pattern.webm'))
  await page.getByTestId('add-video').click()
  await expect(rows(page)).toHaveCount(2)
  await expect(rows(page).nth(1).getByTestId('cue-name')).toHaveText('test-pattern')
  await expect(page.getByTestId('media-file')).toContainText('320×180')

  await page.getByTestId('add-light').click()
  await expect(rows(page)).toHaveCount(3)
  const lightRow = rows(page).nth(2)
  await expect(lightRow.getByTestId('cue-problem')).toBeVisible() // empty look
  await page.locator('[data-testid="look-row"][data-fixture-id="fx-front-l"]').getByTestId('look-in').check()
  await expect(lightRow.getByTestId('cue-problem')).toHaveCount(0)
  await expect(page.getByTestId('cue-number-input')).toHaveValue('24')

  // ---- edit the audio cue's envelope by typing...
  const audioRow = rows(page).first()
  const audioId = (await audioRow.getAttribute('data-cue-id')) as string
  await audioRow.click()
  await expect(page.getByTestId('inspector')).toHaveAttribute('data-cue-id', audioId)
  await typeInto(page.getByTestId('timing-fadein'), '1.5')
  await expect(page.getByTestId('env-handle-fadein')).toHaveAttribute('aria-valuenow', '1500')
  await expect(page.getByTestId('ending-sentence')).toHaveText('Plays to the end (3.01 s). Cuts out with no fade.')

  // ...and by dragging the fade-out corner to the left.
  const handle = page.getByTestId('env-handle-fadeout')
  await expect(handle).toHaveAttribute('aria-valuenow', '0')
  const box = (await handle.boundingBox()) as { x: number; y: number; width: number; height: number }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 - 40, box.y + box.height / 2, { steps: 6 })
  await page.mouse.move(box.x + box.width / 2 - 70, box.y + box.height / 2, { steps: 6 })
  await page.mouse.up()
  const fadeOut = Number(await handle.getAttribute('aria-valuenow'))
  expect(fadeOut).toBeGreaterThan(300)
  await expect(page.getByTestId('timing-fadeout')).not.toHaveValue('0')
  await expect(page.getByTestId('ending-sentence')).toContainText('Fades out over')

  // The engine uses the edited envelope: fired alone, the cue is fading in (it would be running at
  // once with the old zero fade) and then reaches full.
  await page.getByTestId('inspector-fire').click()
  const fired = instance(page, audioId)
  await expect(fired).toBeVisible()
  await expect(fired).toHaveAttribute('data-state', 'fading-in')
  expect(Number(await fired.getAttribute('data-level'))).toBeLessThan(1)
  await expect(fired).toHaveAttribute('data-state', 'running', { timeout: 3_000 })
  await expect(fired).toHaveAttribute('data-state', 'fading-out', { timeout: 3_000 })
  await expect(fired).toHaveCount(0, { timeout: 5_000 })
  await expect(page.getByTestId('engine-error')).toHaveCount(0)

  // ---- multi-select two cues and set their fade-out together
  await rows(page).nth(1).click()
  await rows(page).nth(2).click({ modifiers: ['Shift'] })
  await expect(page.getByTestId('inspector-multi')).toBeVisible()
  await typeInto(page.getByTestId('multi-fadeout'), '4')
  await rows(page).nth(1).click()
  await expect(page.getByTestId('timing-fadeout')).toHaveValue('4')

  // ---- undo / redo through the real UI (rename, undo, redo)
  await rows(page).nth(2).click()
  await typeInto(page.getByTestId('cue-name-input'), 'Bell light')
  await expect(rows(page).nth(2).getByTestId('cue-name')).toHaveText('Bell light')
  await page.getByTestId('undo').click()
  await expect(rows(page).nth(2).getByTestId('cue-name')).toHaveText('Light cue')
  await page.getByTestId('redo').click()
  await expect(rows(page).nth(2).getByTestId('cue-name')).toHaveText('Bell light')

  // ---- drag to reorder within the scene, then undo it with the keyboard
  await rows(page).nth(2).dragTo(rows(page).nth(0), { targetPosition: { x: 200, y: 5 } })
  await expect(rows(page).nth(0).getByTestId('cue-name')).toHaveText('Bell light')
  // The drop marker never outlives the drop (review item 13).
  await expect(page.locator('.drop-before, .drop-after, .drop-cues')).toHaveCount(0)
  // Dropping cues on the scene they are already in changes nothing.
  await rows(page).nth(0).dragTo(scene(page, 'Encore'))
  await expect(rows(page).getByTestId('cue-name')).toHaveText(['Bell light', 'tone', 'test-pattern'])
  await expect(page.locator('.drop-before, .drop-after, .drop-cues')).toHaveCount(0)
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(rows(page).nth(2).getByTestId('cue-name')).toHaveText('Bell light')

  // ---- GO with the keyboard; watch standby move and the running panel fill and empty
  await selectScene(page, 'Pre-show')
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-house-music')).toBeVisible()
  await expect(instance(page, 'cue-preshow-wash')).toBeVisible()
  await expect(page.getByTestId('playhead')).toHaveText('10 Opening clip')
  await expect(scene(page, 'Act One').getByTestId('scene-standby')).toBeVisible()
  // The list follows standby into the next scene; the scene still playing is marked live.
  await expect(page.getByTestId('scene-title')).toHaveText('Act One')
  await expect(scene(page, 'Pre-show').getByTestId('scene-live')).toBeVisible()
  await expect(row(page, 'Opening clip')).toHaveAttribute('data-standby', 'true')

  // Fade one out, cut the other.
  await instance(page, 'cue-house-music').getByTestId('instance-release').click()
  await expect(instance(page, 'cue-house-music')).toHaveAttribute('data-state', 'fading-out')
  await instance(page, 'cue-preshow-wash').getByTestId('instance-stop').click()
  await expect(instance(page, 'cue-preshow-wash')).toHaveCount(0)
  await expect(page.getByTestId('instance')).toHaveCount(0, { timeout: 5_000 })

  // ---- Esc fades everything out; Shift+Esc cuts at once
  await page.keyboard.press('Space') // Opening clip + look (pre-wait)
  await expect(instance(page, 'cue-opening-clip')).toBeVisible()
  await expect(page.getByTestId('playhead')).toHaveText('11 Door chime')
  // With real playback, wait until the picture is up: a layer faded before its first frame just goes.
  await expect(instance(page, 'cue-opening-clip')).toHaveAttribute('data-state', 'running')
  await page.keyboard.press('Escape')
  await expect(instance(page, 'cue-opening-clip')).toHaveAttribute('data-state', 'fading-out')
  await expect(page.getByTestId('instance')).toHaveCount(0, { timeout: 5_000 })
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-door-chime')).toBeVisible()
  await page.keyboard.press('Shift+Escape')
  await expect(page.getByTestId('instance')).toHaveCount(0)

  // ---- Show mode locks editing
  await page.getByTestId('mode-show').click()
  await expect(page.getByTestId('inspector')).toHaveCount(0)
  await expect(page.getByTestId('add-audio')).toHaveCount(0)
  await expect(page.getByTestId('add-scene')).toHaveCount(0)
  await expect(page.getByTestId('undo')).toBeDisabled()
  const before = await rows(page).count()
  await rows(page).first().click()
  await page.keyboard.press('Delete')
  await page.keyboard.press('ControlOrMeta+1')
  await expect(rows(page)).toHaveCount(before)
  await expect(rows(page).first()).toHaveAttribute('draggable', 'false')
  await page.getByTestId('mode-edit').click()
  await expect(page.getByTestId('add-audio')).toBeVisible()

  // ---- save, relaunch, and the edits are there
  await expect(page.getByTestId('unsaved')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+s')
  await expect(page.getByTestId('unsaved')).toHaveCount(0)
  const saved = JSON.parse(readFileSync(showPath, 'utf8')) as { scenes: Array<{ name: string; cues: Array<{ name: string; timing: { fadeInMs: number } }> }> }
  expect(saved.scenes.map((s) => s.name)).toContain('Encore')
  await kill()

  page = await launch(showPath)
  await expect(page.getByTestId('scene')).toHaveCount(4)
  await selectScene(page, 'Encore')
  await expect(rows(page).getByTestId('cue-name')).toHaveText(['tone', 'test-pattern', 'Bell light'])
  await rows(page).first().click()
  await expect(page.getByTestId('timing-fadein')).toHaveValue('1.5')
  await expect(page.getByTestId('env-handle-fadeout')).toHaveAttribute('aria-valuenow', String(fadeOut))
})

test('nudging a shortened envelope edits the fades shown in the inspector', async () => {
  const path = tempDemo()
  const show = JSON.parse(readFileSync(path, 'utf8')) as Show
  const chime = show.scenes.flatMap((s) => s.cues).find((cue) => cue.name === 'Door chime')
  if (!chime) throw new Error('The example show has no Door chime cue')
  chime.timing = { ...chime.timing, durationMs: 1_000, fadeInMs: 1_000, fadeOutMs: 1_000 }
  writeFileSync(path, JSON.stringify(show))

  const page = await launch(path)
  await page.setViewportSize({ width: 1100, height: 700 })
  await selectScene(page, 'Act One')
  await row(page, 'Door chime').click()
  const fadeIn = page.getByTestId('timing-fadein')
  const fadeOut = page.getByTestId('timing-fadeout')
  await expect(fadeIn).toHaveValue('1')
  await expect(fadeOut).toHaveValue('1')
  const handle = page.getByTestId('env-handle-fadein')
  await handle.press('ArrowLeft')
  await expect(fadeIn).toHaveValue('0.4')
  await expect(fadeOut).toHaveValue('0.5')
  await page.getByTestId('undo').click()
  await expect(fadeIn).toHaveValue('1')
  await expect(fadeOut).toHaveValue('1')
  await handle.press('ArrowLeft')
  await expect(fadeIn).toHaveValue('0.4')
  await expect(fadeOut).toHaveValue('0.5')
  await page.screenshot({ path: join(root, 'test-results/envelope-shortened.png') })
})

test('cancelling an envelope drag keeps the last edit and lets the operator drag again', async () => {
  const page = await launch(tempDemo())
  await page.setViewportSize({ width: 1100, height: 700 })
  await selectScene(page, 'Act One')
  await row(page, 'Door chime').click()
  const handle = page.getByTestId('env-handle-fadein')
  const editor = page.getByTestId('envelope-editor')
  const start = Number(await handle.getAttribute('aria-valuenow'))
  const beginDrag = async () => {
    const box = await handle.boundingBox()
    if (!box) throw new Error('Envelope handle is missing')
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    return { x, y }
  }

  const first = await beginDrag()
  await page.mouse.move(first.x + 20, first.y, { steps: 4 })
  const lastEdit = Number(await handle.getAttribute('aria-valuenow'))
  expect(lastEdit).toBeGreaterThan(start)
  await handle.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', bubbles: true })
  await page.mouse.move(first.x + 55, first.y, { steps: 4 })
  await page.mouse.up()
  await expect(handle).toHaveAttribute('aria-valuenow', String(lastEdit), { timeout: 2_000 })
  await expect(editor).not.toHaveClass(/dragging/)

  const second = await beginDrag()
  await page.mouse.move(second.x + 20, second.y, { steps: 4 })
  await page.mouse.up()
  expect(Number(await handle.getAttribute('aria-valuenow'))).toBeGreaterThan(lastEdit)
  await page.screenshot({ path: join(root, 'test-results/envelope-cancel.png') })
})

test('moves cues between scenes by dragging, copies and pastes, and opens setup and the monitor gracefully', async () => {
  const page = await launch(tempDemo())
  await selectScene(page, 'Act One')
  await row(page, 'Door chime').dragTo(scene(page, 'Curtain call'))
  await expect(rows(page)).toHaveCount(4)
  await expect(scene(page, 'Curtain call').getByTestId('scene-count')).toHaveText('4 cues')

  // Copy two cues and paste them into another scene.
  await row(page, 'Warm special').click()
  await row(page, 'Blackout').click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('ControlOrMeta+c')
  await selectScene(page, 'Pre-show')
  await rows(page).last().click()
  await page.keyboard.press('ControlOrMeta+v')
  await expect(rows(page).getByTestId('cue-name')).toHaveText(['House music', 'Pre-show wash', 'Logo', 'Warm special', 'Blackout'])
  await page.keyboard.press('ControlOrMeta+d')
  await expect(rows(page)).toHaveCount(7)
  await page.keyboard.press('Delete')
  await expect(rows(page)).toHaveCount(5)

  // Delete a scene with confirmation.
  await selectScene(page, 'Curtain call')
  await page.getByTestId('scene-delete').click()
  await expect(page.getByTestId('confirm')).toContainText('4 cues will be deleted')
  await page.getByTestId('confirm-ok').click()
  await expect(page.getByTestId('scene')).toHaveCount(2)

  // Setup opens on every tab without the lighting and media slices; missing handlers degrade.
  await page.getByTestId('open-setup').click()
  await expect(page.getByTestId('dmx-output')).toHaveCount(1)
  await page.getByTestId('setup-tab-fixtures').click()
  await expect(page.getByTestId('fixture')).toHaveCount(5)
  await expect(page.getByTestId('ble-slot')).toHaveCount(1)
  await page.locator('[data-fixture-id="fx-front-r"]').getByTestId('fixture-address').fill('1')
  await page.locator('[data-fixture-id="fx-front-r"]').getByTestId('fixture-address').press('Enter')
  await expect(page.getByTestId('patch-problem')).toHaveCount(2)
  // An Enttec output cannot exist without a port (review blocker 1a): nothing is added until one is typed.
  await page.getByTestId('setup-tab-outputs').click()
  await expect(page.getByTestId('network-adapter')).toBeEnabled()
  await page.getByTestId('add-enttec').click()
  await expect(page.getByTestId('port-confirm')).toBeDisabled()
  await expect(page.getByTestId('dmx-output')).toHaveCount(1)
  await page.getByTestId('port-input').fill('COM7')
  await page.getByTestId('port-confirm').click()
  await expect(page.getByTestId('dmx-output')).toHaveCount(2)
  await expect(page.getByTestId('dmx-output').nth(1)).toContainText('COM7')
  await expect(page.getByTestId('sync-error')).toHaveCount(0)
  await page.getByTestId('setup-tab-video').click()
  await expect(page.getByTestId('video-output-item')).toHaveCount(1)
  await expect(page.getByTestId('video-display').locator('option').first()).toHaveText('Main display')
  await expect(page.getByTestId('video-output-item')).toContainText('a normal 16:9 window on that display')
  await page.getByTestId('setup-tab-show').click()
  await typeInto(page.getByTestId('show-name-input'), 'Renamed show')
  await expect(page.getByTestId('show-name')).toHaveText('Renamed show')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('setup')).toHaveCount(0)

  await page.getByTestId('open-monitor').click()
  await expect(page.getByTestId('monitor')).toBeVisible()
  await expect(page.getByTestId('monitor-fixture')).toHaveCount(5)
  // GO still works while the floating monitor is open.
  await page.getByTestId('go').click()
  await expect(page.getByTestId('instance').first()).toBeVisible()
  await page.getByTestId('monitor').getByTestId('dialog-close').click()
  await expect(page.getByTestId('monitor')).toHaveCount(0)

  // Blackout toggles in the engine.
  await page.getByTestId('blackout').click()
  await expect(page.getByTestId('blackout')).toHaveAttribute('aria-pressed', 'true')
  await page.getByTestId('blackout').click()
  await expect(page.getByTestId('blackout')).toHaveAttribute('aria-pressed', 'false')

  // The Content-Security-Policy is still enforced: an injected inline script does not run.
  const inlineRan = await page.evaluate(() => {
    const s = document.createElement('script')
    s.textContent = 'window.__cspProbe = true'
    document.head.append(s)
    return (window as unknown as { __cspProbe?: boolean }).__cspProbe === true
  })
  expect(inlineRan).toBe(false)
})

test('a 50-scene show with a 500-cue scene stays responsive', async () => {
  dir = mkdtempSync(join(tmpdir(), 'cue-control-e2e-'))
  const show = createShow('Big show')
  const output = show.videoOutputs[0]?.id ?? ''
  show.scenes = Array.from({ length: 50 }, (_, s) => {
    const sc = createScene(`Scene ${s + 1}`)
    const n = s === 49 ? 500 : 20
    sc.cues = Array.from({ length: n }, (_, i) => {
      const number = `${s + 1}.${i + 1}`
      const start = { trigger: i % 3 === 0 ? ('go' as const) : ('with-previous' as const) }
      if (i % 3 === 0) return createLightCue({ number, name: `Look ${number}`, start })
      if (i % 3 === 1) return createAudioCue({ number, name: `Sound ${number}`, start })
      return createVideoCue(output, { number, name: `Picture ${number}`, start })
    })
    return sc
  })
  const file = join(dir, 'big.cueshow')
  writeFileSync(file, JSON.stringify(show))
  const page = await launch(file)
  await expect(page.getByTestId('scene')).toHaveCount(50)

  const t0 = Date.now()
  await selectScene(page, 'Scene 50')
  await expect(page.getByTestId('scene-title')).toHaveText('Scene 50')
  await expect(rows(page).first().getByTestId('cue-name')).toHaveText('Look 50.1')
  expect(Date.now() - t0).toBeLessThan(2_000)
  // Virtualised: only the visible rows (plus a margin) are in the page.
  expect(await rows(page).count()).toBeLessThan(60)

  // Keyboard to the bottom and edit the last cue.
  await rows(page).first().click()
  await page.keyboard.press('End')
  const last = rows(page).filter({ has: page.getByTestId('cue-name').getByText('Look 50.499', { exact: true }) })
  await expect(page.locator('[data-testid="cue-row"][data-selected="true"]').getByTestId('cue-name')).toHaveText('Sound 50.500')
  await last.click()
  const t1 = Date.now()
  await typeInto(page.getByTestId('cue-name-input'), 'Final look')
  await expect(rows(page).filter({ has: page.getByText('Final look', { exact: true }) })).toHaveCount(1)
  expect(Date.now() - t1).toBeLessThan(1_500)

  // GO a few times while the list is live; the UI keeps up.
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('Home')
  await row(page, 'Look 50.1').getByTestId('set-standby').click()
  await expect(page.getByTestId('playhead')).toHaveText('50.1 Look 50.1')
  for (let i = 0; i < 3; i++) {
    await page.getByTestId('go').click()
    await page.waitForTimeout(300)
  }
  // These generated cues have no files and empty looks, so they finish at once and report errors;
  // standby still walks down the list.
  await expect(page.getByTestId('engine-error').first()).toBeVisible()
  await expect(page.getByTestId('playhead')).toHaveText('50.10 Look 50.10')
  const t2 = Date.now()
  await selectScene(page, 'Scene 1')
  await selectScene(page, 'Scene 50')
  expect(Date.now() - t2).toBeLessThan(2_000)

  // Standby is brought into view whenever it moves (review item 8): Show mode always follows it.
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('End')
  await row(page, 'Look 50.496').getByTestId('set-standby').click()
  await page.getByTestId('mode-show').click()
  await page.getByTestId('cue-list').evaluate((el) => (el.scrollTop = 0)) // the operator scrolls away
  await expect(page.locator('[data-testid="cue-row"][data-standby="true"]')).toHaveCount(0)
  await page.waitForTimeout(300)
  await page.keyboard.press('Space')
  await expect(page.getByTestId('playhead')).toHaveText('50.499 Final look')
  await expect(page.locator('[data-testid="cue-row"][data-standby="true"]')).toBeInViewport()
})

// ---------------------------------------------------------------------------------------------
// Review fixes

/** Make main reject every show.replace while `__rejectReplace` is true (test-only, main process). */
async function installRejectSwitch(a: ElectronApplication): Promise<void> {
  await a.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const original = handlers.get('show.replace') as Handler
    const g = globalThis as { __rejectReplace?: boolean }
    g.__rejectReplace = false
    handlers.set('show.replace', (event, payload) =>
      g.__rejectReplace
        ? { ok: false, error: 'Invalid payload for show.replace: lighting.outputs.0.portPath: Too small: expected string to have >=1 characters' }
        : original(event, payload),
    )
  })
}
const setReject = (a: ElectronApplication, on: boolean) => a.evaluate((_e, v) => ((globalThis as { __rejectReplace?: boolean }).__rejectReplace = v), on)

test('running cards are drawn again only when what they show changes, and Fade out, Cut and Panic still reach every one', async () => {
  dir = mkdtempSync(join(tmpdir(), 'cue-control-e2e-'))
  const show = createShow('Running')
  const sc = createScene('One')
  // One dimmer on an output that is switched off: nothing leaves the machine.
  show.lighting.outputs = [{ id: 'out', name: 'Off', kind: 'artnet', enabled: false, host: '127.0.0.1', universe: 0, interfaceAddress: null }]
  show.lighting.fixtures = [{ id: 'f1', name: 'Dimmer', kind: 'dmx', outputId: 'out', address: 1, profileId: 'dimmer' }]
  const look = { f1: { intensity: 0.5, color: null, cctK: null } }
  const still = { preWaitMs: 0, fadeInMs: 0, fadeOutMs: 0 }
  const hold = createLightCue({ id: 'hold', number: '1', name: 'Hold', release: { on: 'none' }, look })
  hold.timing = { ...hold.timing, ...still, durationMs: null }
  const timed = createLightCue({ id: 'timed', number: '2', name: 'Timed', start: { trigger: 'with-previous' }, release: { on: 'none' }, look })
  timed.timing = { ...timed.timing, ...still, durationMs: 60_000 }
  const more = Array.from({ length: 6 }, (_, i) => {
    const q = createLightCue({ id: `more-${i}`, number: `${i + 3}`, name: `More ${i}`, start: { trigger: 'with-previous' }, release: { on: 'none' }, look })
    q.timing = { ...q.timing, ...still, durationMs: null }
    return q
  })
  sc.cues = [hold, timed, ...more]
  show.scenes = [sc]
  const file = join(dir, 'running.cueshow')
  writeFileSync(file, JSON.stringify(show))
  const page = await launch(file)

  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('Space')
  await expect(page.getByTestId('running-count')).toHaveText('8 cues')
  await expect(instance(page, 'hold')).toHaveAttribute('data-state', 'running')
  await expect(instance(page, 'hold').locator('.inst-num')).toHaveText('1')
  await expect(instance(page, 'more-5').locator('.inst-num')).toHaveText('8')

  // Over a second of status updates (ten a second): a cue with nothing to count leaves its card
  // untouched; the one counting down keeps its time left moving.
  const changes = await page.evaluate(async () => {
    const count = (id: string) => {
      const el = document.querySelector(`[data-testid="instance"][data-cue-id="${id}"]`) as Element
      const seen = { n: 0 }
      new MutationObserver((list) => (seen.n += list.length)).observe(el, { attributes: true, characterData: true, childList: true, subtree: true })
      return seen
    }
    const hold = count('hold')
    const timed = count('timed')
    await new Promise((r) => setTimeout(r, 1_200))
    return { hold: hold.n, timed: timed.n }
  })
  expect(changes.hold).toBe(0)
  expect(changes.timed).toBeGreaterThan(3)

  // Every card still acts on its own cue, by mouse and by keyboard.
  await instance(page, 'more-3').getByTestId('instance-stop').click()
  await expect(instance(page, 'more-3')).toHaveCount(0)
  await expect(page.getByTestId('running-count')).toHaveText('7 cues')
  await instance(page, 'hold').getByTestId('instance-release').focus()
  await page.keyboard.press('Enter')
  await expect(instance(page, 'hold')).toHaveCount(0)
  await expect(instance(page, 'timed')).toHaveAttribute('data-state', 'running')
  await expect(page.getByTestId('running-count')).toHaveText('6 cues')
  await page.keyboard.press('Shift+Escape')
  await expect(page.getByTestId('instance')).toHaveCount(0)
  await expect(page.getByTestId('running-count')).toHaveText('Nothing running')
})

test('a GO that starts 450 cues at once fills the Running panel a batch at a time, ends with every card, and Panic clears it', async () => {
  dir = mkdtempSync(join(tmpdir(), 'cue-control-e2e-'))
  const show = createShow('Many')
  show.settings.goDebounceMs = 0 // Both GO presses must reach the engine regardless of renderer speed.
  show.lighting.outputs = [{ id: 'out', name: 'Off', kind: 'artnet', enabled: false, host: '127.0.0.1', universe: 0, interfaceAddress: null }]
  show.lighting.fixtures = [{ id: 'f1', name: 'Dimmer', kind: 'dmx', outputId: 'out', address: 1, profileId: 'dimmer' }]
  const sc = createScene('One')
  sc.cues = Array.from({ length: 900 }, (_, i) => {
    const q = createLightCue({ id: `q${i}`, number: `${i + 1}`, name: `Look ${i + 1}`, start: { trigger: i % 450 === 0 ? 'go' : 'with-previous' }, release: { on: 'next-go' }, look: { f1: { intensity: 0.5, color: null, cctK: null } } })
    q.timing = { ...q.timing, preWaitMs: 0, fadeInMs: 0, fadeOutMs: 0, durationMs: null }
    return q
  })
  show.scenes = [sc]
  const file = join(dir, 'many.cueshow')
  writeFileSync(file, JSON.stringify(show))
  const page = await launch(file)

  // Every size the list of cards takes while it fills.
  await page.evaluate(() => {
    const list = document.querySelector('[data-testid="instances"]') as Element
    const sizes: number[] = []
    ;(window as unknown as { cardCounts: number[] }).cardCounts = sizes
    new MutationObserver(() => {
      if (sizes[sizes.length - 1] !== list.childElementCount) sizes.push(list.childElementCount)
    }).observe(list, { childList: true })
  })
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('Space')
  // The count is the truth at once; the cards follow.
  await expect(page.getByTestId('running-count')).toHaveText('450 cues')
  await expect(page.getByTestId('instance')).toHaveCount(450)
  const sizes = await page.evaluate(() => (window as unknown as { cardCounts: number[] }).cardCounts)
  expect(sizes).toEqual([200, 400, 450])
  // In cue order, each with its own number, the last one reachable by keyboard.
  expect(await page.getByTestId('instance').evaluateAll((els) => els.map((e) => e.getAttribute('data-cue-id')).join())).toBe(Array.from({ length: 450 }, (_, i) => `q${i}`).join())
  await expect(instance(page, 'q449').locator('.inst-num')).toHaveText('450')
  // Exchange the entire group in one GO, with no increase in the total running count.
  await page.evaluate(() => { (window as unknown as { cardCounts: number[] }).cardCounts.length = 0 })
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('Space')
  await expect(instance(page, 'q899')).toHaveCount(1)
  expect(await page.evaluate(() => (window as unknown as { cardCounts: number[] }).cardCounts)).toEqual([200, 400, 450])
  await expect(instance(page, 'q449')).toHaveCount(0)
  await instance(page, 'q899').getByTestId('instance-stop').focus()
  await page.keyboard.press('Enter')
  await expect(instance(page, 'q899')).toHaveCount(0)
  await expect(page.getByTestId('running-count')).toHaveText('449 cues')
  await expect(page.getByTestId('instance')).toHaveCount(449)

  await page.keyboard.press('Shift+Escape')
  await expect(page.getByTestId('running-count')).toHaveText('Nothing running')
  await expect(page.getByTestId('instance')).toHaveCount(0)
})

test('a change main rejects pauses GO, fire, standby and Save until it is undone; Fade all still works', async () => {
  const showPath = tempDemo()
  const page = await launch(showPath)
  const a = app as ElectronApplication
  await installRejectSwitch(a)
  const onDisk = readFileSync(showPath, 'utf8')

  await page.getByTestId('go').click()
  await expect(instance(page, 'cue-house-music')).toBeVisible()
  await selectScene(page, 'Pre-show')
  await row(page, 'Logo').click()

  await setReject(a, true)
  await typeInto(page.getByTestId('cue-name-input'), 'Never applied')
  const banner = page.getByTestId('sync-error')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText('nothing you have changed since then has been applied')
  await expect(page.getByTestId('sync-error-field')).toHaveText('Lighting output “Art-Net universe 0”, USB port: must not be empty.')

  // GO (button and Space), fire and Save are refused with a clear message.
  const playheadBefore = await page.getByTestId('playhead').textContent()
  await page.keyboard.press('Space')
  await expect(page.getByTestId('toast-error').filter({ hasText: 'GO was not sent' })).toBeVisible()
  await row(page, 'Never applied').getByTestId('fire').click()
  await page.getByTestId('save').click()
  await expect(page.getByTestId('playhead')).toHaveText(playheadBefore ?? '')
  await expect(page.getByTestId('instance').filter({ hasText: 'Opening' })).toHaveCount(0)
  expect(readFileSync(showPath, 'utf8')).toBe(onDisk)
  await expect(banner).toBeVisible() // persistent

  // Fade all still works.
  await page.keyboard.press('Escape')
  await expect(instance(page, 'cue-house-music')).toHaveAttribute('data-state', 'fading-out')

  // Cancel New and Open without losing the rejected cue edit.
  await sizeControl(1100, 700)
  const confirmation = page.getByTestId('confirm')
  for (const action of ['new-show', 'open']) {
    await page.getByTestId(action).click()
    await expect(confirmation).toContainText('Drop the changes that were not applied?')
    if (action === 'new-show') await page.screenshot({ path: test.info().outputPath('rejected-edit-discard.png') })
    await confirmation.getByRole('button', { name: 'Cancel' }).click()
    await expect(confirmation).toHaveCount(0)
    await expect(row(page, 'Never applied')).toHaveCount(1)
  }

  // Undo back to the last applied version recovers; the next change is accepted.
  await setReject(a, false)
  await page.getByTestId('sync-undo').click()
  await expect(banner).toHaveCount(0)
  await expect(row(page, 'Logo')).toHaveCount(1)
  await typeInto(page.getByTestId('cue-name-input'), 'Logo two')
  await expect(row(page, 'Logo two')).toHaveCount(1)
  await expect(banner).toHaveCount(0)
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-opening-clip')).toBeVisible()
})

test('cues fire once per activation: no row double-click, no double fire, no key repeat', async () => {
  const page = await launch(tempDemo())
  await selectScene(page, 'Act One')

  // Show mode: double-tapping the standby button or double-clicking a row fires nothing.
  await page.getByTestId('mode-show').click()
  await row(page, 'Warm special').getByTestId('set-standby').dblclick()
  await row(page, 'Blackout').dblclick()
  await page.waitForTimeout(500)
  await expect(page.getByTestId('instance')).toHaveCount(0)
  await expect(page.getByTestId('playhead')).toHaveText('12 Warm special')
  await page.getByTestId('mode-edit').click()

  // A cue whose file is missing fails at once and reports one error per fire, so errors count fires.
  await stubPicker(join(dir as string, 'media', 'not-there.ogg'))
  await page.getByTestId('add-audio').click()
  const added = rows(page).filter({ has: page.getByTestId('cue-name').getByText('not-there', { exact: true }) })
  await expect(page.getByTestId('media-length-unknown')).toBeVisible()
  await added.getByTestId('fire').dblclick()
  await expect(page.getByTestId('engine-error')).toHaveCount(1)
  // The missing file is flagged on the row and in the inspector, with its stored path (found by
  // media.check as soon as it was added, before any GO).
  await expect(added.getByTestId('cue-missing-file')).toBeVisible()
  await expect(page.getByTestId('media-missing')).toContainText('media/not-there.ogg')
  await expect(page.getByTestId('media-path')).toHaveText('media/not-there.ogg') // stored relative to the show file
  await page.waitForTimeout(400)
  await expect(page.getByTestId('engine-error')).toHaveCount(1)

  // Held Ctrl+Enter fires once.
  await page.getByTestId('cue-list').focus()
  await page.keyboard.down('Control')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.keyboard.up('Control')
  await expect(page.getByTestId('engine-error')).toHaveCount(2)
  await page.waitForTimeout(400)
  await expect(page.getByTestId('engine-error')).toHaveCount(2)
})

test('keyboard: Enter hands the keyboard back to the show, and Space is GO on every control', async () => {
  const page = await launch(tempDemo())
  await row(page, 'Logo').click()
  await typeInto(page.getByTestId('cue-name-input'), 'Logo card')
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-house-music')).toBeVisible()
  await page.keyboard.press('Shift+Escape')

  // A focused checkbox: Space is GO and the box keeps its value; Enter toggles it.
  await selectScene(page, 'Act One')
  await row(page, 'Door chime').click()
  const enabled = page.getByTestId('cue-enabled')
  await enabled.focus()
  await page.waitForTimeout(300) // the engine ignores a second GO inside its 250 ms debounce
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-opening-clip')).toBeVisible()
  await expect(enabled).toBeChecked()
  await page.keyboard.press('Enter')
  await expect(enabled).not.toBeChecked()
  await page.keyboard.press('Enter')
  await expect(enabled).toBeChecked()
  // Turning the standby cue off moved standby on (the engine's rule); it stays on Warm special.
  await expect(page.getByTestId('playhead')).toHaveText('12 Warm special')

  // A drop-down list and a button: Space is GO, nothing else changes.
  const trigger = page.getByTestId('start-trigger')
  await trigger.focus()
  await page.waitForTimeout(300)
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-warm-special')).toBeVisible()
  await expect(trigger).toHaveValue('go')
  await page.getByTestId('duplicate').focus()
  await page.waitForTimeout(300)
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-blackout')).toBeVisible()
  // Nothing was duplicated (the list itself has followed standby into the next scene).
  await expect(scene(page, 'Act One').getByTestId('scene-count')).toHaveText('5 cues')

  // Esc in an unchanged Notes box reaches Fade all (review item 10); with a change, it cancels it.
  const notes = page.locator('.notes textarea')
  await notes.focus()
  await page.keyboard.press('Escape')
  await expect(instance(page, 'cue-blackout')).toHaveAttribute('data-state', 'fading-out')
  await page.keyboard.press('Shift+Escape')
  await notes.focus()
  await page.keyboard.type('half a thought')
  await page.keyboard.press('Escape')
  await expect(notes).toHaveValue('')
  await expect(notes).toBeFocused()
})

test('Show mode blocks New and Open; Save As keeps undo and selection; standby skips a cue that is off', async () => {
  const showPath = tempDemo()
  const page = await launch(showPath)
  const a = app as ElectronApplication
  await a.evaluate(({ dialog }) => {
    const g = globalThis as { __opens?: number }
    g.__opens = 0
    dialog.showOpenDialog = (() => {
      g.__opens = (g.__opens ?? 0) + 1
      return Promise.resolve({ canceled: true, filePaths: [] })
    })
  })
  await page.getByTestId('mode-show').click()
  await expect(page.getByTestId('new-show')).toBeDisabled()
  await expect(page.getByTestId('open')).toBeDisabled()
  await page.keyboard.press('ControlOrMeta+n')
  await page.keyboard.press('ControlOrMeta+o')
  await page.waitForTimeout(300)
  await expect(page.getByTestId('show-name')).toHaveText('The Lighthouse Keeper (demo)')
  expect(await a.evaluate(() => (globalThis as { __opens?: number }).__opens)).toBe(0)
  await page.getByTestId('mode-edit').click()

  // Save As into another folder: media paths are rewritten, undo and selection survive.
  const target = join(dir as string, 'elsewhere', 'copy.cueshow')
  mkdirSync(join(dir as string, 'elsewhere'))
  await a.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: path }))
  }, target)
  await row(page, 'House music').click()
  await typeInto(page.getByTestId('cue-name-input'), 'House tune')
  await page.keyboard.press('ControlOrMeta+Shift+s')
  await expect(page.getByTestId('toast-info').filter({ hasText: 'Saved' })).toBeVisible()
  const saved = JSON.parse(readFileSync(target, 'utf8')) as { scenes: Array<{ cues: Array<{ name: string; media?: { path: string } }> }> }
  // Outside the new show's folder, main stores the media path absolute (DESIGN.md 3).
  expect(saved.scenes[0]?.cues[0]?.media?.path).toBe(join(dir as string, 'media', 'tone.ogg'))
  await expect(page.getByTestId('undo')).toBeEnabled()
  await expect(page.getByTestId('inspector')).toHaveAttribute('data-cue-id', 'cue-house-music')
  await page.getByTestId('undo').click()
  await expect(row(page, 'House music')).toHaveCount(1)
  await expect(page.getByTestId('media-file')).toContainText('tone.ogg')

  // Standby on a cue that is off: the panel shows what GO really runs, and GO runs it.
  // (Turning the standby cue off moves standby on; setting standby onto a cue that is off is how
  // standby comes to sit on one.)
  await selectScene(page, 'Act One')
  await row(page, 'Door chime').click()
  await page.getByTestId('cue-enabled').uncheck()
  await row(page, 'Door chime').getByTestId('set-standby').click()
  await expect(page.getByTestId('standby-skipped')).toContainText('“11 Door chime” is off')
  await expect(page.getByTestId('playhead')).toHaveText('12 Warm special')
  await page.getByTestId('go').click()
  await expect(instance(page, 'cue-warm-special')).toBeVisible()
  await expect(instance(page, 'cue-door-chime')).toHaveCount(0)
})

test('a crashing panel is contained: GO, Fade all and Panic keep working, and the panel reloads', async () => {
  const page = await launch(tempDemo())
  for (const id of ['list', 'inspector', 'sidebar', 'running']) {
    await page.evaluate((panel) => window.dispatchEvent(new CustomEvent('cue-control:test-crash', { detail: panel })), id)
    await expect(page.getByTestId(`panel-crash-${id}`)).toBeVisible()
  }
  await page.keyboard.press('Space')
  await expect(page.getByTestId('playhead')).toHaveText('10 Opening clip')
  await page.keyboard.press('Shift+Escape')
  // A crashed panel's state never leaks into the panel that takes its place in the other mode.
  await page.getByTestId('mode-show').click()
  await expect(page.getByTestId('panel-crash-running')).toHaveCount(0)
  await expect(page.getByTestId('running-count')).toBeVisible()
  await page.getByTestId('mode-edit').click()
  for (const id of ['list', 'inspector', 'sidebar', 'running']) {
    const reload = page.getByTestId(`panel-reload-${id}`)
    if ((await reload.count()) > 0) await reload.click()
  }
  await expect(rows(page).first()).toBeVisible()
  await expect(page.getByTestId('scene')).toHaveCount(3)
  await expect(page.getByTestId('running-count')).toBeVisible()
  // Setup and the monitor too.
  await page.getByTestId('open-monitor').click()
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cue-control:test-crash', { detail: 'monitor' })))
  await expect(page.getByTestId('panel-crash-monitor')).toBeVisible()
  await page.waitForTimeout(300) // past the engine's GO debounce
  await page.getByTestId('go').click()
  await expect(page.getByTestId('playhead')).toHaveText('11 Door chime')
})

test('layout and wording at 1100x700: no sideways inspector, labelled scene colours, held pictures, one-step drag undo', async () => {
  const page = await launch(tempDemo())
  await sizeControl(1100, 700)
  await selectScene(page, 'Act One')
  await expect(page.getByTestId('scene-tools')).toContainText('Selected scene')
  await expect(page.getByTestId('scene-tools')).toContainText('Act One')
  await expect(page.getByTestId('scene-swatches').locator('button').first()).toHaveAttribute('aria-label', 'No colour for Act One')

  for (const name of ['Opening clip', 'Opening look', 'Door chime']) {
    await row(page, name).click()
    await expect(page.getByTestId('inspector')).toBeVisible()
    const sideways = await page.evaluate(() => {
      const box = document.querySelector('.inspector') as HTMLElement
      return box.scrollWidth - box.clientWidth
    })
    expect(sideways, name).toBeLessThanOrEqual(0)
  }

  // A drag of an envelope corner is one undo step, however slowly it is dragged.
  await row(page, 'Door chime').click()
  const handle = page.getByTestId('env-handle-fadein')
  const start = await handle.getAttribute('aria-valuenow')
  const box = (await handle.boundingBox()) as { x: number; y: number; width: number; height: number }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  for (let i = 1; i <= 4; i++) {
    await page.mouse.move(box.x + box.width / 2 + i * 12, box.y + box.height / 2, { steps: 3 })
    await page.waitForTimeout(400)
  }
  await page.mouse.up()
  expect(Number(await handle.getAttribute('aria-valuenow'))).toBeGreaterThan(Number(start))
  await page.getByTestId('undo').click()
  await expect(handle).toHaveAttribute('aria-valuenow', start ?? '0')

  // A background picture being taken over reads "Held under the new picture".
  await row(page, 'Opening clip').click()
  await typeInto(page.getByTestId('timing-fadeout'), '1.5')
  await page.keyboard.press('ControlOrMeta+d')
  await typeInto(page.getByTestId('timing-fadein'), '3')
  const copyId = (await page.getByTestId('inspector').getAttribute('data-cue-id')) as string
  await row(page, 'Opening clip').first().getByTestId('fire').click()
  await page.waitForTimeout(300)
  await page.locator(`[data-testid="cue-row"][data-cue-id="${copyId}"]`).getByTestId('fire').click()
  const held = instance(page, 'cue-opening-clip')
  const fade = held.getByTestId('instance-release')
  await expect(held.getByTestId('instance-state')).toHaveText('Held under the new picture')
  await expect(held.getByTestId('remaining')).toHaveText('goes once the new picture is fully in')
  await expect(fade).toBeEnabled()
  await page.screenshot({ path: join(root, 'test-results/held-picture-release.png') })
  await fade.click()
  await expect(held.getByTestId('instance-state')).toHaveText('Fading out')
  await expect(fade).toBeDisabled()
  await expect(held).toHaveCount(0)
})

// ---------------------------------------------------------------------------------------------
// Integration with the lighting backend (src/main/lighting, src/renderer/control/ble)

test('lighting: adapters, health, Test and Identify, patch problems, the monitor and the Bluetooth panel', async () => {
  const page = await launch(tempDemo())
  const pageErrors: string[] = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  // Setup: network adapters (Automatic first, the loopback adapter listed), health "Working", Test.
  await page.getByTestId('open-setup').click()
  const adapter = page.getByTestId('network-adapter')
  await expect(adapter).toBeEnabled()
  await expect(adapter.locator('option').first()).toHaveText(/^Automatic/)
  await expect(adapter.locator('option', { hasText: '127.0.0.1' })).toHaveCount(1)
  await expect(page.getByTestId('output-health')).toHaveText('Sending', { timeout: 10_000 })
  await expect(page.getByTestId('output-health')).toHaveAttribute('data-state', 'ok')
  await page.getByTestId('test-output').click()
  await expect(page.getByTestId('test-result')).toHaveText('Test passed: a frame left this computer (nothing confirms a receiver got it).')
  // Sending from the loopback adapter keeps it working.
  await adapter.selectOption({ value: '127.0.0.1' })
  await expect(page.getByTestId('sync-error')).toHaveCount(0)
  await expect(page.getByTestId('output-health')).toHaveText('Sending', { timeout: 10_000 })
  // The Sending switch (item 3): off means nothing goes out, and the line says where it would send.
  await expect(page.getByTestId('output-sending-note')).toHaveText('Sending to the device at 127.0.0.1, Art-Net universe 0.')
  await page.getByTestId('output-enabled').uncheck()
  await expect(page.getByTestId('output-health')).toHaveText('Off: nothing is sent')
  await expect(page.getByTestId('output-sending-note')).toHaveText('Nothing is sent until this is on. Then it sends to the device at 127.0.0.1, Art-Net universe 0.')
  await page.getByTestId('test-output').click()
  await expect(page.getByTestId('test-result')).toHaveText('Test failed: This output is switched off. Switch it on to test it.')
  await page.getByTestId('output-enabled').check()
  await expect(page.getByTestId('output-health')).toHaveText('Sending', { timeout: 10_000 })

  // Fixtures: Identify completes; a deliberate overlap shows once on each fixture, by name.
  await page.getByTestId('setup-tab-fixtures').click()
  await page.locator('[data-fixture-id="fx-back"]').getByTestId('identify').click()
  await expect(page.locator('[data-fixture-id="fx-back"]').getByTestId('identify-result')).toHaveText(
    'Identify requested. Sent to output "Art-Net universe 0": flash at full for 3 s. Nothing confirms that the light received it.',
  )
  const address = page.locator('[data-fixture-id="fx-front-r"]').getByTestId('fixture-address')
  await address.fill('1')
  await address.press('Enter')
  // The backend reports the overlap on both fixtures, by name; each row shows it once.
  await expect(page.locator('[data-fixture-id="fx-front-r"]').getByTestId('patch-problem')).toHaveCount(1)
  await expect(page.locator('[data-fixture-id="fx-front-r"]').getByTestId('patch-problem')).toContainText('Front wash L')
  await expect(page.locator('[data-fixture-id="fx-front-l"]').getByTestId('patch-problem')).toHaveCount(1)
  await expect(page.locator('[data-fixture-id="fx-front-l"]').getByTestId('patch-problem')).toContainText('Front wash R')

  // The Bluetooth fixture renders the real panel; with no device it says so plainly.
  const ble = page.locator('[data-testid="fixture"][data-fixture-id="fx-key"]')
  await expect(ble.getByTestId('ble-panel')).toBeVisible()
  await expect(ble.getByTestId('ble-connection')).toHaveText('Not connected')
  // What the panel says depends on the machine: CI's Linux and Windows machines have no Bluetooth
  // adapter, the macOS ones report one. Ask the page the same question the bridge asks.
  const btAdapter = await page.evaluate(async () => {
    const bt = (navigator as Navigator & { bluetooth?: { getAvailability?: () => Promise<boolean> } }).bluetooth
    return bt?.getAvailability ? await bt.getAvailability() : null
  })
  if (btAdapter === true) {
    // An adapter: no availability warning, and choosing a device is offered.
    await expect(ble.getByRole('button', { name: 'Choose device…' })).toBeEnabled()
    await expect(ble.getByTestId('ble-availability')).toHaveCount(0)
  } else {
    await expect(ble.getByTestId('ble-availability')).toHaveText(btAdapter === false ? 'No Bluetooth adapter available on this computer.' : 'Web Bluetooth is not available in this window.')
    await expect(ble.getByRole('button', { name: 'Choose device…' })).toHaveCount(btAdapter === false ? 1 : 0)
  }
  await expect(ble.getByTestId('ble-panel')).toContainText('Unverified against real lights')
  await ble.getByTestId('ble-model').selectOption('RGB660 PRO')
  await expect(ble.getByTestId('ble-model')).toHaveValue('RGB660 PRO')
  await page.getByTestId('undo').evaluate((b: HTMLButtonElement) => b.click())
  await expect(ble.getByTestId('ble-model')).toHaveValue('__auto')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('setup')).toHaveCount(0)

  // Monitor: a fixture's swatch follows a light cue and goes dark after Panic.
  await page.getByTestId('open-monitor').click()
  await expect(page.getByTestId('monitor-health')).toHaveText('Sending')
  const cyc = page.locator('[data-testid="monitor-fixture"][data-fixture-id="fx-cyc"]')
  await expect(cyc).toHaveAttribute('data-intensity', '0.000')
  await expect(page.locator('[data-testid="monitor-fixture"][data-fixture-id="fx-key"]').getByTestId('monitor-ble')).toContainText('Bluetooth: not connected')
  await selectScene(page, 'Pre-show')
  await row(page, 'Pre-show wash').getByTestId('fire').click()
  await expect.poll(async () => Number(await cyc.getAttribute('data-intensity')), { timeout: 5_000 }).toBeGreaterThan(0.5)
  await page.keyboard.press('Shift+Escape')
  await expect(cyc).toHaveAttribute('data-intensity', '0.000', { timeout: 3_000 })

  // A switched-off output: the monitor shows its values as not being sent.
  await page.getByTestId('monitor').getByTestId('dialog-close').click()
  await page.getByTestId('open-setup').click()
  await page.getByTestId('setup-tab-outputs').click()
  await page.getByTestId('output-enabled').uncheck()
  await page.keyboard.press('Escape')
  await page.getByTestId('open-monitor').click()
  await expect(page.getByTestId('monitor-health')).toHaveText('Off: nothing is sent')
  await expect(page.getByTestId('monitor-not-sent')).toBeVisible()
  expect(pageErrors).toEqual([])
})

test('closing right after an edit: main collects the pending edit before asking Save / Don’t Save', async () => {
  const page = await launch(tempDemo())
  const a = app as ElectronApplication
  await a.evaluate(({ dialog }) => {
    const g = globalThis as { __asked?: string[] }
    g.__asked = []
    // Cancel, so the window stays open for the assertions.
    dialog.showMessageBox = ((...args: unknown[]) => {
      const opts = args.find((x): x is { message: string } => typeof x === 'object' && x !== null && 'message' in x)
      g.__asked?.push(opts?.message ?? '')
      return Promise.resolve({ response: 2, checkboxChecked: false })
    })
  })
  // Main's own record of what the control window holds (show.pending), seen right after main's handler.
  await a.evaluate(({ ipcMain }) => {
    ipcMain.on('show.pending', (_e, state: { pending: boolean }) => {
      if (state.pending) (globalThis as { __pending?: boolean }).__pending = true
    })
  })
  await row(page, 'House music').click()
  // A fader nudge is debounced: hold the key down so nothing has flushed it yet, then close as soon
  // as main knows an edit is pending (on a slow machine the close could otherwise overtake that message).
  await page.getByTestId('volume-fader').focus()
  await page.keyboard.down('ArrowLeft')
  await expect.poll(() => a.evaluate(() => (globalThis as { __pending?: boolean }).__pending === true), { timeout: 5_000 }).toBe(true)
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await expect.poll(() => a.evaluate(() => (globalThis as { __asked?: string[] }).__asked ?? [])).toEqual(['Save changes to "The Lighthouse Keeper (demo)"?'])
  await page.keyboard.up('ArrowLeft')
  expect(await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL().includes('/renderer/control/') && !w.isDestroyed()))).toBe(true)
  await expect(page.getByTestId('toast-info').filter({ hasText: 'Close again' })).toHaveCount(0)
})

// ---------------------------------------------------------------------------------------------
// Final review round

const controlWindow = (a: ElectronApplication) =>
  a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.webContents.getURL().includes('/renderer/control/')))

async function countMessageBoxes(a: ElectronApplication, response: number): Promise<void> {
  await a.evaluate(({ dialog }, r) => {
    const g = globalThis as { __boxes?: string[] }
    g.__boxes = []
    dialog.showMessageBox = ((...args: unknown[]) => {
      const opts = args.find((x): x is { message: string } => typeof x === 'object' && x !== null && 'message' in x)
      g.__boxes?.push(opts?.message ?? '')
      return Promise.resolve({ response: r, checkboxChecked: false })
    })
  }, response)
}
const boxes = (a: ElectronApplication) => a.evaluate(() => (globalThis as { __boxes?: string[] }).__boxes ?? [])

test('every fire button fires once per press and gives the keyboard back (item 2)', async () => {
  const page = await launch(tempDemo())
  await selectScene(page, 'Act One')
  // A cue whose file is missing fails at once with one error per fire: errors count fires.
  await stubPicker(join(dir as string, 'media', 'absent.ogg'))
  await page.getByTestId('add-audio').click()
  await expect(page.getByTestId('inspector-fire')).toHaveText('Fire + followers')
  await page.getByTestId('inspector-fire').dblclick()
  await expect(page.getByTestId('engine-error')).toHaveCount(1)
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
  await page.keyboard.press('Enter') // focus was given back: Enter fires nothing
  await page.waitForTimeout(400)
  await expect(page.getByTestId('engine-error')).toHaveCount(1)
  // The look editor's Fire button uses the same activation guard.
  await row(page, 'Warm special').click()
  await page.getByTestId('look-try').dblclick()
  await expect(instance(page, 'cue-warm-special')).toHaveCount(1)
  const first = await instance(page, 'cue-warm-special').getAttribute('data-instance-id')
  await page.waitForTimeout(400)
  expect(await instance(page, 'cue-warm-special').getAttribute('data-instance-id')).toBe(first) // not restarted
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
})

test('closing with a half-typed cue name: it is committed and offered for saving (item 4); a clean close asks nothing (item 9)', async () => {
  const showPath = tempDemo()
  let page = await launch(showPath)
  const a = app as ElectronApplication
  await countMessageBoxes(a, 0) // "Save"
  await row(page, 'House music').click()
  await page.getByTestId('cue-name-input').fill('House tune, typed but not entered')
  const exited = new Promise<void>((done) => a.process().once('exit', () => done()))
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await exited
  app = undefined
  expect(readFileSync(showPath, 'utf8')).toContain('House tune, typed but not entered')

  // Reopen: nothing pending and nothing unsaved, so closing asks nothing.
  page = await launch(showPath)
  const b = app as unknown as ElectronApplication
  await countMessageBoxes(b, 2)
  await expect(page.getByTestId('unsaved')).toHaveCount(0)
  const gone = new Promise<void>((done) => b.process().once('exit', () => done()))
  await b.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await gone
  app = undefined
})

test('closing while the window is too busy to confirm a half-typed edit asks instead of dropping it', async () => {
  const showPath = tempDemo()
  const page = await launch(showPath)
  const a = app as ElectronApplication
  await countMessageBoxes(a, 1) // Cancel for "Close without ...?"; Don't Save for "Save changes ...?"
  await row(page, 'House music').click()
  await page.getByTestId('cue-name-input').fill('Typed while the window was busy')
  const mainShow = () => page.evaluate(() => (window as unknown as { cue: { invoke(c: 'show.get'): Promise<{ show: unknown; dirty: boolean }> } }).cue.invoke('show.get'))
  expect((await mainShow()).dirty).toBe(false)
  // The window stops answering for longer than main waits for it (1 s), then recovers.
  void page.evaluate(() => {
    const until = Date.now() + 3_000
    while (Date.now() < until) {
      // busy
    }
  }).catch(() => undefined)
  await new Promise((r) => setTimeout(r, 300))
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await expect.poll(() => boxes(a), { timeout: 5_000 }).toEqual(['Close without the changes that were never applied?'])
  expect(await controlWindow(a)).toBe(true) // Cancel: still open, the saved show on disk untouched
  expect(readFileSync(showPath, 'utf8')).not.toContain('Typed while the window was busy')

  // Once it answers again the edit arrives after all, and the next close offers to save it.
  await expect.poll(async () => JSON.stringify((await mainShow()).show), { timeout: 10_000 }).toContain('Typed while the window was busy')
  const exited = new Promise<void>((done) => a.process().once('exit', () => done()))
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await exited
  app = undefined
  expect(readFileSync(showPath, 'utf8')).not.toContain('Typed while the window was busy') // Don't Save
})

test('a rejected and unsaved show asks one question when closing (item 9)', async () => {
  const page = await launch(tempDemo())
  const a = app as ElectronApplication
  await installRejectSwitch(a)
  await row(page, 'Logo').click()
  await typeInto(page.getByTestId('cue-name-input'), 'Applied')
  await expect(page.getByTestId('unsaved')).toBeVisible()
  await setReject(a, true)
  await typeInto(page.getByTestId('cue-name-input'), 'Rejected')
  await expect(page.getByTestId('sync-error')).toBeVisible()
  await countMessageBoxes(a, 2) // Cancel
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await expect.poll(() => boxes(a)).toHaveLength(1)
  await page.waitForTimeout(500)
  expect(await boxes(a)).toEqual(['Save changes to "The Lighthouse Keeper (demo)"?'])
  expect(await controlWindow(a)).toBe(true)
})

test('while cues run, File > New Show and closing ask the running-show question; with refused, unsaved edits it is still one question', async () => {
  const showPath = tempDemo()
  // House music loops here, so it is still running however long the steps below take.
  const looped = JSON.parse(readFileSync(showPath, 'utf8')) as { scenes: Array<{ cues: Array<{ id: string; loop?: boolean }> }> }
  for (const sc of looped.scenes) for (const q of sc.cues) if (q.id === 'cue-house-music') q.loop = true
  writeFileSync(showPath, JSON.stringify(looped, null, 2))
  const before = readFileSync(showPath, 'utf8')
  const page = await launch(showPath)
  const a = app as ElectronApplication
  // Every box answers with the button named here, or Cancel (its cancelId) when none is named.
  const answerWith = (label: string | null) =>
    a.evaluate(({ dialog }, l) => {
      const g = globalThis as { __boxes?: string[] }
      g.__boxes = []
      dialog.showMessageBox = ((...args: unknown[]) => {
        const opts = args.find((x): x is { message: string; buttons?: string[]; cancelId?: number } => typeof x === 'object' && x !== null && 'message' in x)
        g.__boxes?.push(opts?.message ?? '')
        const i = l === null ? -1 : (opts?.buttons ?? []).indexOf(l)
        return Promise.resolve({ response: i >= 0 ? i : (opts?.cancelId ?? 0), checkboxChecked: false })
      })
    }, label)
  await page.getByTestId('go').click()
  await expect(instance(page, 'cue-house-music')).toHaveAttribute('data-state', 'running')

  // The application menu's New goes through the same guard as everything else.
  await answerWith(null)
  await a.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu()?.items.find((i) => i.label === 'File')
    file?.submenu?.items.find((i) => i.label === 'New Show')?.click()
  })
  await expect.poll(() => boxes(a)).toEqual(['A show is running. Stop it and open a new show?'])
  await expect(page.getByTestId('show-name')).toContainText('The Lighthouse Keeper (demo)')
  await expect(instance(page, 'cue-house-music')).toHaveCount(1)

  // Running, unsaved and with a refused edit: closing asks ONE question; Cancel keeps it all running.
  await installRejectSwitch(a)
  await selectScene(page, 'Pre-show') // GO moved the view on with the playhead
  await row(page, 'Logo').click()
  await typeInto(page.getByTestId('cue-name-input'), 'Applied')
  await expect(page.getByTestId('unsaved')).toBeVisible()
  await setReject(a, true)
  await typeInto(page.getByTestId('cue-name-input'), 'Rejected')
  await expect(page.getByTestId('sync-error')).toBeVisible()
  await answerWith(null)
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await expect.poll(() => boxes(a)).toHaveLength(1)
  await page.waitForTimeout(500)
  expect(await boxes(a)).toEqual(['A show is running. Stop it and close Cue Control?'])
  expect(await controlWindow(a)).toBe(true)
  await expect(instance(page, 'cue-house-music')).toHaveCount(1)

  // "Stop and Close Without Saving": the app quits and the file is as it was.
  await answerWith('Stop and Close Without Saving')
  const exited = new Promise<void>((done) => a.process().once('exit', () => done()))
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.close())
  await exited
  app = undefined
  expect(readFileSync(showPath, 'utf8')).toBe(before)
})

/** A copy of the demo whose House music was stored without its length (as an old, failed probe left it). */
function demoWithUnknownLength(): string {
  const file = tempDemo()
  const show = JSON.parse(readFileSync(file, 'utf8')) as { scenes: Array<{ cues: Array<{ id: string; media?: { durationMs: number | null } }> }> }
  for (const sc of show.scenes) for (const q of sc.cues) if (q.id === 'cue-house-music' && q.media) q.media.durationMs = null
  writeFileSync(file, JSON.stringify(show, null, 2))
  return file
}

test('"Read length again" reads an unknown length through media.reprobe, as one undo step', async () => {
  const page = await launch(demoWithUnknownLength())
  await row(page, 'House music').click()
  await expect(page.getByTestId('media-length-unknown')).toBeVisible()
  await expect(page.getByTestId('media-file')).toContainText('Audio, length unknown')
  await page.getByTestId('audio-section').screenshot({ path: join(root, 'artifacts', 'control-media-reprobe.png') })
  await page.getByTestId('reprobe').click()
  // The file is read again by main (from the loaded show); the length comes back and the offer goes.
  await expect(page.getByTestId('media-file')).toContainText('Audio, 3.01 s', { timeout: 20_000 })
  await expect(page.getByTestId('reprobe')).toHaveCount(0)
  await expect(page.getByTestId('media-busy')).toHaveCount(0)
  await expect(page.getByTestId('unsaved')).toBeVisible()
  // One undo step: undo brings back the unknown length (and the offer).
  await page.getByTestId('undo').click()
  await expect(page.getByTestId('media-file')).toContainText('Audio, length unknown')
  await expect(page.getByTestId('reprobe')).toBeVisible()
})

test('a pick waiting on main shows "Reading the file…", ignores a second press, and GO still works', async () => {
  const page = await launch(tempDemo())
  const a = app as ElectronApplication
  // The open dialog stays open until the test answers it, as a slow pick (dialog + up to 16 s probe) would.
  await a.evaluate(({ dialog }) => {
    const g = globalThis as { __picks?: number; __answer?: (p: string) => void }
    g.__picks = 0
    dialog.showOpenDialog = (() => {
      g.__picks = (g.__picks ?? 0) + 1
      return new Promise((resolve) => {
        g.__answer = (p: string) => resolve({ canceled: false, filePaths: [p] })
      })
    })
  })
  const picks = () => a.evaluate(() => (globalThis as { __picks?: number }).__picks ?? 0)
  await row(page, 'House music').click()
  await page.getByTestId('choose-file').click()
  await expect(page.getByTestId('choose-file')).toHaveText('Reading the file…')
  await expect(page.getByTestId('choose-file')).toBeDisabled()
  await page.getByTestId('audio-section').screenshot({ path: join(root, 'artifacts', 'control-media-busy.png') })
  // A second press does nothing while the first is out (the controller also ignores it; see
  // tests/unit/control/mediaBusy.test.ts).
  await page.getByTestId('choose-file').click({ force: true })
  await page.waitForTimeout(300)
  expect(await picks()).toBe(1)
  // The rest of the window works: GO runs the standby step.
  await page.getByTestId('go').click()
  await expect(instance(page, 'cue-house-music')).toHaveAttribute('data-state', 'running')
  await expect(page.getByTestId('scene-title')).toHaveText('Act One')
  await selectScene(page, 'Pre-show')
  await row(page, 'House music').click()
  // The pick settles: the file is taken, the control works again.
  await a.evaluate((_e, p) => (globalThis as { __answer?: (p: string) => void }).__answer?.(p), join(dir as string, 'media', 'tone.ogg'))
  await expect(page.getByTestId('media-busy')).toHaveCount(0, { timeout: 20_000 })
  await expect(page.getByTestId('choose-file')).toBeEnabled()
  await expect(page.getByTestId('media-file')).toContainText('Audio, 3.01 s')
  expect(await picks()).toBe(1)
})

test('keyboard inside Setup: Space never presses a button, Enter does (item 5); Esc over the monitor still fades all (item 6)', async () => {
  const page = await launch(tempDemo())
  await page.getByTestId('open-setup').click()
  const addArtnet = page.getByTestId('add-artnet')
  await addArtnet.focus()
  await page.keyboard.press('Space')
  await page.waitForTimeout(200)
  await expect(page.getByTestId('dmx-output')).toHaveCount(1)
  await addArtnet.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('dmx-output')).toHaveCount(2)
  // The port chooser: Enter commits the typed port and hands the keyboard back; the list keeps it (item 11).
  await page.getByTestId('add-enttec').click()
  await page.getByTestId('port-input').fill('/dev/ttyTYPED7')
  await page.getByTestId('port-input').press('Enter')
  expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? 'none')).not.toBe('port-input')
  await expect(page.getByTestId('port-chooser').locator('select')).toHaveValue('/dev/ttyTYPED7')
  await page.getByTestId('port-confirm').click()
  await expect(page.getByTestId('dmx-output')).toHaveCount(3)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('setup')).toHaveCount(0)

  // The floating monitor never takes Esc: with focus inside it, Esc fades everything out.
  await page.keyboard.press('Space')
  await expect(instance(page, 'cue-house-music')).toBeVisible()
  await page.getByTestId('open-monitor').click()
  await page.getByTestId('monitor').locator('h3').first().click()
  await page.keyboard.press('Escape')
  await expect(instance(page, 'cue-house-music')).toHaveAttribute('data-state', 'fading-out')
  await expect(page.getByTestId('monitor')).toBeVisible()
})

test('the application menu: no reload in production, File and Edit run the app’s own actions (item 7)', async () => {
  const page = await launch(tempDemo())
  const a = app as ElectronApplication
  const labels = await a.evaluate(({ Menu }) => {
    const out: string[] = []
    const walk = (items: Electron.MenuItem[]) => {
      for (const i of items) {
        out.push(`${i.label}|${i.role ?? ''}`)
        if (i.submenu) walk(i.submenu.items)
      }
    }
    walk(Menu.getApplicationMenu()?.items ?? [])
    return out
  })
  expect(labels.some((l) => /reload|devtools/i.test(l))).toBe(false)
  expect(labels).toEqual(expect.arrayContaining(['New Show|', 'Open…|', 'Save|', 'Save As…|', 'Undo|', 'Redo|']))
  // Ctrl+R does not reload the operator window.
  await page.evaluate(() => ((window as unknown as { __marker: number }).__marker = 42))
  await page.keyboard.press('ControlOrMeta+r')
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(42)
  // Edit > Undo from the menu undoes the app's last edit (not text in a field).
  await row(page, 'Logo').click()
  await typeInto(page.getByTestId('cue-name-input'), 'Logo two')
  await expect(row(page, 'Logo two')).toHaveCount(1)
  const click = (label: string) =>
    a.evaluate(({ Menu }, l) => {
      const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
        for (const i of items) {
          if (i.label === l) return i
          const inner = i.submenu ? find(i.submenu.items) : undefined
          if (inner) return inner
        }
        return undefined
      }
      find(Menu.getApplicationMenu()?.items ?? [])?.click()
    }, label)
  await click('Undo')
  await expect(row(page, 'Logo')).toHaveCount(1)
  // File > Save runs the app's Save.
  await click('Save')
  await expect(page.getByTestId('toast-info').filter({ hasText: 'Saved' })).toBeVisible()
  // In Show mode the menu's New is refused like the button.
  await page.getByTestId('mode-show').click()
  await click('New Show')
  await expect(page.getByTestId('toast-info').filter({ hasText: 'Show mode is on' })).toBeVisible()
  await expect(page.getByTestId('show-name')).toHaveText('The Lighthouse Keeper (demo)')
})

test('the Edit menu uses the cue clipboard or system clipboard according to focus', async () => {
  const page = await launch(tempDemo())
  const a = app as ElectronApplication
  const clickEdit = (label: string) => a.evaluate(({ Menu }, name) => {
    const item = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Edit')?.submenu?.items.find((i) => i.label === name)
    if (!item) throw new Error(`Edit menu lacks ${name}`)
    const click = item.click as () => void
    click.call(item)
  }, label)

  await row(page, 'Logo').click()
  await clickEdit('Copy')
  await clickEdit('Paste')
  await expect(row(page, 'Logo')).toHaveCount(2)
  await clickEdit('Cut')
  await expect(row(page, 'Logo')).toHaveCount(1)
  await clickEdit('Paste')
  await expect(row(page, 'Logo')).toHaveCount(2)
  await clickEdit('Select All')
  await expect(rows(page).and(page.locator('[aria-selected="true"]'))).toHaveCount(await rows(page).count())

  await row(page, 'Logo').first().click()
  const name = page.getByTestId('cue-name-input')
  const text = 'Native clipboard test'
  await name.fill(text)
  await name.press('End')
  await clickEdit('Select All')
  await expect.poll(() => name.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, text.length])
  await clickEdit('Copy')
  await expect.poll(() => a.evaluate(async ({ clipboard }, expected) => await clipboard.readText() === expected, text)).toBe(true)
  await clickEdit('Cut')
  await expect(name).toHaveValue('')
  await clickEdit('Paste')
  await expect(name).toHaveValue(text)
  await name.press('ControlOrMeta+a')
  await name.press('ControlOrMeta+x')
  await expect(name).toHaveValue('')
  await name.press('ControlOrMeta+v')
  await expect(name).toHaveValue(text)
  await expect(rows(page).and(page.locator('[aria-selected="true"]'))).toHaveCount(1)
})

test('a missing media file is flagged before any GO: row, inspector, scene and standby (item 12)', async () => {
  const showPath = tempDemo()
  rmSync(join(dir as string, 'media', 'tone.ogg'))
  const page = await launch(showPath)
  await expect(row(page, 'House music').getByTestId('cue-missing-file')).toBeVisible()
  await expect(scene(page, 'Pre-show').getByTestId('scene-missing')).toHaveText('1 missing')
  await expect(scene(page, 'Act One').getByTestId('scene-missing')).toHaveText('1 missing')
  await expect(page.getByTestId('standby-missing')).toContainText('1 House music')
  await row(page, 'House music').click()
  await expect(page.getByTestId('media-missing')).toContainText('media/tone.ogg')
  expect((await page.evaluate(() => (window as unknown as { cue: { invoke(c: string): Promise<{ errors: unknown[] }> } }).cue.invoke('transport.status'))).errors).toEqual([])
  // Putting the file back clears the flags when the window is focused again.
  cpSync(join(root, 'examples', 'media', 'tone.ogg'), join(dir as string, 'media', 'tone.ogg'))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByTestId('cue-missing-file')).toHaveCount(0)
  await expect(page.getByTestId('standby-missing')).toHaveCount(0)
})

test('at 1100x700 the Live column never cuts a word (item 14)', async () => {
  const page = await launch(tempDemo())
  await sizeControl(1100, 700)
  await selectScene(page, 'Act One')
  await page.keyboard.press('Space') // pre-show
  await page.waitForTimeout(300)
  await page.keyboard.press('Space') // Opening clip + look
  await expect(instance(page, 'cue-opening-clip')).toHaveAttribute('data-state', 'running')
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-testid="row-live"][data-state="fading-out"]').first()).toBeVisible()
  const clipped = await page.evaluate(() =>
    [...document.querySelectorAll('.live-top')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
  )
  expect(clipped).toEqual([])
})

test('scene badges wrap instead of being cut at 1100x700 (item 14)', async () => {
  const showPath = tempDemo()
  rmSync(join(dir as string, 'media', 'tone.ogg'))
  const page = await launch(showPath)
  await sizeControl(1100, 700)
  await expect(scene(page, 'Pre-show').getByTestId('scene-missing')).toBeVisible()
  const cut = await page.evaluate(() =>
    [...document.querySelectorAll('.scene-meta .badge, .problem-badge')].filter((el) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > (el.closest('.scene-item, .cue-row') as HTMLElement).getBoundingClientRect().right + 1).map((el) => el.textContent),
  )
  expect(cut).toEqual([])
})

test('pasting a copied audio cue after Save As keeps its media file and insertion point', async () => {
  const page = await launch(tempDemo())
  const a = app as ElectronApplication
  await row(page, 'House music').click()
  await page.keyboard.press('ControlOrMeta+c')
  await expect(page.getByTestId('toast-info').filter({ hasText: 'Copied a cue' })).toBeVisible()

  const folder = join(dir as string, 'elsewhere')
  mkdirSync(folder)
  const target = join(folder, 'copy.cueshow')
  await a.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
  }, target)
  await page.keyboard.press('ControlOrMeta+Shift+s')
  await expect(page.getByTestId('toast-info').filter({ hasText: 'Saved' })).toBeVisible()
  const original = join(dir as string, 'media', 'tone.ogg')
  await expect(page.getByTestId('media-path')).toHaveText(original)
  await a.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const channel = 'show.mapMediaPaths'
    const mapPaths = handlers.get(channel) as Handler
    const pending = globalThis as { resumePaste?: () => void }
    handlers.set(channel, async (event, payload) => {
      await new Promise<void>((resolve) => { pending.resumePaste = resolve })
      handlers.set(channel, mapPaths)
      return mapPaths(event, payload)
    })
  })
  await row(page, 'Pre-show wash').click()
  await page.keyboard.press('ControlOrMeta+v')
  await expect.poll(() => a.evaluate(() => typeof (globalThis as { resumePaste?: unknown }).resumePaste)).toBe('function')
  await row(page, 'Logo').click()
  await a.evaluate(() => (globalThis as { resumePaste?: () => void }).resumePaste?.())
  await expect(rows(page).getByTestId('cue-name')).toHaveText(['House music', 'Pre-show wash', 'House music', 'Logo'])
  await page.getByTestId('save').click()
  await expect(page.getByTestId('unsaved')).toHaveCount(0)
  const saved = JSON.parse(readFileSync(target, 'utf8')) as { scenes: Array<{ cues: Array<{ name: string; media?: { path: string } }> }> }
  expect(saved.scenes[0]?.cues.filter((cue) => cue.name === 'House music').map((cue) => cue.media?.path)).toEqual([original, original])
})

test('Back to the top skips the followers of a disabled step', async () => {
  const showPath = tempDemo()
  const show = createShow('Standby test')
  show.settings.goDebounceMs = 0
  const off = createLightCue({ name: 'Disabled leader', number: '1', enabled: false })
  const follower = createLightCue({ name: 'Follower', number: '1.1', start: { trigger: 'with-previous' } })
  const next = createLightCue({ name: 'Enabled leader', number: '2' })
  show.scenes = [{ ...createScene('Act'), cues: [off, follower, next] }]
  writeFileSync(showPath, JSON.stringify(show))

  const page = await launch(showPath)
  await sizeControl(1100, 700)
  const standby = page.getByTestId('playhead')
  const go = page.getByTestId('go')
  await expect(standby).toHaveText('2 Enabled leader')
  for (let repeat = 0; repeat < 2; repeat++) {
    await go.click()
    await expect(standby).toHaveText('End of Act')
    await page.getByTestId('standby-top').click()
    await expect(standby).toHaveText('2 Enabled leader')
    await expect(page.getByTestId('standby-cue')).toHaveCount(1)
  }
})

test('enabling the first usable cue restores standby in a scene that had none', async () => {
  const showPath = tempDemo()
  const show = createShow('Standby test')
  const off = createLightCue({ name: 'Opening look', number: '1', enabled: false })
  show.scenes = [createScene('Act'), { ...createScene('Source'), cues: [off] }]
  writeFileSync(showPath, JSON.stringify(show))

  const page = await launch(showPath)
  await sizeControl(1100, 700)
  const standby = page.getByTestId('playhead')
  const go = page.getByTestId('go')
  await expect(standby).toHaveText('End of Act')
  await selectScene(page, 'Source')
  await row(page, off.name).click()
  await page.keyboard.press('ControlOrMeta+c')
  await selectScene(page, 'Act')
  await page.keyboard.press('ControlOrMeta+v')
  await expect(row(page, off.name)).toHaveCount(1)
  await expect(go).toBeDisabled()

  await row(page, off.name).click()
  await page.getByTestId('cue-enabled').check()
  await expect(standby).toHaveText('1 Opening look')
  await expect(go).toBeEnabled()
  await page.screenshot({ path: join(root, 'test-results/standby-first-enabled.png') })
  await go.click()
  await expect(standby).toHaveText('End of Act')
  await typeInto(page.getByTestId('cue-name-input'), 'Renamed look')
  await expect(standby).toHaveText('End of Act')
  await expect(go).toBeDisabled()
})

test('GO can release the last playing cue after its release rule is edited', async () => {
  const showPath = tempDemo()
  const show = createShow('Release test')
  show.settings.goDebounceMs = 0
  const audio = createAudioCue({
    id: 'release-test-audio',
    name: 'Loop',
    number: '1',
    loop: true,
    media: { kind: 'audio', path: 'media/tone.ogg', durationMs: 6_000, width: null, height: null },
    release: { on: 'next-go' },
  })
  show.scenes = [{ ...createScene('Act'), cues: [audio] }]
  writeFileSync(showPath, JSON.stringify(show))

  const page = await launch(showPath)
  const go = page.getByTestId('go')
  await go.click()
  await expect(instance(page, audio.id)).toBeVisible()
  await expect(page.getByTestId('playhead')).toHaveText('End of Act')
  await row(page, 'Loop').click()
  await page.getByTestId('release-kind').selectOption('none')
  await page.getByTestId('mode-show').click()
  await expect(page.getByTestId('standby-ends')).toHaveText('GO also ends: 1 Loop')
  await expect(go).toBeEnabled()
  await page.screenshot({ path: join(root, 'test-results/parked-go-release.png') })
  await page.keyboard.press('Space')
  await expect(instance(page, audio.id)).toHaveCount(0)
  await expect(go).toBeDisabled()
})

test('the Save As retry preserves edits when media path mapping fails', async () => {
  const showPath = tempDemo()
  const page = await launch(showPath)
  await sizeControl(1100, 700)
  const originalFolder = dir as string
  const folder = join(originalFolder, 'elsewhere')
  mkdirSync(folder)
  const target = join(folder, 'retry.cueshow')
  const original = JSON.parse(readFileSync(showPath, 'utf8')) as ReturnType<typeof createShow>
  const mapping = Object.fromEntries(original.scenes.flatMap((s) => s.cues.flatMap((c) => c.type !== 'audio' && c.type !== 'video' ? [] : c.media === null ? [] : [[c.media.path, join(originalFolder, c.media.path)]])))
  await (app as ElectronApplication).evaluate(({ dialog, ipcMain }, { filePath, mapped }) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    ipcMain.removeHandler('show.mapMediaPaths')
    let fail = true
    ipcMain.handle('show.mapMediaPaths', (_event, request: { paths: string[] }) => {
      if (fail) {
        fail = false
        throw new Error('Path mapping unavailable')
      }
      return Object.fromEntries(request.paths.map((path) => [path, mapped[path] ?? path]))
    })
  }, { filePath: target, mapped: mapping })

  await page.getByRole('button', { name: 'Save as…' }).click()
  const banner = page.getByTestId('sync-error')
  await expect(banner).toContainText('Save As could not update the media paths. Your edits are still here.')
  await expect(banner.getByTestId('sync-error-field')).toHaveText('Path mapping unavailable.')
  await row(page, 'House music').click()
  await typeInto(page.getByTestId('cue-name-input'), 'Renamed during Save As')
  await expect(row(page, 'Renamed during Save As')).toHaveCount(1)
  await page.screenshot({ path: join(root, 'test-results/save-as-retry.png') })
  await banner.getByRole('button', { name: 'Try again' }).click()
  await expect(banner).toHaveCount(0)
  await page.getByTestId('save').click()
  await expect(page.getByTestId('unsaved')).toHaveCount(0)
  const saved = JSON.parse(readFileSync(target, 'utf8')) as ReturnType<typeof createShow>
  expect(saved.scenes[0]?.cues[0]).toMatchObject({ name: 'Renamed during Save As', media: { path: join(originalFolder, 'media', 'tone.ogg') } })
})

test('a file chosen before Save As keeps its path when the probe finishes afterwards', async () => {
  const page = await launch(tempDemo())
  const picked = join(dir as string, 'media', 'tone.ogg')
  const folder = join(dir as string, 'elsewhere')
  mkdirSync(folder)
  const target = join(folder, 'during-probe.cueshow')
  await stubPicker(picked)
  const a = app as ElectronApplication
  await a.evaluate(({ BrowserWindow, dialog }, filePath) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    const audio = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().includes('/renderer/audio/'))
    if (!audio) throw new Error('audio window missing')
    const wc = audio.webContents
    const send = wc.send.bind(wc)
    const probe = globalThis as { releaseProbe?: () => void }
    wc.send = (channel: string, ...args: unknown[]) => {
      if (channel !== 'media.probe') {
        send(channel, ...args)
        return
      }
      probe.releaseProbe = () => {
        wc.send = send
        send(channel, ...args)
      }
    }
  }, target)
  await page.getByTestId('add-audio').click()
  await expect.poll(() => a.evaluate(() => typeof (globalThis as { releaseProbe?: () => void }).releaseProbe)).toBe('function')
  await page.keyboard.press('ControlOrMeta+Shift+s')
  await expect(page.getByTestId('toast-info').filter({ hasText: 'Saved' })).toBeVisible()
  await a.evaluate(() => (globalThis as { releaseProbe?: () => void }).releaseProbe?.())
  await expect(page.getByTestId('media-busy')).toHaveCount(0)
  await expect(page.getByTestId('unsaved')).toBeVisible()
  await page.getByTestId('save').click()
  await expect(page.getByTestId('unsaved')).toHaveCount(0)
  const saved = JSON.parse(readFileSync(target, 'utf8')) as { scenes: Array<{ cues: Array<{ name: string; media?: { path: string } }> }> }
  expect(saved.scenes[0]?.cues.find((cue) => cue.name === 'tone')?.media?.path).toBe(picked)
})

test('the Show mode shortcut commits the active inspector draft', async () => {
  const page = await launch(tempDemo())
  await row(page, 'House music').click()
  await page.getByTestId('cue-name-input').fill('House music draft')
  await page.keyboard.press('ControlOrMeta+Shift+l')
  await expect(page.getByTestId('mode-show')).toHaveAttribute('aria-checked', 'true')
  await expect(row(page, 'House music draft')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+l')
  await expect(page.getByTestId('cue-name-input')).toHaveValue('House music draft')
})

test('an audio pick adds the cue at the original selection after changing scenes', async () => {
  const page = await launch(tempDemo())
  const a = app as ElectronApplication
  await a.evaluate(({ dialog }) => {
    dialog.showOpenDialog = () => new Promise((resolve) => {
      const picker = globalThis as { answerPick?: (path: string) => void }
      picker.answerPick = (path) => resolve({ canceled: false, filePaths: [path] })
    })
  })
  await row(page, 'House music').click()
  await page.getByTestId('add-audio').click()
  await expect.poll(() => a.evaluate(() => typeof (globalThis as { answerPick?: unknown }).answerPick)).toBe('function')
  await selectScene(page, 'Act One')
  await a.evaluate((_electron, file) => (globalThis as { answerPick?: (path: string) => void }).answerPick?.(file), join(dir as string, 'media', 'tone.ogg'))
  await expect(page.getByTestId('media-busy')).toHaveCount(0)
  await expect(row(page, 'tone')).toHaveCount(0)
  await selectScene(page, 'Pre-show')
  await expect(rows(page).nth(1).getByTestId('cue-name')).toHaveText('tone')
})

test('holding Enter on GO fires only one step after the debounce expires', async () => {
  const page = await launch(tempDemo())
  const playhead = page.getByTestId('playhead')
  await page.getByTestId('go').focus()
  await page.keyboard.down('Enter')
  await expect(playhead).toContainText('Opening clip')
  await page.waitForTimeout(350)
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.waitForTimeout(350)
  await expect(playhead).toContainText('Opening clip')
  await page.getByTestId('go').focus()
  await page.keyboard.press('Enter')
  await expect(playhead).toContainText('Door chime')
})

test('following standby clears the prior scene selection before Delete', async () => {
  const page = await launch(tempDemo())
  await row(page, 'House music').click()
  await page.keyboard.press('Space')
  await expect(page.getByTestId('scene-title')).toHaveText('Act One')
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('Delete')
  await selectScene(page, 'Pre-show')
  await expect(row(page, 'House music')).toBeVisible()
})

test('undoing a scene move clears the selection before Delete', async () => {
  const page = await launch(tempDemo())
  await selectScene(page, 'Act One')
  await row(page, 'Door chime').dragTo(scene(page, 'Curtain call'))
  await selectScene(page, 'Curtain call')
  await row(page, 'Door chime').click()
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(row(page, 'Door chime')).toHaveCount(0)
  await page.keyboard.press('Delete')
  await selectScene(page, 'Act One')
  await expect(row(page, 'Door chime')).toBeVisible()
})

test('moving a cue out of the visible scene clears its keyboard focus', async () => {
  const page = await launch(tempDemo())
  const standby = page.getByTestId('playhead')
  await expect(standby).toHaveText('1 House music')
  await selectScene(page, 'Act One')
  await row(page, 'Warm special').click()
  await row(page, 'Warm special').dragTo(scene(page, 'Curtain call'))
  await expect(row(page, 'Warm special')).toHaveCount(0)
  await expect(page.getByTestId('scene-title')).toHaveText('Act One')

  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('ControlOrMeta+Enter')
  await page.keyboard.press('Enter')
  await row(page, 'Opening look').click()
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(instance(page, 'cue-opening-look')).toBeVisible()
  await expect(instance(page, 'cue-warm-special')).toHaveCount(0)
  await expect(standby).toHaveText('1 House music')
})

test('the Add Scene shortcut commits the active inspector draft', async () => {
  const page = await launch(tempDemo())
  await row(page, 'House music').click()
  await page.getByTestId('cue-name-input').fill('House music draft')
  await page.keyboard.press('ControlOrMeta+Shift+n')
  await expect(page.getByTestId('scene-title')).not.toHaveText('Pre-show')
  await selectScene(page, 'Pre-show')
  await expect(row(page, 'House music draft')).toBeVisible()
})

test('reopening a show discards a pending Replace File result', async () => {
  const showPath = tempDemo()
  const replacement = join(dir as string, 'media', 'replacement.ogg')
  cpSync(join(dir as string, 'media', 'tone.ogg'), replacement)
  const page = await launch(showPath)
  const a = app as ElectronApplication
  await a.evaluate(({ dialog }, file) => {
    const picker = globalThis as { finishReplacement?: (path: string) => void }
    dialog.showOpenDialog = () => {
      if (picker.finishReplacement) return Promise.resolve({ canceled: false, filePaths: [file] })
      return new Promise((resolve) => {
        picker.finishReplacement = (path) => resolve({ canceled: false, filePaths: [path] })
      })
    }
  }, showPath)
  const music = row(page, 'House music')
  await music.click()
  await page.getByTestId('choose-file').click()
  await expect.poll(() => a.evaluate(() => typeof (globalThis as { finishReplacement?: unknown }).finishReplacement)).toBe('function')
  await page.getByTestId('open').click()
  await expect(music).toHaveAttribute('data-selected', 'false')
  await music.click()
  await a.evaluate((_electron, path) => (globalThis as { finishReplacement?: (file: string) => void }).finishReplacement?.(path), replacement)
  await expect(page.getByTestId('choose-file')).toBeEnabled()
  await expect(page.getByTestId('media-file')).toContainText('tone.ogg')
  await expect(page.getByTestId('unsaved')).toHaveCount(0)
})
