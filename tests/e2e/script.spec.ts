// The script pane, live: the demo show's PDF script with its cue marks, following standby in Show
// mode; then a new show that opens a Fountain text and a Word script, marks cues by clicking, adds a
// cue from the right-click menu, drags a mark, and saves the marks in the show file. Only the
// native open dialog is replaced (in main); reading, converting and drawing the files are real.

import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createAudioCue, createLightCue, createScene, createShow } from '../../src/shared/defaults'
import type { CueApi } from '../../src/shared/ipc'

type CueWindow = Window & { cue: CueApi }

const root = join(__dirname, '../..')
const scripts = join(root, 'examples/script')
let app: ElectronApplication | undefined
let dir: string

test.beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cue-script-'))
})

test.afterEach(async () => {
  const a = app
  app = undefined
  if (a) {
    let proc: ReturnType<ElectronApplication['process']> | null = null
    try {
      proc = a.process()
    } catch {
      proc = null
    }
    if (proc !== null && proc.exitCode === null && proc.signalCode === null) {
      const closed = new Promise<void>((done) => proc.once('close', () => done()))
      if (process.platform === 'win32' && proc.pid !== undefined) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
      else proc.kill('SIGKILL')
      await Promise.race([closed, new Promise<void>((r) => setTimeout(r, 15_000))])
    }
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

async function launch(showPath?: string): Promise<Page> {
  app = await electron.launch({
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${join(dir, 'profile')}`, ...(showPath ? ['--show', showPath] : [])],
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1', CUE_TEST_HOOKS: '1' },
  })
  const a = app
  await expect.poll(() => a.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = a.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await a.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().includes('/renderer/control/'))
      ?.setContentSize(1600, 950)
  })
  await expect(control.getByTestId('show-name')).toBeVisible()
  return control
}

/** The native open dialog answers `path` from now on. */
async function nextOpenDialog(path: string): Promise<void> {
  await (app as ElectronApplication).evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [p] })
  }, path)
}

/** On a window too narrow for both, the inspector and the script are tabs: show one of them. */
async function showTab(page: Page, tab: 'inspector' | 'script'): Promise<void> {
  const button = page.getByTestId(`side-tab-${tab}`)
  if ((await button.count()) > 0) await button.click()
}

/** Fraction of a page canvas's sampled pixels that are not white (ink on the page). */
function inkOf(page: Page, index: number): Promise<number> {
  return page.evaluate((i) => {
    const cv = document.querySelectorAll<HTMLCanvasElement>('[data-testid="script-page"] canvas')[i]
    if (!cv || cv.width === 0) return 0
    const ctx = cv.getContext('2d')
    if (!ctx) return 0
    const { data } = ctx.getImageData(0, 0, cv.width, cv.height)
    let ink = 0
    let n = 0
    for (let p = 0; p < data.length; p += 4 * 97) {
      n++
      if ((data[p] as number) < 200) ink++
    }
    return ink / n
  }, index)
}

function demoCopy(): string {
  // A copy, so nothing here can touch the shipped demo (its media and script stay where it finds them).
  const show = join(dir, 'demo.cueshow')
  cpSync(join(root, 'examples/demo.cueshow'), show)
  cpSync(join(root, 'examples/media'), join(dir, 'media'), { recursive: true })
  cpSync(scripts, join(dir, 'script'), { recursive: true })
  return show
}

test('the demo PDF script shows every cue mark and follows standby through the show', async () => {
  const page = await launch(demoCopy())
  await page.getByTestId('toggle-script').click()
  const pane = page.getByTestId('script-pane')
  await expect(pane).toHaveAttribute('data-format', 'pdf')
  await expect(page.getByTestId('script-page')).toHaveCount(3)
  // Real pdf.js drawing, standard (not embedded) Courier included: the first page has ink on it.
  await expect.poll(() => inkOf(page, 0), { timeout: 15_000 }).toBeGreaterThan(0.002)
  // 11 placed cues; a cue and the cues that go with it share one tag ("1 +1"): 8 tags.
  await expect(page.getByTestId('script-mark')).toHaveCount(8)
  await expect(page.locator('[data-testid="script-mark"][data-cue-ids="cue-house-music cue-preshow-wash"]')).toContainText('1+1')
  await page.screenshot({ path: join(root, 'test-results/script-demo-edit.png') })

  // Show mode: standby (amber) is cue 1 on page 1; GO moves it, and the pane scrolls to follow.
  await page.getByTestId('mode-show').click()
  const standbyMark = pane.locator('[data-testid="script-mark"][data-standby="true"]')
  await expect(standbyMark).toHaveAttribute('data-cue-id', 'cue-house-music')
  const scroll = page.getByTestId('script-scroll')
  const before = await scroll.evaluate((el) => el.scrollTop)
  // Standby to the blackout on page 3, as the operator would by clicking its row's standby button.
  await page.locator('[data-testid="scene"][data-scene-id="scene-act1"] [data-testid="scene-name"]').click()
  await page.locator('[data-testid="cue-row"][data-cue-id="cue-blackout"] [data-testid="set-standby"]').click()
  await expect(standbyMark).toHaveAttribute('data-cue-id', 'cue-blackout')
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop), { timeout: 5_000 }).toBeGreaterThan(before + 500)
  // The standby mark is in view, about a third of the way down.
  await expect.poll(async () => {
    const box = await scroll.boundingBox()
    const mark = await standbyMark.boundingBox()
    if (!box || !mark) return -1
    return (mark.y - box.y) / box.height
  }).toBeGreaterThan(0.15)
  await expect(page.getByTestId('script-page').nth(2).locator('canvas')).toBeVisible()
  await expect.poll(() => inkOf(page, 2), { timeout: 15_000 }).toBeGreaterThan(0.002)

  // GO: the blackout runs (green), standby moves on to the bows, and the pane follows again.
  await page.keyboard.press('Space')
  await expect(pane.locator('[data-testid="script-mark"][data-cue-id="cue-blackout"]')).toHaveAttribute('data-live', 'true')
  await expect(standbyMark).toHaveAttribute('data-cue-id', 'cue-bows')
  await page.screenshot({ path: join(root, 'test-results/script-demo-show.png') })

  // Follow off: standby moves, the script stays where the operator left it.
  await page.getByTestId('script-follow').click()
  await scroll.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }))
  await page.locator('[data-testid="scene"][data-scene-id="scene-curtain"] [data-testid="scene-name"]').click()
  await page.locator('[data-testid="cue-row"][data-cue-id="cue-fade-to-black"] [data-testid="set-standby"]').click()
  await expect(standbyMark).toHaveAttribute('data-cue-id', 'cue-fade-to-black')
  await page.waitForTimeout(600)
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeLessThan(50)
  // Go to standby scrolls on demand.
  await page.getByTestId('script-jump').click()
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(500)
})

test('a text script: open it, mark cues by clicking, add one from the menu, drag a mark, save', async () => {
  const page = await launch()
  // Three light cues to place.
  for (let i = 0; i < 3; i++) await page.locator('[data-testid^="add-light"]').first().click()
  await expect(page.getByTestId('cue-row')).toHaveCount(3)

  await page.getByTestId('toggle-script').click()
  await nextOpenDialog(join(scripts, 'lighthouse-keeper.fountain'))
  await page.getByTestId('script-open-empty').click()
  const pane = page.getByTestId('script-pane')
  await expect(pane).toHaveAttribute('data-format', 'text')
  await expect(page.getByTestId('script-text')).toContainText('Forty years of storms')

  // Mark cues: select the first cue, then each click marks the selected cue and moves to the next.
  await page.getByTestId('cue-row').first().click()
  await page.getByTestId('script-place').click()
  const line = (text: string) => page.locator('.script-line', { hasText: text }).first()
  await line('House open').click()
  await line('The door chimes').click()
  await line('A gust').click()
  await expect(page.getByTestId('script-mark')).toHaveCount(3)
  // After the last cue the marking ends by itself.
  await expect(page.getByTestId('script-place')).toHaveAttribute('aria-pressed', 'false')

  // Right-click between the 2nd and 3rd marks: a new light cue lands between them in the cue list.
  await line('TOM enters').click({ button: 'right' })
  await page.getByTestId('script-menu-light').click()
  await expect(page.getByTestId('script-mark')).toHaveCount(4)
  const marked = await page.evaluate(async () => {
    const { show } = await (window as unknown as CueWindow).cue.invoke('show.get')
    return show.scenes[0]?.cues.map((c) => c.script?.block ?? null)
  })
  // Lines (0-based, the title line first): House open = 5, door chimes = 21, TOM enters = 27, A gust = 36.
  expect(marked).toEqual([5, 21, 27, 36])

  // Drag the first mark down to the logo line.
  await page.getByTestId('script-scroll').evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }))
  const first = page.locator('[data-testid="script-mark"]').first()
  const target = await line('The company logo').boundingBox()
  const from = await first.boundingBox()
  if (!target || !from) throw new Error('no boxes')
  await page.mouse.move(from.x + 20, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + 20, target.y + target.height / 2, { steps: 8 })
  await page.mouse.up()
  await expect
    .poll(() => page.evaluate(async () => (await (window as unknown as CueWindow).cue.invoke('show.get')).show.scenes[0]?.cues[0]?.script?.block))
    .toBe(8)
  await page.screenshot({ path: join(root, 'test-results/script-text-edit.png') })

  // The inspector says where the selected cue is marked, and can unmark it.
  await page.getByTestId('cue-row').nth(1).click()
  await showTab(page, 'inspector')
  await expect(page.getByTestId('cue-script-where')).toHaveText('Marked at line 22')
  await page.getByTestId('cue-script-clear').click()
  await expect(page.getByTestId('script-mark')).toHaveCount(3)
  await page.getByTestId('undo').click()
  await expect(page.getByTestId('script-mark')).toHaveCount(4)
  await showTab(page, 'script')

  // Save next to a copy of the script: the path is stored relative, the marks with the cues.
  mkdirSync(join(dir, 'show'))
  cpSync(join(scripts, 'lighthouse-keeper.fountain'), join(dir, 'show', 'play.fountain'))
  await nextOpenDialog(join(dir, 'show', 'play.fountain'))
  await page.getByTestId('script-open').click()
  await expect(pane.locator('.script-file')).toHaveText(' · play.fountain')
  const showPath = join(dir, 'show', 'marked.cueshow')
  await app?.evaluate(({ dialog }, p) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: p })
  }, showPath)
  await page.getByTestId('save').click()
  await expect(page.getByTestId('unsaved')).toHaveCount(0)
  const saved = JSON.parse(readFileSync(showPath, 'utf8')) as { script: { path: string }; scenes: Array<{ cues: Array<{ script: { block: number } | null }> }> }
  expect(saved.script).toEqual({ path: 'play.fountain' })
  expect(saved.scenes[0]?.cues.map((c) => c.script?.block ?? null)).toEqual([8, 21, 27, 36])

  // Reopened, the script and its marks come back.
  await app?.close()
  app = undefined
  const again = await launch(showPath)
  await expect(again.getByTestId('script-pane')).toHaveAttribute('data-format', 'text')
  await expect(again.getByTestId('script-mark')).toHaveCount(4)
})

test('a late Word image repositions the standby mark', async () => {
  const show = createShow('Word with a late image')
  show.script = { path: join(scripts, 'lighthouse-keeper.docx') }
  show.scenes[0]!.cues.push(createLightCue({ script: { block: 20, y: 0.5 } }))
  const file = join(dir, 'late-image.cueshow')
  writeFileSync(file, JSON.stringify(show))

  const page = await launch(file)
  await page.getByTestId('toggle-script').click()
  const word = page.getByTestId('script-word')
  const scroll = page.getByTestId('script-scroll')
  const mark = page.locator('[data-testid="script-mark"][data-standby="true"]')
  const markPosition = async () => {
    const pane = await scroll.boundingBox()
    const tag = await mark.boundingBox()
    if (!pane || !tag) return -1
    return (tag.y - pane.y) / pane.height
  }
  const nearTarget = async () => Math.abs(await markPosition() - 0.3)
  await expect.poll(nearTarget).toBeLessThan(0.05)
  await scroll.evaluate((el) => { el.style.overflowAnchor = 'none' })

  const src = `data:image/png;base64,${readFileSync(join(root, 'examples/media/logo.png')).toString('base64')}`
  // Delay an embedded raster image above the mark until after Follow has positioned the script.
  await word.evaluate((el, data) => new Promise<void>((resolve, reject) => {
    const block = el.querySelector('.script-para[data-block="0"] > div')
    if (!block) throw new Error('First Word block is missing')
    const image = document.createElement('img')
    image.addEventListener('load', () => resolve(), { once: true })
    image.addEventListener('error', () => reject(new Error('Embedded test image did not load')), { once: true })
    block.append(image)
    image.src = data
  }), src)
  await expect(word.locator('img')).toBeVisible()
  await expect.poll(nearTarget).toBeLessThan(0.05)
  await page.screenshot({ path: join(root, 'test-results/script-word-image-follow.png') })
})

test('Word scripts are converted and shown; unreadable files are refused with a reason', async () => {
  const page = await launch()
  await page.getByTestId('toggle-script').click()
  await nextOpenDialog(join(scripts, 'lighthouse-keeper.docx'))
  await page.getByTestId('script-open-empty').click()
  await expect(page.getByTestId('script-pane')).toHaveAttribute('data-format', 'word')
  await expect(page.getByTestId('script-word').locator('h1').first()).toHaveText('PRE-SHOW')
  await expect(page.getByTestId('script-word')).toContainText('Not while I keep the light.')
  await page.screenshot({ path: join(root, 'test-results/script-word.png') })

  // A "PDF" that is not one: refused, and the show keeps its Word script.
  const fake = join(dir, 'fake.pdf')
  writeFileSync(fake, 'hello')
  await nextOpenDialog(fake)
  await page.getByTestId('script-open').click()
  await expect(page.getByTestId('toast-error')).toContainText('This file is not a PDF')
  await expect(page.getByTestId('script-pane')).toHaveAttribute('data-format', 'word')

  // A script file that went missing: the pane says so and offers to read it again.
  const gone = join(dir, 'gone.txt')
  writeFileSync(gone, 'Line one\nLine two\n')
  await nextOpenDialog(gone)
  await page.getByTestId('script-open').click()
  await expect(page.getByTestId('script-pane')).toHaveAttribute('data-format', 'text')
  rmSync(gone)
  await page.getByTestId('script-reload').click()
  await expect(page.getByTestId('script-error')).toContainText('missing')
})

test('Save As during Word conversion keeps the originally picked script', async () => {
  const originalDir = join(dir, 'original')
  const movedDir = join(dir, 'moved')
  mkdirSync(originalDir)
  mkdirSync(movedDir)
  const original = join(originalDir, 'original.cueshow')
  const moved = join(movedDir, 'moved.cueshow')
  const word = join(originalDir, 'script.docx')
  cpSync(join(scripts, 'lighthouse-keeper.docx'), word)
  writeFileSync(original, JSON.stringify(createShow('A show with a script')))
  const page = await launch(original)
  const a = app as ElectronApplication
  await nextOpenDialog(word)
  await a.evaluate(({ dialog, utilityProcess }, destination) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: destination })
    const fork = utilityProcess.fork.bind(utilityProcess)
    utilityProcess.fork = (...args) => {
      const child = fork(...args)
      if (args[2]?.serviceName === 'Cue Control Word reader') {
        utilityProcess.fork = fork
        const post = child.postMessage.bind(child)
        const state = globalThis as { deliverScriptBytes?: () => void }
        child.postMessage = (bytes: unknown, transfer) => {
          state.deliverScriptBytes = () => post(bytes, transfer)
        }
      }
      return child
    }
  }, moved)

  await page.getByTestId('toggle-script').click()
  await page.getByTestId('script-open-empty').click()
  await expect.poll(() => a.evaluate(() => typeof (globalThis as { deliverScriptBytes?: () => void }).deliverScriptBytes)).toBe('function')
  await page.getByRole('button', { name: 'Save as…', exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await (window as unknown as CueWindow).cue.invoke('show.get')).filePath)).toBe(moved)
  await a.evaluate(() => (globalThis as { deliverScriptBytes?: () => void }).deliverScriptBytes?.())
  await expect(page.getByTestId('script-word')).toContainText('Not while I keep the light.')

  await page.getByRole('button', { name: 'Save', exact: true }).click()
  const saved = () => JSON.parse(readFileSync(moved, 'utf8')) as { script: { path: string } | null }
  await expect.poll(() => saved().script).toEqual({ path: word })
  await page.getByTestId('script-reload').click()
  await expect(page.getByTestId('script-word')).toContainText('Not while I keep the light.')
})

test('a scanned PDF (JPEG 2000 page image) is drawn', async () => {
  const page = await launch()
  const warnings: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'warning' || m.type() === 'error') warnings.push(m.text())
  })
  await page.getByTestId('toggle-script').click()
  await nextOpenDialog(join(scripts, 'e2e-scanned-jpx.pdf'))
  await page.getByTestId('script-open-empty').click()
  await expect(page.getByTestId('script-page')).toHaveCount(1)
  // The page image decodes (pdf.js's JavaScript JPEG 2000 decoder, shipped with the app).
  await expect.poll(() => inkOf(page, 0), { timeout: 15_000 }).toBeGreaterThan(0.05)
  expect(warnings.filter((w) => /JpxImage|nowasm|wasm/i.test(w))).toEqual([])
})

test('while marking cues, the right-click menu and dragging a mark do not also mark or select', async () => {
  const page = await launch()
  for (let i = 0; i < 2; i++) await page.locator('[data-testid^="add-light"]').first().click()
  await page.getByTestId('toggle-script').click()
  await nextOpenDialog(join(scripts, 'lighthouse-keeper.fountain'))
  await page.getByTestId('script-open-empty').click()
  await expect(page.getByTestId('script-pane')).toHaveAttribute('data-format', 'text')
  const firstId = await page.getByTestId('cue-row').first().getAttribute('data-cue-id')
  await page.getByTestId('cue-row').first().click()
  await page.getByTestId('script-place').click()
  const line = (text: string) => page.locator('.script-line', { hasText: text }).first()
  const cues = () =>
    page.evaluate(async () => (await (window as unknown as CueWindow).cue.invoke('show.get')).show.scenes[0]?.cues.map((c) => ({ id: c.id, block: c.script?.block ?? null })))

  // Right-click, add a light cue: it is marked where the menu was opened, and nothing else is marked.
  await line('The door chimes').click({ button: 'right' })
  await page.getByTestId('script-menu-light').click()
  await expect.poll(async () => (await cues())?.length).toBe(3)
  const afterAdd = await cues()
  expect(afterAdd?.filter((c) => c.block !== null).map((c) => c.block)).toEqual([21])
  expect(afterAdd?.find((c) => c.id === firstId)?.block).toBeNull()
  const added = afterAdd?.find((c) => c.block === 21)?.id

  // Select the first cue again, then drag the new cue's mark: it moves, the selection stays.
  await page.locator(`[data-testid="cue-row"][data-cue-id="${firstId}"]`).click()
  await page.getByTestId('script-scroll').evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }))
  const mark = page.locator(`[data-testid="script-mark"][data-cue-ids="${added}"]`)
  await mark.scrollIntoViewIfNeeded()
  const from = await mark.boundingBox()
  const to = await line('The company logo').boundingBox()
  if (!from || !to) throw new Error('no boxes')
  await page.mouse.move(from.x + 20, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + 20, to.y + to.height / 2, { steps: 8 })
  await page.mouse.up()
  await expect.poll(async () => (await cues())?.find((c) => c.id === added)?.block).toBe(8)
  await expect(page.locator(`[data-testid="cue-row"][data-cue-id="${firstId}"]`)).toHaveAttribute('data-selected', 'true')
  expect((await cues())?.find((c) => c.id === firstId)?.block).toBeNull()
})

test('adding a cue from the script selects it in the destination scene', async () => {
  const page = await launch(demoCopy())
  await page.locator('[data-scene-id="scene-act1"] .scene-select').click()
  await page.locator('[data-cue-id="cue-door-chime"][data-testid="cue-row"]').click()
  await page.getByTestId('toggle-script').click()
  await showTab(page, 'script')
  await expect(page.getByTestId('script-pane')).toHaveAttribute('data-format', 'pdf')
  await page.getByTestId('script-page').first().locator('canvas').click({ button: 'right', position: { x: 80, y: 120 } })
  await page.getByTestId('script-menu-light').click()

  await expect(page.getByTestId('scene-title')).toHaveText('Pre-show')
  const selected = page.locator('[data-testid="cue-row"][data-selected="true"]')
  await expect(selected.getByTestId('cue-name')).toHaveText('Light cue')
  await showTab(page, 'inspector')
  await expect(page.getByTestId('cue-name-input')).toHaveValue('Light cue')
})

test('distant cue marks stay separate on a wrapped script line', async () => {
  const page = await launch()
  await app?.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/renderer/control/'))?.setContentSize(1200, 800)
  })
  for (let i = 0; i < 3; i++) await page.locator('[data-testid^="add-light"]').first().click()
  const script = join(dir, 'wrapped.txt')
  writeFileSync(script, 'The keeper listens to the sea as the lighthouse light sweeps past. '.repeat(5))
  await page.getByTestId('toggle-script').click()
  await nextOpenDialog(script)
  await page.getByTestId('script-open-empty').click()
  const line = page.locator('.script-line')
  await expect(line).toHaveCount(1)
  await page.getByTestId('cue-row').first().click()
  await page.getByTestId('script-place').click()
  await line.click({ position: { x: 20, y: 8 } })
  await line.click({ position: { x: 20, y: 8 } })
  await line.click({ position: { x: 20, y: 100 } })

  const tags = page.getByTestId('script-mark')
  await expect(tags).toHaveCount(2)
  await expect(tags.first()).toContainText('1+1')
  await expect(tags.last()).toHaveText('3')
  await page.screenshot({ path: join(root, 'test-results/script-wrapped-marks.png') })

  const first = await tags.first().locator('.mark-tag').boundingBox()
  const block = await line.boundingBox()
  if (!first || !block) throw new Error('missing mark or line')
  const x = first.x + first.width / 2
  await page.mouse.move(x, first.y + first.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, block.y + 50, { steps: 8 })
  await page.mouse.up()

  const anchors = () => page.evaluate(async () => {
    const { show } = await (window as unknown as CueWindow).cue.invoke('show.get')
    return show.scenes[0]?.cues.map((cue) => cue.script?.y ?? null)
  })
  await expect.poll(async () => (await anchors())?.[0]).toBeGreaterThan(0.1)
  const result = await anchors()
  expect(result?.[0]).toBe(result?.[1])
  expect(result?.[2]).toBeGreaterThan(result?.[0] as number)
  await expect(tags).toHaveCount(2)
})

test('scene script ranges are scoped, high contrast, and keep global cue anchors', async () => {
  const show = createShow('Script sections')
  const a = createScene('Observatory')
  const b = createScene('Lighthouse')
  const c = createScene('Curtain call')
  const first = createLightCue({ name: 'Observatory cue', script: { block: 3, y: 0 } })
  const second = createLightCue({ name: 'Lighthouse cue', script: { block: 7, y: 0 } })
  a.cues.push(first)
  b.cues.push(second)
  show.scenes = [a, b, c]
  show.script = { path: 'operator.txt', sceneRanges: { [a.id]: { start: 0, end: 4 }, [b.id]: { start: 4, end: 8 } } }
  writeFileSync(join(dir, 'operator.txt'), [
    'OBSERVATORY SCENE', 'ASTRONOMER:', '▸ STAGE  Opens the dome.', '    The stars are out.',
    'LIGHTHOUSE SCENE', 'KEEPER:', '◆ LIGHTS  Bring up the lantern.', '    The tide is coming in.',
  ].join('\n'))
  const file = join(dir, 'scenes.cueshow')
  writeFileSync(file, JSON.stringify(show))
  const page = await launch(file)
  await page.getByTestId('toggle-script').click()
  const pane = page.getByTestId('script-pane')
  const text = pane.getByTestId('script-text')
  const choose = (sceneId: string) => page.locator(`[data-testid="scene"][data-scene-id="${sceneId}"] [data-testid="scene-name"]`).click()
  const line = (block: number) => text.locator(`[data-block="${block}"]`)
  await choose(a.id)
  await expect(text).toContainText('OBSERVATORY SCENE')
  await expect(text).not.toContainText('LIGHTHOUSE SCENE')
  await expect(text).toHaveCSS('font-size', '21px')
  await expect(line(3).getByTestId('script-mark')).toHaveAttribute('data-cue-id', first.id)
  await expect(line(2)).toHaveClass(/op-stage/)
  const speaker = text.getByRole('button', { name: 'ASTRONOMER' })
  await expect(speaker).toHaveCSS('font-weight', '850')
  await speaker.click()
  await expect(speaker).toHaveAttribute('aria-pressed', 'true')
  await expect(line(3).getByTestId('script-mark')).toHaveAttribute('data-standby', 'true')
  await choose(b.id)
  await expect(text).not.toContainText('OBSERVATORY SCENE')
  await expect(text).toContainText('LIGHTHOUSE SCENE')
  await expect(line(6)).toHaveClass(/op-lights/)
  await expect(line(7).getByTestId('script-mark')).toHaveAttribute('data-cue-id', second.id)
  await choose(c.id)
  await expect(pane).toContainText('No script section for this scene.')
  await pane.getByTestId('script-whole').click()
  await expect(text).toContainText('OBSERVATORY SCENE')
  await expect(text).toContainText('LIGHTHOUSE SCENE')
  await pane.getByTestId('script-whole').click()
  await expect(text).toHaveCount(0)
})

test('teleprompter scrolls at the selected speed, pauses on scene changes and never presses GO', async () => {
  const show = createShow('Read-only operator scroll')
  const a = createScene('First')
  const b = createScene('Second')
  a.cues.push(createLightCue({ name: 'First look', script: { block: 1, y: 0 } }))
  b.cues.push(createLightCue({ name: 'Second look', script: { block: 101, y: 0 } }))
  show.scenes = [a, b]
  show.script = { path: 'long.txt', sceneRanges: { [a.id]: { start: 0, end: 100 }, [b.id]: { start: 100, end: 200 } } }
  writeFileSync(join(dir, 'long.txt'), Array.from({ length: 200 }, (_, n) => `A line of dialogue number ${n + 1}`).join('\n'))
  const file = join(dir, 'scroll.cueshow')
  writeFileSync(file, JSON.stringify(show))
  const page = await launch(file)
  await page.getByTestId('toggle-script').click()
  await page.getByTestId('teleprompter-mode').click()
  const speed = page.getByTestId('prompt-speed')
  const start = page.getByTestId('prompt-start-pause')
  const scroll = page.getByTestId('script-scroll')
  const top = () => scroll.evaluate((x) => x.scrollTop)
  await page.getByTestId('prompt-reset').click()
  await speed.focus()
  await page.keyboard.press('End')
  await expect(speed).toHaveValue('160')
  await start.click()
  await expect.poll(top).toBeGreaterThan(30)
  await start.click()
  await expect(start).toHaveText('Start scroll')
  const paused = await top()
  await page.waitForTimeout(200)
  expect(await top()).toBe(paused)
  await expect(page.getByTestId('playhead')).toContainText('First look')
  await expect(page.getByTestId('now-running')).toHaveText('Nothing playing')
  await start.click()
  await page.locator(`[data-testid="scene"][data-scene-id="${b.id}"] [data-testid="scene-name"]`).click()
  await expect(start).toHaveText('Start scroll')
  await expect.poll(top).toBe(0)
  await expect(page.getByTestId('now-running')).toHaveText('Nothing playing')

  // Panic freezes the current line, whether invoked by button or shortcut.
  for (const panic of [() => page.getByTestId('panic').click(), () => page.keyboard.press('Shift+Escape')]) {
    const from = await top()
    await start.click()
    await expect.poll(top).toBeGreaterThan(from)
    await panic()
    await expect(start).toHaveText('Start scroll')
    const afterPanic = await top()
    expect(afterPanic).toBeGreaterThan(from)
    await page.waitForTimeout(200)
    expect(await top()).toBe(afterPanic)
    await expect(page.getByTestId('teleprompter-mode')).toHaveAttribute('aria-pressed', 'true')
  }
})

test('teleprompter only auto-starts after the first running cue, with manual Start still available', async () => {
  const show = createShow('Auto-start operator scroll')
  const scene = createScene('First')
  const tone = createAudioCue({ name: 'Background bed', loop: true, script: { block: 1, y: 0 }, media: { path: join(root, 'examples/media/tone.ogg'), kind: 'audio', durationMs: 3000, width: null, height: null } })
  scene.cues.push(tone, createLightCue({ name: 'Next cue' }))
  show.scenes = [scene]
  show.script = { path: 'rehearsal.txt', sceneRanges: { [scene.id]: { start: 0, end: 180 } } }
  writeFileSync(join(dir, 'rehearsal.txt'), Array.from({ length: 180 }, (_, n) => `Rehearsal line ${n + 1}`).join('\n'))
  const file = join(dir, 'auto-scroll.cueshow')
  writeFileSync(file, JSON.stringify(show))
  const page = await launch(file)
  await page.getByTestId('toggle-script').click()
  await page.getByTestId('teleprompter-mode').click()
  const start = page.getByTestId('prompt-start-pause')
  await expect(page.getByTestId('prompt-auto')).toBeChecked()
  await page.locator(`[data-testid="cue-row"][data-cue-id="${tone.id}"] [data-testid="set-standby"]`).click()
  await expect(start).toHaveText('Start scroll')
  await expect(page.getByTestId('now-running')).toHaveText('Nothing playing')
  await page.getByTestId('go').click()
  await expect(page.getByTestId('now-running')).toContainText('Background bed')
  await expect(start).toHaveText('Pause scroll')
  await start.click()
  await expect(start).toHaveText('Start scroll')
  const scroll = page.getByTestId('script-scroll')
  const before = await scroll.evaluate((el) => el.scrollTop)
  await page.waitForTimeout(200)
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(before)
  await start.click()
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(before)
  await expect(page.getByTestId('playhead')).toContainText('Next cue')

  // Replay the first cue without leaving the scene. Queue alone must not start scrolling.
  await page.getByTestId('prompt-reset').click()
  await page.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.stopAll'))
  await expect(page.getByTestId('now-running')).toHaveText('Nothing playing')
  await page.locator(`[data-testid="cue-row"][data-cue-id="${tone.id}"] [data-testid="set-standby"]`).click()
  await expect(start).toHaveText('Start scroll')
  await page.getByTestId('go').click()
  await expect(page.getByTestId('now-running')).toContainText('Background bed')
  await expect(start).toHaveText('Pause scroll')
})

test('teleprompter remembers on and off between launches without resuming scroll', async () => {
  const show = createShow('Remember operator view')
  const scene = createScene('First')
  scene.cues.push(createLightCue({ name: 'First look' }))
  show.scenes = [scene]
  show.script = { path: 'operator.txt' }
  writeFileSync(join(dir, 'operator.txt'), Array.from({ length: 180 }, (_, n) => `Operator line ${n + 1}`).join('\n'))
  const file = join(dir, 'operator.cueshow')
  writeFileSync(file, JSON.stringify(show))

  let page = await launch(file)
  await page.getByTestId('toggle-script').click()
  const mode = () => page.getByTestId('teleprompter-mode')
  const start = () => page.getByTestId('prompt-start-pause')
  const top = () => page.getByTestId('script-scroll').evaluate((el) => el.scrollTop)
  await expect(mode()).toHaveAttribute('aria-pressed', 'false')
  await mode().click()
  await start().click()
  await expect.poll(top).toBeGreaterThan(0)
  await app?.close()

  page = await launch(file)
  await expect(mode()).toHaveAttribute('aria-pressed', 'true')
  await expect(start()).toHaveText('Start scroll')
  await expect.poll(top).toBe(0)
  await expect(page.getByTestId('now-running')).toHaveText('Nothing playing')
  await mode().click()
  await expect(start()).toHaveCount(0)
  await app?.close()

  page = await launch(file)
  await expect(mode()).toHaveAttribute('aria-pressed', 'false')
  await expect(start()).toHaveCount(0)
})
