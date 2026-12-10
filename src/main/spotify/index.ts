// Spotify cues, main side (DESIGN.md 4.9). Cue Control cannot play Spotify audio itself (DRM); a
// Spotify cue remote-controls the operator's Spotify app through the Web API. This slice owns the
// machine's Spotify sign-in (never the renderers: tokens stay here), plays the engine's Spotify
// commands, and answers the control window's Setup and Inspector.

import { join } from 'node:path'
import { app, net, safeStorage, shell } from 'electron'
import type { MainContext, SliceRegister } from '../context'
import { spotifyUrls, type FetchLike } from './api'
import { abortableSleep, SpotifyPlayer } from './player'
import { SpotifyService } from './service'
import { SPOTIFY_FILE, SpotifyStore } from './store'

/** How long quitting waits for Spotify to pause what a cue is playing. */
const QUIT_PAUSE_MS = 2_000

export const register: SliceRegister = (ctx: MainContext) => {
  const log = ctx.log.child('spotify')
  const disposers: Array<() => void> = []
  const urls = spotifyUrls(process.env, (m) => log.warn(m), app.isPackaged)
  if (urls.api !== 'https://api.spotify.com/v1') log.warn(`using a test Spotify server at ${urls.api}`)

  const store = new SpotifyStore({
    filePath: join(app.getPath('userData'), SPOTIFY_FILE),
    secrets: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (cipher) => safeStorage.decryptString(cipher),
    },
    warn: (m) => log.warn(m),
  })
  // Electron's network stack (system proxy settings, certificates), not Node's.
  const fetch: FetchLike = (url, init) => net.fetch(url, init)
  const service = new SpotifyService({
    fetch,
    urls,
    store,
    // Looked up at call time, so a test can stand in for the browser.
    openExternal: (url) => shell.openExternal(url),
    publish: (status) => ctx.ipc.broadcast('spotify.status', status, (role) => role === 'control'),
    now: () => Date.now(),
    log,
  })
  const player = new SpotifyPlayer({
    api: service.session,
    report: (instanceId, message, severity) => ctx.engine.spotifyProblem(instanceId, message, severity),
    devices: (devices) => service.setDevices(devices),
    now: () => ctx.clock(),
    rate: service.session.rate,
    sleep: abortableSleep,
    log,
  })
  service.start()
  disposers.push(ctx.engineEvents.onSpotify((cmd) => player.handle(cmd)))

  const fromControl = (sender: Electron.WebContents) => ctx.windows.roleOf(sender) === 'control'
  const notAllowed = 'Only the control window may use Spotify.'
  disposers.push(ctx.ipc.handle('spotify.status', () => service.current()))
  disposers.push(ctx.ipc.handle('spotify.setClientId', ({ clientId }, sender) => (fromControl(sender) ? service.setClientId(clientId) : service.current())))
  disposers.push(ctx.ipc.handle('spotify.connect', (_p, sender) => (fromControl(sender) ? service.connect() : { ok: false, error: notAllowed, status: service.current() })))
  disposers.push(ctx.ipc.handle('spotify.cancelConnect', (_p, sender) => (fromControl(sender) ? service.cancelConnect() : undefined)))
  disposers.push(ctx.ipc.handle('spotify.disconnect', (_p, sender) => (fromControl(sender) ? service.disconnect() : service.current())))
  disposers.push(ctx.ipc.handle('spotify.devices', (_p, sender) => (fromControl(sender) ? service.refreshDevices() : service.current())))
  disposers.push(ctx.ipc.handle('spotify.lookup', ({ uris }, sender) => (fromControl(sender) ? service.lookup(uris) : {})))
  disposers.push(
    ctx.ipc.handle(
      'spotify.test',
      ({ cue }, sender) => {
        if (!fromControl(sender)) return { ok: false, error: notAllowed }
        if (ctx.engine.status().instances.some((i) => i.type === 'spotify')) return { ok: false, error: 'A Spotify cue is running: test when it has finished.' }
        if (!service.session.connected) return { ok: false, error: 'Spotify is not connected on this computer: Connect in Setup > Spotify.' }
        return player.test(cue)
      },
      { onInvalid: (error) => ({ ok: false, error }) },
    ),
  )
  disposers.push(ctx.ipc.handle('spotify.testStop', (_p, sender) => (fromControl(sender) ? player.testStop() : { ok: false, error: notAllowed })))

  return async () => {
    for (const d of disposers.reverse()) {
      try {
        d()
      } catch (err) {
        log.error('spotify disposer failed', err)
      }
    }
    service.dispose()
    // Quitting while a cue plays (or is being started): pause it, so Spotify does not play on
    // after Cue Control has gone.
    if (player.playing) {
      await Promise.race([player.shutdown(), new Promise((r) => setTimeout(r, QUIT_PAUSE_MS))])
    }
    player.dispose()
  }
}
