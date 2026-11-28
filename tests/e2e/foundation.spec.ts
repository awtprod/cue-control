import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'

const root = join(__dirname, '../..')
const demo = join(root, 'examples/demo.cueshow')
let app: ElectronApplication | undefined
let profile: string | undefined

test.afterEach(async () => {
  await app?.close()
  app = undefined
  if (profile) rmSync(profile, { recursive: true, force: true })
  profile = undefined
})

test('GO runs the first step of the demo show end to end', async () => {
  // Own profile: the single-instance lock is per profile, so another running copy cannot swallow this launch.
  profile = mkdtempSync(join(tmpdir(), 'cue-foundation-e2e-'))
  app = await electron.launch({
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${profile}`, '--show', demo],
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
  })
  // The control window by its page, not by which window happened to open first.
  const launched = app
  await expect.poll(() => launched.windows().some((w) => w.url().includes('/renderer/control/'))).toBe(true)
  const page = launched.windows().find((w) => w.url().includes('/renderer/control/'))!
  await expect(page.getByTestId('show-name')).toHaveText('The Lighthouse Keeper (demo)')
  await expect(page.getByTestId('scene')).toHaveCount(3)
  await expect(page.getByTestId('playhead')).toHaveText('1 House music')
  await expect(page.getByTestId('cue-row')).toHaveCount(3)

  await page.getByTestId('go').click()

  // Instances appear...
  const music = page.locator('[data-testid="instance"][data-cue-id="cue-house-music"]')
  const wash = page.locator('[data-testid="instance"][data-cue-id="cue-preshow-wash"]')
  await expect(music).toBeVisible()
  await expect(wash).toBeVisible()
  // ...the playhead advanced to the next scene's first step...
  await expect(page.getByTestId('playhead')).toHaveText('10 Opening clip')

  // ...they progress: elapsed time grows and the wash reaches full...
  const firstElapsed = Number(await music.getAttribute('data-elapsed'))
  await expect.poll(async () => Number(await music.getAttribute('data-elapsed')), { timeout: 3_000 }).toBeGreaterThan(firstElapsed + 300)
  await expect(wash).toHaveAttribute('data-state', 'running', { timeout: 3_000 })
  await expect(wash).toHaveAttribute('data-level', '1.000')

  await expect(music.getByTestId('remaining')).toHaveText(/^\d+\.\d s left$/)

  // The Content-Security-Policy is enforced: an injected inline script does not run.
  const inlineRan = await page.evaluate(() => {
    const s = document.createElement('script')
    s.textContent = 'window.__cspProbe = true'
    document.head.append(s)
    return (window as unknown as { __cspProbe?: boolean }).__cspProbe === true
  })
  expect(inlineRan).toBe(false)

  mkdirSync(join(root, 'artifacts'), { recursive: true })
  await page.screenshot({ path: join(root, 'artifacts/foundation-control.png') })

  // ...the after-previous logo follows the wash...
  const logo = page.locator('[data-testid="instance"][data-cue-id="cue-logo"]')
  await expect(logo).toBeVisible({ timeout: 5_000 })

  // ...and everything finishes on its own.
  await expect(page.getByTestId('instance')).toHaveCount(0, { timeout: 10_000 })
  await expect(page.getByTestId('engine-error')).toHaveCount(0)
})
