// Media playback, main side (DESIGN.md 2, 5, 6). Electron wiring for the router in router.ts:
// the hidden audio window, one output window per video output, media.pick, probing, and the
// session permission policy. Set CUE_MEDIA=simulated to run the old simulated player instead
// (no windows, no sound), e.g. on a machine without a display.

import { app, dialog, screen, session, type BrowserWindow, type Session } from 'electron'
import type { RendererMediaCommand } from '../../shared/ipc'
import { isMediaCue, type MediaKind } from '../../shared/schema'
import type { MainContext, SliceRegister } from '../context'
import { allowDevice, allowPermission } from './permissions'
import { pickMedia, reprobeMedia } from './pick'
import type { DisplayGeometry, Placement } from './placement'
import { AUDIO_KEY, MediaRouter, outputTitle, type PlayerWindow, type PlayerWindowEvents, type WindowSpec } from './router'
import { startSimulatedPlayer } from './simulatedPlayer'

/** Output and audio windows are created once the control window has loaded (it must be the app's first window). */
const CONTROL_WAIT_MS = 10_000
/**
 * Quit asks every window to close at once (within the `app.quit()` call on Windows and Linux),
 * before the operator has answered the control window's question. Close requests this soon after
 * `before-quit` belong to that quit, not to someone closing a player window by hand.
 */
const QUIT_CLOSE_MS = 1_000

/**
 * playlist.pick / playlist.list: a playlist cue's folder. The path comes from the native dialog or
 * from main's copy of the show, never from a renderer. Registered with real and simulated players.
 */
function registerPlaylistIpc(ctx: MainContext): Array<() => void> {
  return [
    ctx.ipc.handle('playlist.pick', async (_payload, sender) => {
      const parent = ctx.windows.get('control')
      const opts = { title: 'Choose the playlist folder', properties: ['openDirectory' as const] }
      const owner = parent && parent.webContents === sender ? parent : null
      const picked = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts)
      const path = picked.canceled ? undefined : picked.filePaths[0]
      return path === undefined ? null : { path }
    }),
    ctx.ipc.handle('playlist.list', async ({ cueId }) => {
      await ctx.mediaPaths.settled()
      let folder: string | null | undefined
      for (const scene of ctx.show.current().scenes) {
        const cue = scene.cues.find((q) => q.id === cueId)
        if (cue) folder = cue.type === 'playlist' ? cue.folder : null
      }
      if (folder === undefined) return { ok: false, folder: null, error: 'The cue is not in the loaded show' }
      if (folder === null) return { ok: false, folder: null, error: 'No folder chosen' }
      const r = await ctx.media.playlistTracks(folder)
      return r.ok ? { ok: true, folder, tracks: r.tracks.map((t) => t.name), truncated: r.truncated } : { ok: false, folder, error: r.error }
    }),
  ]
}

export const register: SliceRegister = (ctx: MainContext) => {
  if (process.env['CUE_MEDIA'] === 'simulated') {
    const offPlaylist = registerPlaylistIpc(ctx)
    const offSim = startSimulatedPlayer({
      onCommand: (l) => ctx.media.onCommand(l),
      emit: (e) => ctx.engine.handleMediaEvent(e),
      paths: ctx.mediaPaths,
      log: ctx.log.child('media-sim'),
    })
    return () => {
      for (const off of offPlaylist) off()
      offSim()
    }
  }
  const log = ctx.log.child('media')
  const testHooks = process.env['CUE_TEST_HOOKS'] === '1'
  const disposers: Array<() => void> = []
  /** Shutdown has been accepted (the slice is being disposed). A Quit that is only being asked does not count. */
  let quitting = false
  let quitAskedAt = Number.NEGATIVE_INFINITY
  // The control window is the application: once it is gone the app is on its way out.
  const controlOpen = () => ctx.windows.get('control') !== null

  // ---- permissions: the main frame of our windows may pick speakers and read audio device labels; nothing else.
  const fromOurs = (contents: Electron.WebContents | null) => contents !== null && !contents.isDestroyed() && ctx.windows.roleOf(contents) !== null
  /** The request comes from the window's main frame, showing the window's own page (same origin). */
  const fromMainFrame = (contents: Electron.WebContents | null, isMainFrame: boolean | undefined, requestingUrl: string | undefined) => {
    if (contents === null || contents.isDestroyed() || isMainFrame !== true || requestingUrl === undefined) return false
    try {
      return new URL(requestingUrl).origin === new URL(contents.mainFrame.url).origin
    } catch {
      return false
    }
  }
  const roleOf = (contents: Electron.WebContents | null) => (contents === null || contents.isDestroyed() ? null : ctx.windows.roleOf(contents))
  const secure = (s: Session) => {
    s.setPermissionRequestHandler((contents, permission, callback, details) => {
      const mediaTypes = 'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : []
      const ok = allowPermission({
        permission,
        mediaTypes,
        fromOurWindow: fromOurs(contents),
        mainFrame: fromMainFrame(contents, details.isMainFrame, details.requestingUrl),
        kind: 'request',
        role: roleOf(contents),
      })
      if (!ok) log.warn(`denied permission request "${permission}"`)
      callback(ok)
    })
    s.setPermissionCheckHandler((contents, permission, _origin, details) => {
      const mediaTypes = typeof details.mediaType === 'string' ? [details.mediaType] : []
      return allowPermission({
        permission,
        mediaTypes,
        fromOurWindow: fromOurs(contents),
        mainFrame: fromMainFrame(contents, details.isMainFrame, details.requestingUrl),
        kind: 'check',
        role: roleOf(contents),
      })
    })
    s.setDevicePermissionHandler(() => allowDevice())
  }
  secure(session.defaultSession)
  const onSession = (s: Session) => secure(s)
  app.on('session-created', onSession)
  disposers.push(() => app.removeListener('session-created', onSession))

  // ---- windows
  const displays = (): DisplayGeometry[] => {
    const primary = screen.getPrimaryDisplay().id
    return screen.getAllDisplays().map((d) => ({ id: d.id, bounds: { ...d.bounds }, workArea: { ...d.workArea }, primary: d.id === primary }))
  }

  const createWindow = (spec: WindowSpec, events: PlayerWindowEvents): PlayerWindow => {
    const query: Record<string, string> = testHooks ? { testHooks: '1' } : {}
    let pendingPlacement: Placement | null = spec.kind === 'output' && spec.placement.mode === 'fullscreen' ? spec.placement : null
    let readyToPlace = spec.kind === 'audio'
    let win: BrowserWindow
    if (spec.kind === 'audio') {
      win = ctx.windows.create(AUDIO_KEY, 'audio', {
        query,
        window: { show: false, width: 320, height: 200, skipTaskbar: true, title: 'Cue Control audio', backgroundColor: '#000000' },
      })
    } else {
      const p = spec.placement
      win = ctx.windows.create(spec.key, 'output', {
        query: { ...query, outputId: spec.output.id },
        window: {
          show: false,
          title: outputTitle(spec.output),
          backgroundColor: '#000000',
          frame: p.mode === 'windowed',
          resizable: true,
          autoHideMenuBar: true,
          ...p.bounds,
          ...(p.mode === 'windowed' ? { minWidth: 160, minHeight: 90 } : {}),
        },
      })
      win.setMenuBarVisibility(false)
      win.once('ready-to-show', () => {
        if (win.isDestroyed()) return
        // Never steal focus from the control window.
        win.showInactive()
        readyToPlace = true
        applyPlacement()
      })
    }
    win.webContents.setBackgroundThrottling(false)
    let closedByUs = false
    let loaded = false
    const contents = win.webContents
    contents.on('did-finish-load', () => {
      loaded = true
      events.ready()
    })
    contents.on('did-start-loading', () => {
      if (!loaded) return
      loaded = false
      events.lost('page reloaded')
    })
    contents.on('render-process-gone', (_e, details) => events.gone(`crashed (${details.reason})`))
    contents.on('unresponsive', () => events.unresponsive())
    contents.on('responsive', () => events.responsive())
    // A Quit the operator has not confirmed (the control window is still there, asking or about to
    // close) must not take the players down: they would stop the show before the answer, and stay
    // gone if the answer is Cancel. Once the control window has closed, the quit it starts closes them.
    win.on('close', (event) => {
      if (!closedByUs && !quitting && controlOpen() && performance.now() - quitAskedAt < QUIT_CLOSE_MS) event.preventDefault()
    })
    win.on('closed', () => {
      if (!closedByUs && !quitting && controlOpen()) events.gone('was closed')
    })
    let transitioning = false
    const applyPlacement = (): void => {
      if (!readyToPlace || win.isDestroyed() || transitioning || pendingPlacement === null) return
      const transition = (on: boolean) => {
        transitioning = true
        const settled = () => {
          transitioning = false
          applyPlacement()
        }
        if (on) win.once('enter-full-screen', settled)
        else win.once('leave-full-screen', settled)
        win.setFullScreen(on)
      }
      if (process.platform === 'darwin' && win.isFullScreen()) {
        transition(false)
        return
      }
      const placement = pendingPlacement
      pendingPlacement = null
      if (win.isFullScreen()) win.setFullScreen(false)
      win.setBounds(placement.bounds)
      if (placement.mode === 'fullscreen') {
        if (process.platform === 'darwin') transition(true)
        else win.setFullScreen(true)
      }
    }
    return {
      send(cmd: RendererMediaCommand) {
        if (contents.isDestroyed()) throw new Error('The player window no longer has a renderer')
        ctx.ipc.send(contents, 'media.command', cmd)
      },
      probe(req) {
        if (!contents.isDestroyed()) ctx.ipc.send(contents, 'media.probe', req)
      },
      place(placement: Placement) {
        pendingPlacement = placement
        applyPlacement()
      },
      setTitle(title) {
        if (!win.isDestroyed()) win.setTitle(title)
      },
      close() {
        closedByUs = true
        if (win.isDestroyed()) return
        // A crashed or hung renderer may never answer `close`; destroy is immediate and final.
        win.destroy()
      },
    }
  }

  const router = new MediaRouter({
    createWindow,
    displays,
    show: () => ctx.show.current(),
    urlFor: (ref) => ctx.media.urlFor(ref),
    playlistTracks: (folder) => ctx.media.playlistTracks(folder),
    emit: (e) => ctx.engine.handleMediaEvent(e),
    log,
    clock: { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
  })

  disposers.push(ctx.media.onCommand((cmd) => router.handle(cmd)))
  // The only path from players to the engine: the router forwards an event only when it comes from
  // the window its instance was routed to.
  disposers.push(ctx.ipc.on('media.event', (e, sender) => router.onPlayerEvent(e, ctx.windows.roleOf(sender))))
  disposers.push(
    ctx.ipc.on('media.probeResult', (result, sender) => {
      if (ctx.windows.roleOf(sender) !== AUDIO_KEY) {
        log.warn('ignored a probe result that did not come from the audio window')
        return
      }
      router.onProbeResult(result)
    }),
  )
  disposers.push(ctx.show.on('changed', () => router.reconcile()))
  const onDisplays = () => router.reconcile()
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
    screen.on(ev as 'display-added', onDisplays)
    disposers.push(() => screen.removeListener(ev as 'display-added', onDisplays))
  }
  // `before-quit` is a request, not a decision: the control window may ask and the operator cancel.
  // The players stay recoverable until the slice is disposed (see `quitting`).
  const onQuit = () => {
    quitAskedAt = performance.now()
  }
  app.on('before-quit', onQuit)
  disposers.push(() => app.removeListener('before-quit', onQuit))

  // ---- media.pick / media.reprobe: probe through the audio window via a temporary cue-media URL
  const probeFile = async (absPath: string, k: MediaKind) => {
    const temp = ctx.media.temporaryUrl(absPath, k)
    if (temp === null) return { durationMs: null, width: null, height: null, error: 'Not a supported file type' }
    try {
      return await router.probe(temp.url, k)
    } finally {
      temp.release() // only after the (bounded) probe, retries included, has finished
    }
  }
  const offPick = ctx.ipc.handle('media.pick', async ({ kind }, sender) => {
    const parent = ctx.windows.get('control')
    return pickMedia(kind, {
      async showOpenDialog({ title, filters }) {
        const opts = { title, properties: ['openFile' as const], filters }
        const owner = parent && parent.webContents === sender ? parent : null
        const picked = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts)
        return picked.canceled ? null : (picked.filePaths[0] ?? null)
      },
      probe: probeFile,
      log,
    })
  })
  disposers.push(
    ctx.ipc.handle('media.reprobe', ({ cueId }) =>
      reprobeMedia(cueId, {
        findRef: (id) => {
          for (const scene of ctx.show.current().scenes) {
            for (const cue of scene.cues) if (cue.id === id) return isMediaCue(cue) ? cue.media : null
          }
          return null
        },
        resolve: (stored) => ctx.mediaPaths.resolve(stored),
        probe: probeFile,
        log,
      }),
    ),
  )
  disposers.push(offPick)
  disposers.push(...registerPlaylistIpc(ctx))


  // ---- start once the control window has loaded, painted and gone idle. It stays the app's
  // first window (the OS, and test tools, treat the first window as the main one), and the
  // operator UI is never competing with our windows while it boots. Commands that arrive before
  // the players are up are queued by the router (with lateByMs adjusted), so nothing is lost.
  let started = false
  let watching = false
  const startNow = () => {
    if (started || quitting) return
    started = true
    app.removeListener('browser-window-created', onWindow)
    clearTimeout(fallback)
    router.start()
  }
  const watchControl = () => {
    const control = ctx.windows.get('control')
    if (control === null || watching) return
    watching = true
    const contents = control.webContents
    const loaded = new Promise<void>((resolve) => {
      if (!contents.isLoading() && contents.getURL() !== '') resolve()
      else contents.once('did-finish-load', () => resolve())
    })
    const painted = new Promise<void>((resolve) => {
      if (control.isVisible()) resolve()
      else control.once('ready-to-show', () => resolve())
    })
    Promise.all([loaded, painted])
      // One round trip through the control renderer's main thread: it has finished booting.
      .then(() => (contents.isDestroyed() ? undefined : contents.executeJavaScript('0', false)))
      .then(
        () => setTimeout(startNow, 200),
        (err: unknown) => {
          log.warn('could not wait for the control window; opening media windows now', err)
          startNow()
        },
      )
  }
  // `browser-window-created` fires inside the BrowserWindow constructor, before the registry knows its role.
  const onWindow = () => setImmediate(watchControl)
  app.on('browser-window-created', onWindow)
  const fallback = setTimeout(() => {
    log.warn(`the control window was not ready within ${CONTROL_WAIT_MS} ms; opening media windows anyway`)
    startNow()
  }, CONTROL_WAIT_MS)
  watchControl()

  return () => {
    quitting = true
    clearTimeout(fallback)
    app.removeListener('browser-window-created', onWindow)
    for (const d of disposers.reverse()) {
      try {
        d()
      } catch (err) {
        log.error('media disposer failed', err)
      }
    }
    router.dispose()
  }
}
