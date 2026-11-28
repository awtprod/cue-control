// Electron's Web Bluetooth device selection, scoped to the control window.
//
// navigator.bluetooth.requestDevice() in the control window makes Electron emit
// 'select-bluetooth-device' on that window's webContents, repeatedly, as the scan finds devices.
// We forward each list as `ble.devices`; the operator picks one in the bridge's panel, which
// answers with `ble.chooseDevice`. Only a deviceId from the list we last sent is accepted. A
// request nobody answers is cancelled after CHOOSER_TIMEOUT_MS. Pairing prompts (Windows/Linux)
// are confirmed by the operator in a native dialog; PIN entry is not supported.

import { BrowserWindow, dialog, type Event as ElectronEvent, type WebContents } from 'electron'
import type { BleDeviceList } from '../../shared/ipc'
import type { Logger } from '../context'

export const CHOOSER_TIMEOUT_MS = 60_000
const MAX_DEVICES = 200

interface Pending {
  requestId: number
  callback: (deviceId: string) => void
  deviceIds: Set<string>
  timer: NodeJS.Timeout
}

export interface BleChooser {
  /** `ble.chooseDevice` from the control window. */
  choose(sender: WebContents, requestId: number, deviceId: string | null): void
  dispose(): void
}

export function attachBleChooser(
  contents: WebContents,
  send: (list: BleDeviceList) => void,
  log: Logger,
): BleChooser {
  let pending: Pending | null = null
  let nextRequestId = 1

  /** Answer the pending request exactly once and clear its timer. `notify`: tell the page it is done. */
  const finish = (deviceId: string, notify = true) => {
    const p = pending
    if (p === null) return
    pending = null
    clearTimeout(p.timer)
    try {
      p.callback(deviceId)
    } catch (err) {
      log.error('bluetooth chooser callback threw', err)
    }
    if (notify && !contents.isDestroyed()) send({ requestId: p.requestId, devices: [], done: true })
  }

  const onSelect = (event: ElectronEvent, devices: Electron.BluetoothDevice[], callback: (deviceId: string) => void) => {
    event.preventDefault() // otherwise Electron picks the first device on its own
    if (pending === null) {
      const requestId = nextRequestId++
      pending = {
        requestId,
        callback,
        deviceIds: new Set(),
        timer: setTimeout(() => {
          log.warn('bluetooth device chooser timed out')
          finish('')
        }, CHOOSER_TIMEOUT_MS),
      }
    }
    pending.callback = callback
    const list = devices.slice(0, MAX_DEVICES).map((d) => ({ deviceId: d.deviceId, deviceName: d.deviceName || '(unnamed device)' }))
    pending.deviceIds = new Set(list.map((d) => d.deviceId))
    send({ requestId: pending.requestId, devices: list, done: false })
  }
  contents.on('select-bluetooth-device', onSelect)

  // The page that asked is going away: cancel its request, so a fresh request after a reload never
  // inherits an old id or timer (and Electron is not left waiting on a dead callback).
  const onNavigate = (details: { isMainFrame?: boolean; isSameDocument?: boolean }, _url?: string, isInPlace?: boolean, isMainFrame?: boolean) => {
    const main = details.isMainFrame ?? isMainFrame ?? false
    const sameDocument = details.isSameDocument ?? isInPlace ?? false
    if (main && !sameDocument) finish('', false)
  }
  const onGone = () => finish('', false)
  contents.on('did-start-navigation', onNavigate)
  contents.on('render-process-gone', onGone)
  contents.on('destroyed', onGone)

  const session = contents.session
  session.setBluetoothPairingHandler((details, callback) => {
    const fromControl = details.frame !== null && !contents.isDestroyed() && details.frame === contents.mainFrame
    if (!fromControl || details.pairingKind === 'providePin') {
      if (fromControl) log.warn('a Bluetooth device asked for a PIN; PIN pairing is not supported')
      callback({ confirmed: false })
      return
    }
    const detail =
      details.pairingKind === 'confirmPin' ? `Check that the device shows PIN ${details.pin ?? '(none)'}.` : 'Pair with this Bluetooth device?'
    const win = BrowserWindow.fromWebContents(contents)
    const opts = { type: 'question' as const, title: 'Bluetooth pairing', message: 'Pair Bluetooth device', detail, buttons: ['Pair', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true }
    ;(win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)).then(
      ({ response }) => callback({ confirmed: response === 0 }),
      (err: unknown) => {
        log.error('could not ask about Bluetooth pairing', err)
        callback({ confirmed: false })
      },
    )
  })

  return {
    choose(sender, requestId, deviceId) {
      if (sender !== contents) return
      if (pending === null || pending.requestId !== requestId) return
      if (deviceId !== null && !pending.deviceIds.has(deviceId)) {
        log.warn('ignored a Bluetooth choice that was not in the offered list')
        return
      }
      finish(deviceId ?? '')
    },
    dispose() {
      finish('')
      contents.off('select-bluetooth-device', onSelect)
      contents.off('did-start-navigation', onNavigate)
      contents.off('render-process-gone', onGone)
      contents.off('destroyed', onGone)
      if (!contents.isDestroyed()) session.setBluetoothPairingHandler(null)
    },
  }
}
