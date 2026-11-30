// The Bluetooth bridge in the control window: receives `ble.command` from main, keeps one GATT
// connection per Bluetooth fixture, writes Neewer frames through a per-light queue, reconnects
// with bounded backoff, and reports `ble.state`. Devices are chosen by the operator with
// navigator.bluetooth.requestDevice() (a user gesture), through the chooser main forwards as
// `ble.devices`. Unverified against real lights.

import { errorMessage } from '../../../shared/errorMessage'
import type { FixtureState } from '../../../shared/engine'
import type { BleCommand, BleConnection, BleDeviceList, EventChannel, EventPayload, SendChannel, SendPayload } from '../../../shared/ipc'
import { encodeSetting, isNeewerLight, NEEWER_SERVICE_UUID, NEEWER_WRITE_UUID, needsMac, powerFrame, profileForAdvertisedName, profileForModel, type NeewerProfile } from './neewer'
import { stateToSetting, WHITE_K } from './setting'
import { writeFrame, type BleCharacteristic, type BleDevice, type BluetoothLike } from './webBluetooth'
import { LightWriteQueue, WriteTimeoutError, type QueueClock } from './writeQueue'

export const CONNECT_TIMEOUT_MS = 10_000
export const MAX_RECONNECT_ATTEMPTS = 5
export const MAX_RECONNECT_DELAY_MS = 16_000
export const TEST_FLASH_MS = 600
export const AVAILABILITY_TIMEOUT_MS = 3_000
/** The main-side chooser gives up after 60 s; this is the outer bound on requestDevice(). */
export const REQUEST_TIMEOUT_MS = 70_000
export const NO_ADAPTER_MESSAGE = 'No Bluetooth adapter available on this computer.'
export const NOT_SUPPORTED_MESSAGE = 'Web Bluetooth is not available in this window.'
/** A failed write re-applies the latest state after 250 ms, doubling up to 4 s, at most this many times per link. */
export const MAX_WRITE_RETRIES = 6
export const WRITE_RETRY_MS = 250
export const MAX_WRITE_RETRY_MS = 4_000

const NO_DEVICE = 'No Bluetooth device chosen.'
const needsReselectMessage = (name: string) =>
  `Needs re-selecting: "${name}" was chosen before, but this window cannot reconnect to it on its own after a reload or restart. Click Re-select.`

/** The part of window.cue the bridge uses. */
export interface BridgeApi {
  send<C extends SendChannel>(channel: C, payload: SendPayload<C>): void
  on<C extends EventChannel>(channel: C, listener: (payload: EventPayload<C>) => void): () => void
}

export interface LightView {
  fixtureId: string
  deviceName: string | null
  hasDevice: boolean
  /** A device was saved for this fixture but could not be restored without the operator: offer Re-select. */
  needsReselect: boolean
  model: string
  modelNote: string | null
  connection: BleConnection
  message: string | null
}

export interface ChooserView {
  fixtureId: string
  requestId: number | null
  devices: Array<{ deviceId: string; deviceName: string; neewer: boolean }>
  /** Re-select: the saved device name, picked automatically as soon as the scan finds it. */
  preselect: string | null
}

export type BleAvailability = 'checking' | 'available' | 'unavailable' | 'unknown'

export interface BridgeSnapshot {
  supported: boolean
  /** From navigator.bluetooth.getAvailability(): 'unavailable' = no Bluetooth adapter. */
  availability: BleAvailability
  /** For people: why Bluetooth cannot be used, null when it can (or while checking). */
  availabilityMessage: string | null
  lights: Readonly<Record<string, LightView>>
  chooser: ChooserView | null
}

interface Light {
  fixtureId: string
  deviceName: string | null
  savedName: string | null
  variant: string | null
  device: BleDevice | null
  char: BleCharacteristic | null
  queue: LightWriteQueue | null
  connection: BleConnection
  message: string | null
  latest: FixtureState | null
  lastPower: boolean | null
  /** Keep the light connected (set when a device is bound; cleared by forget or giving up). */
  wanted: boolean
  connectAttempt: symbol | null
  attempts: number
  reconnectTimer: unknown
  flashTimer: unknown
  lookedUp: string | null
  needsReselect: boolean
  /** Failed-write retries on the current link, the pending retry, and whether this round failed. */
  writeRetries: number
  retryTimer: unknown
  roundFailed: boolean
  onDisconnected: (() => void) | null
}

function withTimeout<T>(p: Promise<T>, ms: number, clock: QueueClock, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = clock.setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms)
    p.then(
      (v) => {
        clock.clearTimeout(t)
        resolve(v)
      },
      (e: unknown) => {
        clock.clearTimeout(t)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

const message = errorMessage

export class BleBridge {
  private readonly lights = new Map<string, Light>()
  private readonly retiring = new Map<string, { light: Light; bytes: Uint8Array; done: Promise<void>; finish: () => void }>()
  private chooser: ChooserView | null = null
  /** The request id already answered by a re-select auto-pick (so it is answered once). */
  private autoPicked: number | null = null
  private snapshot: BridgeSnapshot
  private readonly listeners = new Set<() => void>()
  private unsubscribe: Array<() => void> = []
  private stopped = false
  private availability: BleAvailability = 'checking'
  private availabilityMessage: string | null = null

  constructor(
    private readonly api: BridgeApi,
    private readonly bluetooth: BluetoothLike | null,
    private readonly clock: QueueClock,
  ) {
    if (bluetooth === null) {
      this.availability = 'unavailable'
      this.availabilityMessage = NOT_SUPPORTED_MESSAGE
    }
    this.snapshot = { supported: bluetooth !== null, availability: this.availability, availabilityMessage: this.availabilityMessage, lights: {}, chooser: null }
  }

  start(): void {
    this.unsubscribe.push(this.api.on('ble.command', (cmd) => this.onCommand(cmd)))
    this.unsubscribe.push(this.api.on('ble.devices', (list) => this.onDevices(list)))
    const bt = this.bluetooth
    if (bt?.addEventListener && bt.removeEventListener) {
      const listener = (event: Event) => {
        const value = (event as Event & { value?: unknown }).value
        if (typeof value === 'boolean') this.setAvailability(value ? 'available' : 'unavailable')
      }
      bt.addEventListener('availabilitychanged', listener)
      this.unsubscribe.push(() => bt.removeEventListener?.('availabilitychanged', listener))
    }
    void this.checkAvailability()
  }

  /** Ask getAvailability(), bounded; the answer lands in the snapshot. */
  private async checkAvailability(): Promise<BleAvailability> {
    const bt = this.bluetooth
    if (bt === null) return this.availability
    if (!bt.getAvailability) {
      this.setAvailability('unknown', null)
      return this.availability
    }
    try {
      const available = await withTimeout(bt.getAvailability(), AVAILABILITY_TIMEOUT_MS, this.clock, 'Checking for a Bluetooth adapter')
      this.setAvailability(available ? 'available' : 'unavailable')
    } catch (err) {
      const why = err instanceof Error && /took longer than/.test(err.message)
        ? `Could not find out whether this computer has a Bluetooth adapter: the system did not answer within ${AVAILABILITY_TIMEOUT_MS / 1000} s.`
        : `Could not find out whether this computer has a Bluetooth adapter: ${message(err)}`
      this.setAvailability('unknown', why)
    }
    return this.availability
  }

  private setAvailability(a: BleAvailability, msg?: string | null): void {
    const text = msg !== undefined ? msg : a === 'unavailable' ? NO_ADAPTER_MESSAGE : null
    if (this.stopped || (this.availability === a && this.availabilityMessage === text)) return
    this.availability = a
    this.availabilityMessage = text
    this.notify()
  }

  stop(): void {
    this.stopped = true
    for (const u of this.unsubscribe) u()
    this.unsubscribe = []
    for (const light of this.lights.values()) this.teardown(light, true)
    for (const retirement of this.retiring.values()) retirement.finish()
    this.lights.clear()
    this.chooser = null
    this.notify()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot(): BridgeSnapshot {
    return this.snapshot
  }

  /** Ask the operator to choose a device for a fixture. Call from a click handler (user gesture). */
  choose(fixtureId: string): Promise<string | null> {
    return this.request(fixtureId, null)
  }

  /**
   * One-click re-select of the fixture's saved device after a reload or restart: the scan only
   * looks for that name and the first match is picked without a second click. Call from a click
   * handler (user gesture). Falls back to the full chooser when there is no saved name.
   */
  reselect(fixtureId: string): Promise<string | null> {
    const name = this.lights.get(fixtureId)?.deviceName ?? null
    return this.request(fixtureId, name)
  }

  private async request(fixtureId: string, preselect: string | null): Promise<string | null> {
    const bt = this.bluetooth
    if (bt === null) throw new Error(NOT_SUPPORTED_MESSAGE)
    let light = this.light(fixtureId)
    this.chooser = { fixtureId, requestId: null, devices: [], preselect }
    this.notify()
    // Re-check availability every time (an adapter may have appeared since start). requestDevice()
    // runs straight away inside the operator's click unless no adapter was seen; then it waits for
    // the (fast) re-check, well within the click's transient user activation.
    const availability = this.checkAvailability()
    let device: BleDevice
    try {
      if (this.availability === 'unavailable' && (await availability) === 'unavailable') throw new Error(NO_ADAPTER_MESSAGE)
      device = await withTimeout(
        bt.requestDevice(
          preselect !== null
            ? { filters: [{ name: preselect }], optionalServices: [NEEWER_SERVICE_UUID] }
            : { acceptAllDevices: true, optionalServices: [NEEWER_SERVICE_UUID] },
        ),
        REQUEST_TIMEOUT_MS,
        this.clock,
        'The Bluetooth device chooser',
      )
    } catch (err) {
      if (this.chooser?.fixtureId === fixtureId) this.chooser = null
      this.notify()
      const name = err instanceof Error ? err.name : ''
      const text = message(err)
      if (text === NO_ADAPTER_MESSAGE) throw err
      if (name === 'NotFoundError' && /adapter/i.test(text)) {
        this.setAvailability('unavailable')
        throw new Error(NO_ADAPTER_MESSAGE, { cause: err })
      }
      if (name === 'NotFoundError') return null // the operator cancelled, or nothing was found
      if (name === 'NotAllowedError' || name === 'SecurityError') throw new Error(`Bluetooth was not allowed: ${text}`, { cause: err })
      if (/took longer than/.test(text)) throw new Error(`The Bluetooth device chooser did not answer within ${REQUEST_TIMEOUT_MS / 1000} s.`, { cause: err })
      throw new Error(`Could not choose a Bluetooth device: ${text}`, { cause: err })
    }
    if (this.chooser?.fixtureId === fixtureId) this.chooser = null
    const retiring = this.retiring.get(device.id)
    if (retiring) await retiring.done
    if (this.stopped || this.lights.get(fixtureId) !== light) return null
    if (light.device !== null && light.device.id !== device.id) light = this.releaseBinding(light)
    this.bind(light, device)
    return device.name ?? null
  }

  /** The operator picked from the chooser list (null = cancel). */
  pick(deviceId: string | null): void {
    const c = this.chooser
    if (c === null || c.requestId === null) return
    this.api.send('ble.chooseDevice', { requestId: c.requestId, deviceId })
  }

  /** Try again now after the bridge gave up reconnecting. */
  reconnect(fixtureId: string): void {
    const light = this.lights.get(fixtureId)
    if (!light?.device) return
    light.wanted = true
    light.attempts = 0
    this.clearReconnect(light)
    void this.connect(light)
  }

  /** Power off and drop the device bound to a fixture. */
  forget(fixtureId: string): void {
    const previous = this.lights.get(fixtureId)
    if (!previous) return
    const light = this.releaseBinding(previous)
    light.deviceName = previous.savedName ?? previous.deviceName
    light.lookedUp = light.deviceName
    this.notify()
  }

  /** Full white for a moment, then back to the cue state. */
  testFlash(fixtureId: string): void {
    const light = this.lights.get(fixtureId)
    if (!light?.queue) return
    const profile = this.profile(light)
    try {
      light.queue.submit(encodeSetting({ power: true, mode: 'cct', brightness: 100, cctK: WHITE_K }, profile))
      light.lastPower = true
    } catch (err) {
      this.setState(light, 'error', message(err))
      return
    }
    this.clock.clearTimeout(light.flashTimer)
    light.flashTimer = this.clock.setTimeout(() => {
      light.flashTimer = null
      light.lastPower = null
      this.apply(light)
    }, TEST_FLASH_MS)
  }

  // ---------- internals ----------

  private light(fixtureId: string): Light {
    let light = this.lights.get(fixtureId)
    if (!light) {
      light = {
        fixtureId,
        deviceName: null,
        savedName: null,
        variant: null,
        device: null,
        char: null,
        queue: null,
        connection: 'disconnected',
        message: NO_DEVICE,
        latest: null,
        lastPower: null,
        wanted: false,
        connectAttempt: null,
        attempts: 0,
        reconnectTimer: null,
        flashTimer: null,
        lookedUp: null,
        needsReselect: false,
        writeRetries: 0,
        retryTimer: null,
        roundFailed: false,
        onDisconnected: null,
      }
      this.lights.set(fixtureId, light)
      this.report(light)
    }
    return light
  }

  private profile(light: Light): NeewerProfile {
    if (light.variant !== null && light.variant.trim() !== '') return profileForModel(light.variant)
    const name = light.device?.name ?? light.deviceName
    return profileForAdvertisedName(name ?? '')
  }

  private onCommand(cmd: BleCommand): void {
    if (this.stopped || cmd.driver !== 'neewer' || typeof cmd.fixtureId !== 'string') return
    if (cmd.retired === true) {
      const removed = this.lights.get(cmd.fixtureId)
      if (removed) this.removeLight(removed)
      return
    }
    let light = this.light(cmd.fixtureId)
    // A command repeating the old saved name can arrive while Choose is still being saved.
    if (cmd.deviceName !== light.savedName) {
      if (light.device !== null && light.device.name !== cmd.deviceName) {
        this.removeLight(light)
        light = this.light(cmd.fixtureId)
      }
      light.savedName = cmd.deviceName
    }
    light.variant = cmd.variant
    if (cmd.deviceName !== light.deviceName && light.device === null) {
      light.deviceName = cmd.deviceName
      light.lookedUp = null
      if (light.needsReselect) {
        light.needsReselect = false
        this.setState(light, 'disconnected', NO_DEVICE)
      }
    }
    light.latest = cmd.state
    if (light.device === null) {
      void this.lookUpGranted(light)
      this.notify()
      return
    }
    if (light.char !== null) this.apply(light)
  }

  /**
   * The fixture has a saved device but no live one (a reload or restart). Best effort: reacquire a
   * device granted earlier with the same name without a gesture, where the browser supports
   * getDevices(). Otherwise, or when nothing matches, say it needs re-selecting.
   */
  private async lookUpGranted(light: Light): Promise<void> {
    const name = light.deviceName
    if (name === null || light.lookedUp === name) return
    light.lookedUp = name
    const current = () => this.lights.get(light.fixtureId) === light && light.device === null && !this.stopped && light.deviceName === name
    const needsReselect = (why: string | null) => {
      if (!current()) return
      light.needsReselect = true
      this.setState(light, 'disconnected', why === null ? needsReselectMessage(name) : `${needsReselectMessage(name)} (${why})`)
    }
    if (!this.bluetooth?.getDevices) {
      needsReselect(null)
      return
    }
    try {
      const devices = await withTimeout(this.bluetooth.getDevices(), 5_000, this.clock, 'Looking up Bluetooth devices')
      const match = devices.find((d) => d.name === name)
      const retiring = match ? this.retiring.get(match.id) : undefined
      if (retiring) await retiring.done
      if (match && current()) this.bind(light, match)
      else needsReselect(null)
    } catch (err) {
      needsReselect(message(err))
    }
  }

  private removeLight(light: Light): void {
    this.lights.delete(light.fixtureId)
    const chooser = this.chooser
    if (chooser?.fixtureId === light.fixtureId) {
      if (chooser.requestId !== null) this.api.send('ble.chooseDevice', { requestId: chooser.requestId, deviceId: null })
      this.chooser = null
    }
    this.retire(light)
    this.notify()
  }

  private releaseBinding(previous: Light): Light {
    const { fixtureId, savedName, variant, latest } = previous
    this.removeLight(previous)
    return Object.assign(this.light(fixtureId), { savedName, variant, latest })
  }

  private retire(light: Light): void {
    const { device, queue } = light
    const shared = device !== null && [...this.lights.values()].some((other) => other.device?.id === device.id)
    if (shared || device === null || queue === null || queue.blocked) {
      this.teardown(light, !shared)
      return
    }
    let bytes: Uint8Array
    try {
      bytes = powerFrame(false, this.profile(light).power)
    } catch (err) {
      console.warn('could not prepare Bluetooth fixture power-off', err)
      this.teardown(light, true)
      return
    }
    light.wanted = false
    this.clearReconnect(light)
    this.clearWriteRetry(light)
    this.clock.clearTimeout(light.flashTimer)
    light.flashTimer = null
    let settle: () => void = () => undefined
    const done = new Promise<void>((resolve) => { settle = resolve })
    const finish = () => {
      this.retiring.delete(device.id)
      this.teardown(light, true)
      settle()
    }
    this.retiring.set(device.id, { light, bytes, finish, done })
    queue.submit([{ kind: 'power', bytes }], true)
  }

  private onDevices(list: BleDeviceList): void {
    if (this.stopped) return
    if (list.done) {
      if (this.chooser?.requestId === list.requestId || this.chooser?.requestId === null) this.chooser = null
      this.notify()
      return
    }
    const fixtureId = this.chooser?.fixtureId
    if (fixtureId === undefined) {
      // A scan nobody here asked for: cancel it rather than leave it pending.
      this.api.send('ble.chooseDevice', { requestId: list.requestId, deviceId: null })
      return
    }
    const preselect = this.chooser?.preselect ?? null
    const devices = list.devices
      .map((d) => ({ ...d, neewer: isNeewerLight(d.deviceName) }))
      .sort(
        (a, b) =>
          Number(b.deviceName === preselect) - Number(a.deviceName === preselect) ||
          Number(b.neewer) - Number(a.neewer) ||
          a.deviceName.localeCompare(b.deviceName),
      )
    this.chooser = { fixtureId, requestId: list.requestId, devices, preselect }
    this.notify()
    const match = preselect === null ? undefined : devices.find((d) => d.deviceName === preselect)
    if (match && this.autoPicked !== list.requestId) {
      this.autoPicked = list.requestId
      this.api.send('ble.chooseDevice', { requestId: list.requestId, deviceId: match.deviceId })
    }
  }

  private bind(light: Light, device: BleDevice): void {
    this.teardown(light, true)
    light.device = device
    light.deviceName = device.name ?? light.deviceName
    light.needsReselect = false
    light.wanted = true
    light.attempts = 0
    const onDisconnected = () => this.onDisconnected(light, device)
    light.onDisconnected = onDisconnected
    device.addEventListener('gattserverdisconnected', onDisconnected)
    void this.connect(light)
  }

  private async connect(light: Light): Promise<void> {
    const device = light.device
    if (device === null || light.connectAttempt !== null || this.stopped) return
    const gatt = device.gatt
    if (!gatt) {
      this.setState(light, 'error', 'This device has no Bluetooth GATT server.')
      return
    }
    const attempt = Symbol()
    light.connectAttempt = attempt
    this.setState(light, 'connecting', light.attempts > 0 ? `Reconnecting (try ${light.attempts} of ${MAX_RECONNECT_ATTEMPTS})` : null)
    try {
      const connecting = gatt.connect()
      // connect() cannot be taken back: it may still succeed after this attempt timed out or the
      // fixture was given another unit. Whenever it does, a link nobody wants is dropped.
      connecting.then(
        () => {
          if (light.connectAttempt !== attempt) this.releaseUnowned(device, gatt)
        },
        () => undefined, // the failure is handled below
      )
      const server = await withTimeout(connecting, CONNECT_TIMEOUT_MS, this.clock, 'Connecting')
      const service = await withTimeout(server.getPrimaryService(NEEWER_SERVICE_UUID), CONNECT_TIMEOUT_MS, this.clock, 'Finding the light service')
      const char = await withTimeout(service.getCharacteristic(NEEWER_WRITE_UUID), CONNECT_TIMEOUT_MS, this.clock, 'Finding the write characteristic')
      if (light.connectAttempt !== attempt) {
        this.releaseUnowned(device, gatt)
        return
      }
      light.char = char
      light.queue = new LightWriteQueue((bytes) => writeFrame(char, bytes), {
        clock: this.clock,
        onResult: (r) => {
          if (light.queue === null || light.char !== char) return
          const retirement = this.retiring.get(device.id)
          if (retirement?.light === light) {
            if (r.bytes === retirement.bytes || r.error instanceof WriteTimeoutError) {
              if (r.error !== null) console.warn('Bluetooth fixture power-off did not complete', r.error)
              retirement.finish()
            }
            return
          }
          if (r.error === null) {
            if (light.queue.pendingCount === 0 && !light.roundFailed && light.retryTimer === null) light.writeRetries = 0
            if (light.connection === 'error' && !light.roundFailed) this.setState(light, 'connected', null)
            return
          }
          this.setState(light, 'error', message(r.error))
          if (r.error instanceof WriteTimeoutError) {
            // A write that never completed leaves the GATT link in doubt: start over. The queue is
            // blocked until then; the reconnect re-applies the latest state.
            this.restartLink(light, device, gatt)
            return
          }
          this.writeFailed(light, device, gatt)
        },
      })
      light.attempts = 0
      light.lastPower = null
      light.writeRetries = 0
      light.roundFailed = false
      this.setState(light, 'connected', null)
      this.apply(light)
    } catch (err) {
      if (light.connectAttempt !== attempt) {
        // The link may have come up before the failure (a service lookup that rejected).
        this.releaseUnowned(device, gatt)
        return
      }
      try {
        gatt.disconnect()
      } catch (e) {
        console.warn('bluetooth disconnect after a failed connect threw', e)
      }
      this.setState(light, 'error', `Couldn't connect: ${message(err)}`)
      this.scheduleReconnect(light)
    } finally {
      if (light.connectAttempt === attempt) light.connectAttempt = null
    }
  }

  /**
   * Disconnect a unit that a retired connect attempt reached, unless a light holds it and wants
   * it connected: the same fixture bound to it again, or another fixture given it since.
   */
  private releaseUnowned(device: BleDevice, gatt: { disconnect(): void }): void {
    if (this.retiring.has(device.id) || [...this.lights.values()].some((l) => l.device === device && l.wanted)) return
    try {
      gatt.disconnect()
    } catch (err) {
      console.warn('bluetooth disconnect of a retired connect attempt threw', err)
    }
  }

  /**
   * A write failed: nothing the light received can be trusted any more, so drop the "last sent"
   * cache and re-apply the latest desired state after a bounded, growing delay. Past
   * MAX_WRITE_RETRIES on one link, restart the link; the reconnect re-applies the state.
   */
  private writeFailed(light: Light, device: BleDevice, gatt: { disconnect(): void }): void {
    light.lastPower = null
    light.roundFailed = true
    if (light.retryTimer !== null) return
    if (light.writeRetries >= MAX_WRITE_RETRIES) {
      this.restartLink(light, device, gatt)
      return
    }
    const delay = Math.min(MAX_WRITE_RETRY_MS, WRITE_RETRY_MS * 2 ** light.writeRetries)
    light.writeRetries++
    light.retryTimer = this.clock.setTimeout(() => {
      light.retryTimer = null
      if (light.device !== device || light.queue === null) return
      this.apply(light)
    }, delay)
  }

  private restartLink(light: Light, device: BleDevice, gatt: { disconnect(): void }): void {
    try {
      gatt.disconnect()
    } catch (err) {
      console.warn('bluetooth disconnect threw', err)
    }
    // Web Bluetooth fires gattserverdisconnected for this; handle it now in case it does not.
    this.onDisconnected(light, device)
  }

  private clearWriteRetry(light: Light): void {
    if (light.retryTimer !== null) this.clock.clearTimeout(light.retryTimer)
    light.retryTimer = null
  }

  private onDisconnected(light: Light, device: BleDevice): void {
    if (light.device !== device || (light.char === null && light.queue === null && light.connection !== 'connected')) return
    const retirement = this.retiring.get(device.id)
    if (retirement?.light === light) {
      retirement.finish()
      return
    }
    this.clearWriteRetry(light)
    light.char = null
    light.queue?.cancelAll()
    light.queue = null
    light.lastPower = null
    if (light.wanted && !this.stopped) {
      this.setState(light, 'connecting', 'Connection lost; reconnecting.')
      this.scheduleReconnect(light)
    } else {
      this.setState(light, 'disconnected', null)
    }
  }

  private scheduleReconnect(light: Light): void {
    if (!light.wanted || light.reconnectTimer !== null || this.stopped) return
    if (light.attempts >= MAX_RECONNECT_ATTEMPTS) {
      light.wanted = false
      this.setState(light, 'error', "Lost the light and couldn't reconnect. Check it is on and in range, then press Reconnect.")
      return
    }
    light.attempts++
    const delay = Math.min(MAX_RECONNECT_DELAY_MS, 1_000 * 2 ** light.attempts)
    light.reconnectTimer = this.clock.setTimeout(() => {
      light.reconnectTimer = null
      void this.connect(light)
    }, delay)
  }

  private clearReconnect(light: Light): void {
    if (light.reconnectTimer !== null) this.clock.clearTimeout(light.reconnectTimer)
    light.reconnectTimer = null
  }

  private apply(light: Light): void {
    if (light.queue === null || light.latest === null) return
    light.roundFailed = false
    try {
      const profile = this.profile(light)
      const setting = stateToSetting(light.latest, profile)
      const commands = encodeSetting(setting, profile).filter((c) => c.kind !== 'power' || light.lastPower !== setting.power)
      light.lastPower = setting.power
      light.queue.submit(commands)
    } catch (err) {
      this.setState(light, 'error', message(err))
    }
  }

  private teardown(light: Light, disconnect: boolean): void {
    light.connectAttempt = null
    light.wanted = false
    this.clearReconnect(light)
    this.clearWriteRetry(light)
    this.clock.clearTimeout(light.flashTimer)
    light.flashTimer = null
    light.queue?.cancelAll()
    light.queue = null
    light.char = null
    light.lastPower = null
    if (light.device && light.onDisconnected) light.device.removeEventListener('gattserverdisconnected', light.onDisconnected)
    light.onDisconnected = null
    if (disconnect && light.device?.gatt?.connected) {
      try {
        light.device.gatt.disconnect()
      } catch (err) {
        console.warn('bluetooth disconnect threw', err)
      }
    }
  }

  private setState(light: Light, connection: BleConnection, msg: string | null): void {
    if (light.connection === connection && light.message === msg) return
    light.connection = connection
    light.message = msg
    this.report(light)
  }

  private report(light: Light): void {
    if (!this.stopped) {
      try {
        this.api.send('ble.state', { fixtureId: light.fixtureId, connection: light.connection, message: light.message?.slice(0, 2_000) ?? null })
      } catch (err) {
        console.warn('could not report bluetooth state', err)
      }
    }
    this.notify()
  }

  private notify(): void {
    // Object.fromEntries defines own properties: a fixture id such as "__proto__" stays an ordinary key.
    const lights: Record<string, LightView> = Object.fromEntries(
      [...this.lights].map(([id, l]): [string, LightView] => {
        const p = this.profile(l)
        return [
          id,
          {
            fixtureId: id,
            deviceName: l.device?.name ?? l.deviceName,
            hasDevice: l.device !== null,
            needsReselect: l.needsReselect,
            model: p.model,
            modelNote: needsMac(p) ? `${p.model} needs its MAC address, which browsers cannot read. ${p.note ?? ''}`.trim() : p.note,
            connection: l.connection,
            message: l.message,
          },
        ]
      }),
    )
    this.snapshot = {
      supported: this.bluetooth !== null,
      availability: this.availability,
      availabilityMessage: this.availabilityMessage,
      lights,
      chooser: this.chooser,
    }
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (err) {
        console.error('bluetooth bridge listener threw', err)
      }
    }
  }
}
