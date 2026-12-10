// Spotify cues end to end (DESIGN.md 4.9), against a fake Spotify accounts service and Web API on
// 127.0.0.1 (tests/support/fakeSpotify.ts): no Spotify account is involved. The test stands in for
// the browser: main's `shell.openExternal` is replaced so the sign-in URL comes back here, and this
// process follows the fake's redirect to the app's own loopback listener, as a browser would.
// Then GO starts the playlist with the right request, and the next GO fades the volume and pauses.
//
// Screenshots of the Setup tab and the Inspector go to CUE_E2E_SHOTS when it is set.

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { FakeSpotify } from '../support/fakeSpotify'

const root = join(__dirname, '../..')
const ID = '37i9dQZF1DXcBWIGoYBM5M'
let app: ElectronApplication | undefined
let tmp: string | undefined
let fake: FakeSpotify | undefined

test.afterEach(async () => {
  const a = app
  app = undefined
  if (a) {
    let proc: ReturnType<ElectronApplication['process']> | null
    try {
      proc = a.process()
    } catch {
      proc = null
    }
    const closed = a.close()
    const done = await Promise.race([closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))])
    if (!done && proc !== null && proc.exitCode === null) {
      if (process.platform === 'win32' && proc.pid !== undefined) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
      else proc.kill('SIGKILL')
      closed.catch(() => undefined)
    }
  }
  await fake?.stop()
  fake = undefined
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  tmp = undefined
})

function writeShow(): string {
  tmp = mkdtempSync(join(tmpdir(), 'cue-spotify-e2e-'))
  const show = {
    version: 1,
    id: 'spotify-e2e',
    name: 'Spotify e2e',
    scenes: [
      {
        id: 'scene-1',
        name: 'Walk-in',
        cues: [
          {
            id: 'walk-in',
            number: '1',
            name: 'Walk-in music',
            type: 'spotify',
            start: { trigger: 'go' },
            timing: { fadeInMs: 1_000, fadeOutMs: 1_500 },
            release: { on: 'next-go' },
            // A pasted web link: the show loads it as a spotify: URI.
            playlist: `https://open.spotify.com/playlist/${ID}?si=0123abcd`,
            volumePercent: 60,
          },
        ],
      },
    ],
  }
  const file = join(tmp, 'spotify.cueshow')
  writeFileSync(file, JSON.stringify(show, null, 2))
  return file
}

async function launch(f: FakeSpotify): Promise<Page> {
  const show = writeShow()
  app = await electron.launch({
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${join(tmp as string, 'profile')}`, '--show', show],
    cwd: root,
    env: { ...process.env, CUE_SPOTIFY_ACCOUNTS_URL: f.accountsUrl, CUE_SPOTIFY_API_URL: f.apiUrl, ELECTRON_ENABLE_LOGGING: '1' },
  })
  const a = app
  await expect.poll(() => a.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = a.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await expect(control.getByTestId('show-name')).toBeVisible()
  // The browser: main hands the sign-in URL here instead of opening it.
  await a.evaluate(({ shell }) => {
    const g = globalThis as { __openedUrls?: string[] }
    g.__openedUrls = []
    shell.openExternal = (url: string) => {
      g.__openedUrls?.push(url)
      return Promise.resolve()
    }
  })
  return control
}

const opened = () => (app as ElectronApplication).evaluate(() => (globalThis as { __openedUrls?: string[] }).__openedUrls ?? [])

async function shot(page: Page | ReturnType<Page['getByTestId']>, name: string): Promise<void> {
  const dir = process.env['CUE_E2E_SHOTS']
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: join(dir, name) })
}

test('connect through the browser sign-in, GO starts the playlist, the next GO fades Spotify down and pauses', async () => {
  fake = new FakeSpotify()
  await fake.start()
  const f = fake
  const page = await launch(f)
  await (app as ElectronApplication).evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((x) => x.webContents.getURL().includes('/renderer/control/'))
      ?.setContentSize(1400, 900)
  })

  // Not set up yet: the cue says so, and so does the file bar.
  await expect(page.getByTestId('spotify-indicator')).toHaveAttribute('data-state', 'no-client-id')
  await expect(page.getByTestId('cue-row').getByTestId('cue-problem')).toHaveAttribute('aria-label', /not set up on this computer/)

  // Setup > Spotify: the exact redirect URI, the Client ID, Connect.
  await page.getByTestId('open-setup').click()
  await page.getByTestId('setup-tab-spotify').click()
  await expect(page.getByTestId('spotify-redirect-uri')).toHaveValue('http://127.0.0.1:43819/callback')
  await expect(page.getByTestId('spotify-connect')).toBeDisabled()
  await page.getByTestId('spotify-client-id').fill(f.clientId)
  await page.getByTestId('spotify-client-id').press('Enter')
  await expect(page.getByTestId('spotify-setup-status')).toHaveAttribute('data-state', 'disconnected')
  await page.getByTestId('spotify-connect').click()
  await expect(page.getByTestId('spotify-setup-status')).toHaveAttribute('data-state', 'connecting')
  await expect.poll(async () => (await opened()).length).toBe(1)
  const authorizeUrl = new URL((await opened())[0] as string)
  expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(`${f.accountsUrl}/authorize`)
  expect(authorizeUrl.searchParams.get('client_id')).toBe(f.clientId)
  expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256')
  const redirect = new URL(authorizeUrl.searchParams.get('redirect_uri') ?? '')
  expect(redirect.hostname).toBe('127.0.0.1')
  expect(redirect.pathname).toBe('/callback')

  // A forged redirect (wrong state) is refused and changes nothing.
  const forged = await fetch(`${redirect.origin}/callback?code=forged&state=forged`)
  expect(forged.status).toBe(400)
  await expect(page.getByTestId('spotify-setup-status')).toHaveAttribute('data-state', 'connecting')

  // The browser: Spotify's page redirects to the app's loopback listener.
  const toSpotify = await fetch(authorizeUrl, { redirect: 'manual' })
  expect(toSpotify.status).toBe(302)
  const back = await fetch(toSpotify.headers.get('location') as string)
  expect(back.status).toBe(200)
  expect(await back.text()).toContain('You can close this tab')
  await expect(page.getByTestId('spotify-setup-status')).toHaveText('Connected as Test Listener (Premium)')
  await expect(page.getByTestId('spotify-device')).toHaveCount(2)
  expect(f.tokenCalls).toEqual([{ grant: 'authorization_code' }])
  // The listener is gone.
  await expect(fetch(`${redirect.origin}/callback`)).rejects.toThrow()
  await shot(page.getByTestId('setup'), 'spotify-setup.png')
  await page.getByTestId('dialog-close').click()

  // The cue list names the playlist; the problem is gone.
  const row = page.getByTestId('cue-row')
  await expect(row.locator('.cell.target')).toHaveText('Playlist 37i9 → active device')
  await expect(row.getByTestId('cue-problem')).toHaveCount(0)
  await expect(page.getByTestId('spotify-indicator')).toHaveAttribute('data-state', 'connected')
  await row.getByTestId('cue-name').click()
  await expect(page.getByTestId('spotify-section')).toBeVisible()
  await expect(page.getByTestId('spotify-playlist')).toHaveValue(`spotify:playlist:${ID}`)
  await expect(page.getByTestId('spotify-playlist-info')).toHaveText(`Playlist “Playlist 37i9” (spotify:playlist:${ID})`)
  await expect(page.getByTestId('spotify-how')).toContainText('Fades are stepped')
  await expect(page.getByTestId('spotify-how')).toContainText('whatever device Spotify plays on')
  await shot(page.getByTestId('inspector'), 'spotify-inspector.png')
  await page.getByTestId('ending-sentence').scrollIntoViewIfNeeded()
  await expect(page.getByTestId('ending-sentence')).toHaveText(
    'Plays its playlist on repeat until the next GO. Then Spotify’s volume steps down over 1.5 s and it pauses. Another Spotify cue starting takes over without a pause.',
  )
  await shot(page.getByTestId('spotify-section'), 'spotify-inspector-section.png')

  // GO: device, shuffle, repeat, volume 0 (it fades in), then play the context.
  const before = f.requests.length
  await page.getByTestId('go').click()
  await expect.poll(() => f.calls().includes('PUT /me/player/play?device_id=dev-laptop')).toBe(true)
  const started = f.requests.slice(before).filter((r) => r.path.startsWith('/v1/'))
  expect(started.slice(0, 5).map((r) => `${r.method} ${r.path.slice(3)}`)).toEqual(['GET /me/player/devices', 'PUT /me/player/shuffle', 'PUT /me/player/repeat', 'PUT /me/player/volume', 'PUT /me/player/play'])
  expect(started[2]?.query).toEqual({ state: 'context', device_id: 'dev-laptop' })
  expect(started[3]?.query).toEqual({ volume_percent: '0', device_id: 'dev-laptop' })
  expect(started[4]?.body).toEqual({ context_uri: `spotify:playlist:${ID}`, offset: { position: 0 }, position_ms: 0 })
  await expect.poll(() => f.devices[0]?.volume, { timeout: 5_000 }).toBe(60)
  await expect(page.getByTestId('instance')).toHaveAttribute('data-state', 'running')
  expect(f.player).toMatchObject({ playing: true, contextUri: `spotify:playlist:${ID}`, repeat: 'context' })

  // The next GO: stepped fade to 0 over 1.5 s (at most 4 a second), pause, then the volume back to 60.
  const mark = f.requests.length
  await page.getByTestId('go').click()
  await expect.poll(() => f.player.playing, { timeout: 5_000 }).toBe(false)
  await expect.poll(() => f.devices[0]?.volume, { timeout: 5_000 }).toBe(60)
  const out = f.requests.slice(mark).filter((r) => r.path === '/v1/me/player/volume' || r.path === '/v1/me/player/pause')
  const pauseAt = out.findIndex((r) => r.path === '/v1/me/player/pause')
  const steps = out.slice(0, pauseAt)
  expect(steps.length).toBeGreaterThanOrEqual(3)
  expect(Number(steps.at(-1)?.query['volume_percent'])).toBe(0)
  for (let i = 1; i < steps.length; i++) {
    expect(Number(steps[i]?.query['volume_percent'])).toBeLessThan(Number(steps[i - 1]?.query['volume_percent']))
    expect((steps[i]?.at ?? 0) - (steps[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(240)
  }
  expect(out.slice(pauseAt + 1).map((r) => r.query['volume_percent'])).toEqual(['60'])
  await expect(page.getByTestId('instance')).toHaveCount(0)
})

test('Premium required: the cue ends at once and the operator sees why', async () => {
  fake = new FakeSpotify()
  await fake.start()
  const f = fake
  const page = await launch(f)
  await page.getByTestId('open-setup').click()
  await page.getByTestId('setup-tab-spotify').click()
  await page.getByTestId('spotify-client-id').fill(f.clientId)
  await page.getByTestId('spotify-client-id').press('Enter')
  await page.getByTestId('spotify-connect').click()
  await expect.poll(async () => (await opened()).length).toBe(1)
  const toSpotify = await fetch((await opened())[0] as string, { redirect: 'manual' })
  await fetch(toSpotify.headers.get('location') as string)
  await expect(page.getByTestId('spotify-setup-status')).toHaveAttribute('data-state', 'connected')
  await page.getByTestId('dialog-close').click()
  f.premium = false
  await page.getByTestId('go').click()
  await expect(page.getByTestId('engine-error')).toContainText('Spotify Premium is required to control playback from Cue Control.')
  await expect(page.getByTestId('instance')).toHaveCount(0)
})
