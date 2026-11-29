// The application menu (DESIGN.md 6). Electron's default menu would offer Reload and DevTools, and a
// reload drops the operator window's pending edits while cues keep running. File and Edit actions
// are sent to the control window, which runs them through the same handlers as its buttons (with
// the same Show-mode and rejected-change rules). Their keyboard shortcuts are handled by the page
// itself, so the menu shows them without registering them (no double handling).

import type { MenuItemConstructorOptions } from 'electron'
import type { MenuCommand } from '../shared/ipc'

export interface AppMenuOptions {
  platform: NodeJS.Platform
  /** Development build (electron-vite dev): adds View with Reload and DevTools. */
  development: boolean
  run(command: MenuCommand): void
}

export function appMenuTemplate(opts: AppMenuOptions): MenuItemConstructorOptions[] {
  const mac = opts.platform === 'darwin'
  const item = (label: string, command: MenuCommand, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    click: () => opts.run(command),
    ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
  })
  const template: MenuItemConstructorOptions[] = []
  if (mac) template.push({ role: 'appMenu' })
  template.push({
    label: 'File',
    submenu: [
      item('New Show', 'new', 'CmdOrCtrl+N'),
      item('Open…', 'open', 'CmdOrCtrl+O'),
      { type: 'separator' },
      item('Save', 'save', 'CmdOrCtrl+S'),
      item('Save As…', 'saveAs', 'CmdOrCtrl+Shift+S'),
      ...(mac ? [] : ([{ type: 'separator' }, { role: 'quit' }] as MenuItemConstructorOptions[])),
    ],
  })
  template.push({
    label: 'Edit',
    submenu: [
      item('Undo', 'undo', 'CmdOrCtrl+Z'),
      item('Redo', 'redo', mac ? 'CmdOrCtrl+Shift+Z' : 'CmdOrCtrl+Y'),
      { type: 'separator' },
      { role: 'cut', registerAccelerator: false },
      { role: 'copy', registerAccelerator: false },
      { role: 'paste', registerAccelerator: false },
      { role: 'selectAll', registerAccelerator: false },
    ],
  })
  if (opts.development) {
    template.push({ label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }] })
  }
  template.push({ role: 'windowMenu' })
  template.push({ role: 'help', submenu: [item('Keyboard Shortcuts', 'shortcuts')] })
  return template
}
