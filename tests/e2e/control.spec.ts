// The operator UI end to end: build on the demo show, edit envelopes, run it, save, relaunch.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createAudioCue, createLightCue, createScene, createShow, createVideoCue } from '../../src/shared/defaults'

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
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
  await expect(page.getByTestId('show-name')).toBeVisible()
  return page
}

/** Close without the unsaved-changes dialog getting in the way. */
async function kill(): Promise<void> {
  const a = app
  app = undefined
  if (!a) return
  const exited = new Promise<void>((done) => a.process().once('exit', () => done()))
  a.process().kill('SIGKILL')
  await exited
}

function tempDemo(): string {
  dir = mkdtempSync(join(tmpdir(), 'cue-control-e2e-'))
  cpSync(join(root, 'examples'), dir, { recursive: true })
  return join(dir, 'demo.cueshow')
}

test.afterEach(async () => {
  await kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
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

  // ---- one cue of each type. The file picker belongs to the media slice; until it is there the
  // cue is still added and the operator can reuse a file already in the show.
  await page.getByTestId('add-audio').click()
  await expect(rows(page)).toHaveCount(1)
  await expect(rows(page).first().getByTestId('cue-problem')).toBeVisible()
  await expect(page.getByTestId('media-file')).toContainText('No file chosen')
  await page.getByTestId('reuse-media').selectOption({ label: 'tone.ogg' })
  await expect(page.getByTestId('media-file')).toContainText('tone.ogg')
  await expect(rows(page).first().getByTestId('cue-name')).toHaveText('tone')
  await expect(rows(page).first().getByTestId('cue-problem')).toHaveCount(0)

  await page.getByTestId('add-video').click()
  await expect(rows(page)).toHaveCount(2)
  await page.getByTestId('reuse-media').selectOption({ label: 'test-pattern.webm' })
  await expect(rows(page).nth(1).getByTestId('cue-name')).toHaveText('test-pattern')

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
  await page.getByTestId('cue-list').focus()
  await page.keyboard.press('Control+z')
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
  await page.keyboard.press('Control+1')
  await expect(rows(page)).toHaveCount(before)
  await expect(rows(page).first()).toHaveAttribute('draggable', 'false')
  await page.getByTestId('mode-edit').click()
  await expect(page.getByTestId('add-audio')).toBeVisible()

  // ---- save, relaunch, and the edits are there
  await expect(page.getByTestId('unsaved')).toBeVisible()
  await page.keyboard.press('Control+s')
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

test('moves cues between scenes by dragging, copies and pastes, and opens setup and the monitor gracefully', async () => {
  const page = await launch(tempDemo())
  await selectScene(page, 'Act One')
  await row(page, 'Door chime').dragTo(scene(page, 'Curtain call'))
  await expect(rows(page)).toHaveCount(4)
  await expect(scene(page, 'Curtain call').getByTestId('scene-count')).toHaveText('4 cues')

  // Copy two cues and paste them into another scene.
  await row(page, 'Warm special').click()
  await row(page, 'Blackout').click({ modifiers: ['Control'] })
  await page.keyboard.press('Control+c')
  await selectScene(page, 'Pre-show')
  await rows(page).last().click()
  await page.keyboard.press('Control+v')
  await expect(rows(page).getByTestId('cue-name')).toHaveText(['House music', 'Pre-show wash', 'Logo', 'Warm special', 'Blackout'])
  await page.keyboard.press('Control+d')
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
  await expect(page.getByTestId('overlap-warning')).toHaveCount(2)
  await page.getByTestId('setup-tab-outputs').click()
  await page.getByTestId('add-enttec').click()
  await expect(page.getByTestId('dmx-output')).toHaveCount(2)
  await expect(page.getByText(/Serial ports cannot be listed yet/)).toBeVisible()
  await page.getByTestId('setup-tab-video').click()
  await expect(page.getByTestId('video-output-item')).toHaveCount(1)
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
})
