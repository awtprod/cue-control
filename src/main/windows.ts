import { join } from 'node:path'
import { BrowserWindow, type WebContents } from 'electron'
import type { CreateWindowOptions, Logger, RendererPage, WindowRegistry } from './context'

export function createWindowRegistry(log: Logger): WindowRegistry {
  const byRole = new Map<string, BrowserWindow>()
  const preload = join(__dirname, '../preload/index.js')
  const devUrl = process.env['ELECTRON_RENDERER_URL']

  const registry: WindowRegistry = {
    create(role: string, page: RendererPage, options: CreateWindowOptions = {}) {
      const existing = byRole.get(role)
      if (existing && !existing.isDestroyed()) throw new Error(`A window with role "${role}" already exists`)
      const win = new BrowserWindow({
        show: false,
        ...options.window,
        webPreferences: {
          preload,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
          spellcheck: false,
          // Hidden player windows and the control window must keep their timers running at full rate.
          backgroundThrottling: false,
        },
      })
      byRole.set(role, win)
      win.on('closed', () => {
        if (byRole.get(role) === win) byRole.delete(role)
      })
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (event, url) => {
        if (url !== win.webContents.getURL()) {
          event.preventDefault()
          log.warn(`blocked navigation of ${role} to ${url}`)
        }
      })
      win.webContents.on('render-process-gone', (_e, details) => log.error(`${role} renderer gone: ${details.reason}`))
      const query = options.query ?? {}
      const load =
        devUrl !== undefined
          ? win.loadURL(`${devUrl}/${page}/index.html${Object.keys(query).length > 0 ? `?${new URLSearchParams(query).toString()}` : ''}`)
          : win.loadFile(join(__dirname, `../renderer/${page}/index.html`), { query })
      load.catch((err: unknown) => log.error(`failed to load ${page} page for ${role}`, err))
      return win
    },
    get(role) {
      const w = byRole.get(role)
      return w && !w.isDestroyed() ? w : null
    },
    roleOf(contents: WebContents) {
      for (const [role, w] of byRole) if (!w.isDestroyed() && w.webContents === contents) return role
      return null
    },
    all() {
      return [...byRole].filter(([, w]) => !w.isDestroyed()).map(([role, window]) => ({ role, window }))
    },
  }
  return registry
}
