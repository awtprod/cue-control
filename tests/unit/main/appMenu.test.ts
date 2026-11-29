import { describe, expect, it } from 'vitest'
import { appMenuTemplate } from '../../../src/main/appMenu'
import type { MenuCommand } from '../../../src/shared/ipc'

type Item = { label?: string; role?: string; submenu?: Item[]; accelerator?: string; registerAccelerator?: boolean; click?: () => void }

function flat(items: Item[]): Item[] {
  return items.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])])
}

describe('application menu (item 7)', () => {
  it('has no Reload, Force Reload or DevTools outside development', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      const items = flat(appMenuTemplate({ platform, development: false, run: () => undefined }) as Item[])
      expect(items.map((i) => i.role).filter(Boolean)).not.toEqual(expect.arrayContaining(['reload']))
      for (const role of ['reload', 'forceReload', 'toggleDevTools']) expect(items.some((i) => i.role === role), `${platform} ${role}`).toBe(false)
      expect(items.some((i) => /R$/.test(i.accelerator ?? '') || /I$/.test(i.accelerator ?? ''))).toBe(false)
    }
    const dev = flat(appMenuTemplate({ platform: 'linux', development: true, run: () => undefined }) as Item[])
    expect(dev.some((i) => i.role === 'reload')).toBe(true)
  })

  it('File and Edit run in the window through the app’s own handlers, without double-handled shortcuts', () => {
    const ran: MenuCommand[] = []
    const items = flat(appMenuTemplate({ platform: 'linux', development: false, run: (c) => ran.push(c) }) as Item[])
    for (const label of ['New Show', 'Open…', 'Save', 'Save As…', 'Undo', 'Redo']) {
      const item = items.find((i) => i.label === label)
      expect(item, label).toBeTruthy()
      expect(item?.registerAccelerator).toBe(false)
      item?.click?.()
    }
    expect(ran).toEqual(['new', 'open', 'save', 'saveAs', 'undo', 'redo'])
    for (const role of ['cut', 'copy', 'paste', 'selectAll']) expect(items.find((i) => i.role === role)?.registerAccelerator).toBe(false)
    expect(items.some((i) => i.role === 'quit')).toBe(true)
  })

  it('macOS has the app menu (with Quit) first', () => {
    const top = appMenuTemplate({ platform: 'darwin', development: false, run: () => undefined }) as Item[]
    expect(top[0]?.role).toBe('appMenu')
  })
})
