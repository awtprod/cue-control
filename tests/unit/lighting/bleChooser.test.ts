import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const dialogResponse = { response: 0 }
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showMessageBox: vi.fn(() => Promise.resolve(dialogResponse)) },
}))

const { attachBleChooser, CHOOSER_TIMEOUT_MS } = await import('../../../src/main/lighting/bleChooser')
import type { BleDeviceList } from '../../../src/shared/ipc'
import type { WebContents } from 'electron'
import { testLogger } from './helpers'

type PairingHandler = ((details: { deviceId: string; pairingKind: string; frame: unknown; pin?: string }, cb: (r: { confirmed: boolean }) => void) => void) | null

class FakeContents extends EventEmitter {
  destroyed = false
  readonly mainFrame = { name: 'main' }
  pairing: PairingHandler = null
  readonly session = { setBluetoothPairingHandler: (h: PairingHandler) => (this.pairing = h) }
  isDestroyed() {
    return this.destroyed
  }
  /** What Electron does when the window's page calls navigator.bluetooth.requestDevice() and scans. */
  scan(devices: Array<{ deviceId: string; deviceName: string }>, callback: (id: string) => void) {
    const event = { preventDefault: vi.fn() }
    this.emit('select-bluetooth-device', event, devices, callback)
    return event
  }
  navigate(isMainFrame: boolean, isSameDocument = false) {
    this.emit('did-start-navigation', { isMainFrame, isSameDocument, url: 'file:///control/index.html' }, 'file:///control/index.html', isSameDocument, isMainFrame)
  }
}

const LISTENED = ['select-bluetooth-device', 'did-start-navigation', 'render-process-gone', 'destroyed'] as const

function setup() {
  const contents = new FakeContents()
  const lists: BleDeviceList[] = []
  const chooser = attachBleChooser(contents as unknown as WebContents, (l) => lists.push(l), testLogger())
  return { contents, lists, chooser, wc: contents as unknown as WebContents }
}

const devices = [
  { deviceId: 'd1', deviceName: 'NW-RGB660' },
  { deviceId: 'd2', deviceName: '' },
]

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('bleChooser', () => {
  it('forwards scan results and calls the callback exactly once with the chosen device', () => {
    const { contents, lists, chooser, wc } = setup()
    const cb = vi.fn()
    const event = contents.scan(devices, cb)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(lists.at(-1)).toEqual({ requestId: 1, devices: [{ deviceId: 'd1', deviceName: 'NW-RGB660' }, { deviceId: 'd2', deviceName: '(unnamed device)' }], done: false })
    chooser.choose(wc, 1, 'd1')
    chooser.choose(wc, 1, 'd1')
    expect(cb.mock.calls).toEqual([['d1']])
    expect(lists.at(-1)).toEqual({ requestId: 1, devices: [], done: true })
  })

  it('uses the latest callback of a request that keeps scanning', () => {
    const { contents, chooser, wc } = setup()
    const first = vi.fn()
    const second = vi.fn()
    contents.scan(devices.slice(0, 1), first)
    contents.scan(devices, second)
    chooser.choose(wc, 1, 'd2')
    expect(first).not.toHaveBeenCalled()
    expect(second.mock.calls).toEqual([['d2']])
  })

  it('cancel answers with an empty id once', () => {
    const { contents, chooser, wc } = setup()
    const cb = vi.fn()
    contents.scan(devices, cb)
    chooser.choose(wc, 1, null)
    expect(cb.mock.calls).toEqual([['']])
  })

  it('ignores a device id that was not offered, a stale request id and another sender', () => {
    const { contents, chooser, wc } = setup()
    const cb = vi.fn()
    contents.scan(devices, cb)
    chooser.choose(wc, 1, 'not-offered')
    chooser.choose(wc, 99, 'd1')
    chooser.choose(new FakeContents() as unknown as WebContents, 1, 'd1')
    expect(cb).not.toHaveBeenCalled()
    chooser.choose(wc, 1, 'd1')
    expect(cb.mock.calls).toEqual([['d1']])
  })

  it('times out once, then a new request gets a new id', () => {
    const { contents, lists, chooser, wc } = setup()
    const cb = vi.fn()
    contents.scan(devices, cb)
    vi.advanceTimersByTime(CHOOSER_TIMEOUT_MS - 1)
    expect(cb).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(cb.mock.calls).toEqual([['']])
    chooser.choose(wc, 1, 'd1')
    expect(cb).toHaveBeenCalledTimes(1)
    contents.scan(devices, vi.fn())
    expect(lists.at(-1)?.requestId).toBe(2)
  })

  it('a reload of the main frame cancels the pending request once and clears its timer', () => {
    const { contents, chooser, wc } = setup()
    const old = vi.fn()
    contents.scan(devices, old)
    contents.navigate(false) // a subframe navigating changes nothing
    contents.navigate(true, true) // nor does a same-document navigation
    expect(old).not.toHaveBeenCalled()
    contents.navigate(true)
    expect(old.mock.calls).toEqual([['']])
    expect(vi.getTimerCount()).toBe(0)
    // The reloaded page asks again: a fresh id; the old id is refused.
    const fresh = vi.fn()
    contents.scan(devices, fresh)
    chooser.choose(wc, 1, 'd1')
    expect(fresh).not.toHaveBeenCalled()
    chooser.choose(wc, 2, 'd1')
    expect(fresh.mock.calls).toEqual([['d1']])
    expect(old).toHaveBeenCalledTimes(1)
  })

  it('a renderer crash or the window closing cancels the pending request once', () => {
    for (const end of ['render-process-gone', 'destroyed'] as const) {
      const { contents, lists } = setup()
      const cb = vi.fn()
      contents.scan(devices, cb)
      if (end === 'destroyed') contents.destroyed = true
      contents.emit(end, {}, { reason: 'crashed' })
      expect(cb.mock.calls).toEqual([['']])
      expect(vi.getTimerCount()).toBe(0)
      if (end === 'destroyed') expect(lists.at(-1)?.done).toBe(false) // nothing sent to a destroyed window
    }
  })

  it('dispose cancels a pending request once and removes every listener and the pairing handler', () => {
    const { contents, chooser } = setup()
    const cb = vi.fn()
    contents.scan(devices, cb)
    expect(contents.pairing).not.toBeNull()
    for (const e of LISTENED) expect(contents.listenerCount(e)).toBe(1)
    chooser.dispose()
    chooser.dispose()
    expect(cb.mock.calls).toEqual([['']])
    for (const e of LISTENED) expect(contents.listenerCount(e)).toBe(0)
    expect(contents.pairing).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pairing: refused for other frames and PIN entry, confirmed by the operator for the control window', async () => {
    const { contents } = setup()
    const answer = (frame: unknown, pairingKind: string) =>
      new Promise<{ confirmed: boolean }>((resolve) => contents.pairing?.({ deviceId: 'd1', pairingKind, frame }, resolve))
    expect(await answer({ name: 'sub' }, 'confirm')).toEqual({ confirmed: false })
    expect(await answer(contents.mainFrame, 'providePin')).toEqual({ confirmed: false })
    vi.useRealTimers()
    expect(await answer(contents.mainFrame, 'confirm')).toEqual({ confirmed: true })
  })
})
