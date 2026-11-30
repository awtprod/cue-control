// Lighting output (DESIGN.md section 7), owned by the lighting-io slice.
//
// The 40 Hz loop runs ctx.engine.lightFrame(ctx.clock()) and hands each DMX output's universe to
// its driver (Art-Net, sACN, Enttec DMX USB Pro), sends Bluetooth fixture states to the control
// window's bridge, and publishes lighting.frame at 10 Hz to windows that subscribed. Panic sends a
// blackout frame at once. Quitting closes every driver without a blackout (receivers hold the look).

import { app, type WebContents } from 'electron'
import { errorMessage } from '../../shared/errorMessage'
import type { DmxOutput } from '../../shared/schema'
import type { MainContext, SliceRegister } from '../context'
import { attachBleChooser, type BleChooser } from './bleChooser'
import { BleCommandSender } from './bleCommands'
import { enableWebBluetooth } from './bluetoothSwitches'
import { loadOrCreateCid } from './cid'
import type { DriverContext, DriverFactory } from './driver'
import { listRealSerial, openEnttec } from './enttec'
import { startFrameLoop } from './frameLoop'
import { FrameSubscribers } from './frameSubscribers'
import { OutputManager, realTimers } from './outputManager'
import { LightingService } from './service'
import { listIpv4Interfaces, openArtNet, openSacn } from './udp'

export const SACN_SOURCE_NAME = 'Cue Control'

/**
 * Called by the bootstrap before app 'ready': Chromium switches only take effect then. Enables
 * Web Bluetooth (needed on Linux) and navigator.bluetooth.getDevices(); see bluetoothSwitches.ts.
 */
export function preReady(): void {
  enableWebBluetooth(app.commandLine)
}

export function createDriverFactory(cid: () => Promise<Uint8Array>): DriverFactory {
  const terminations = new Map<number, Promise<void>>()
  return async (output: DmxOutput, ctx: DriverContext) => {
    switch (output.kind) {
      case 'artnet':
        return openArtNet(output, ctx)
      case 'sacn':
        return openSacn(output, ctx, { cid: await cid(), sourceName: SACN_SOURCE_NAME, terminations })
      case 'enttec-pro':
        return openEnttec(output, ctx)
    }
  }
}

export const register: SliceRegister = (ctx: MainContext) => {
  const log = ctx.log.child('lighting')
  const timers = realTimers(ctx.clock)

  let cidPromise: Promise<Uint8Array> | null = null
  const cid = () => (cidPromise ??= loadOrCreateCid(app.getPath('userData'), log))

  const manager = new OutputManager({ factory: createDriverFactory(cid), timers, log: log.child('outputs') })
  const subscribers = new FrameSubscribers()

  // ---- Bluetooth: commands to the control window, chooser on its webContents
  let control: WebContents | null = null
  let chooser: BleChooser | null = null
  const ble = new BleCommandSender(
    (cmd) => {
      if (control === null || control.isDestroyed()) return false
      ctx.ipc.send(control, 'ble.command', cmd)
      return true
    },
    (roster) => {
      if (control === null || control.isDestroyed()) return false
      ctx.ipc.send(control, 'ble.fixtures', roster)
      return true
    },
  )
  const onControlLoaded = () => ble.resetAll()
  /** The control window is created after slices register (and could be recreated): follow it. */
  const trackControlWindow = () => {
    const win = ctx.windows.get('control')
    const contents = win && !win.webContents.isDestroyed() ? win.webContents : null
    if (contents === control) return
    chooser?.dispose()
    chooser = null
    if (control !== null && !control.isDestroyed()) control.off('did-finish-load', onControlLoaded)
    control = contents
    ble.resetAll()
    if (contents !== null) {
      contents.on('did-finish-load', onControlLoaded)
      chooser = attachBleChooser(contents, (list) => ctx.ipc.send(contents, 'ble.devices', list), log.child('ble'))
    }
  }

  const service = new LightingService({
    engine: ctx.engine,
    manager,
    ble,
    log,
    hasSubscribers: () => subscribers.size > 0,
    publish: (frame) => subscribers.forEach((contents) => ctx.ipc.send(contents, 'lighting.frame', frame)),
  })
  service.setShow(ctx.show.current())

  const disposers: Array<() => void> = []
  disposers.push(ctx.show.on('changed', (state) => service.setShow(state.show)))
  disposers.push(
    ctx.engineEvents.onPanic(() => {
      try {
        service.blackout(ctx.clock())
      } catch (err) {
        log.error('panic blackout frame failed', err)
      }
    }),
  )

  // ---- IPC
  disposers.push(
    ctx.ipc.handle('system.serialPorts', async () => {
      try {
        return await listRealSerial()
      } catch (err) {
        log.error('could not list serial ports', err)
        throw new Error(errorMessage(err), { cause: err })
      }
    }),
  )
  disposers.push(ctx.ipc.handle('system.networkInterfaces', () => listIpv4Interfaces()))
  disposers.push(ctx.ipc.handle('lighting.testOutput', ({ outputId }) => service.testOutput(outputId)))
  disposers.push(
    ctx.ipc.handle('lighting.identify', ({ fixtureId }) => {
      const result = service.identify(fixtureId, ctx.clock())
      if (!result.ok) log.warn(`identify "${fixtureId}" not started: ${result.error}`)
      return result
    }),
  )
  disposers.push(ctx.ipc.handle('lighting.subscribeFrames', ({ on }, sender) => subscribers.set(sender, on)))
  disposers.push(ctx.ipc.on('ble.state', ({ fixtureId, connection, message }) => ble.report(fixtureId, connection, message)))
  disposers.push(ctx.ipc.on('ble.chooseDevice', ({ requestId, deviceId }, sender) => chooser?.choose(sender, requestId, deviceId)))

  // ---- the loop
  const loop = startFrameLoop((now) => {
    trackControlWindow()
    service.frame(now)
  }, timers, log)

  return async () => {
    loop.stop()
    for (const d of disposers) {
      try {
        d()
      } catch (err) {
        log.error('lighting disposer failed', err)
      }
    }
    subscribers.clear()
    chooser?.dispose()
    chooser = null
    if (control !== null && !control.isDestroyed()) control.off('did-finish-load', onControlLoaded)
    await manager.dispose()
  }
}
