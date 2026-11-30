import { describe, expect, it } from 'vitest'
import {
  AVAILABILITY_TIMEOUT_MS,
  BleBridge,
  MAX_RECONNECT_ATTEMPTS,
  MAX_WRITE_RETRIES,
  NO_ADAPTER_MESSAGE,
  REQUEST_TIMEOUT_MS,
  type BridgeApi,
} from '../../../src/renderer/control/ble/bridge'
import { hex, NEEWER_SERVICE_UUID, NEEWER_WRITE_UUID } from '../../../src/renderer/control/ble/neewer'
import type { BleCharacteristic, BleDevice, BleGattServer, BluetoothLike } from '../../../src/renderer/control/ble/webBluetooth'
import { BleCommandSender } from '../../../src/main/lighting/bleCommands'
import type { BleCommand, EventChannel, EventPayload, SendChannel, SendPayload } from '../../../src/shared/ipc'
import { FakeTimers, flush, showWith } from './helpers'

class FakeDevice extends EventTarget implements BleDevice {
  written: string[] = []
  /** Every write attempt, including failed ones. */
  attempted: string[] = []
  /** The next this-many writes reject (a GATT error). */
  failWrites = 0
  connects: number[] = []
  /** attempted.length at each connect. */
  attemptsAtConnect: number[] = []
  failConnect = false
  private isConnected = false
  constructor(private readonly clock: FakeTimers, readonly name = 'NW-RGB660', readonly id = 'dev-1') {
    super()
    Object.defineProperty(this.gatt, 'connected', { get: () => this.isConnected })
  }
  readonly gatt: BleGattServer = {
    connected: false,
    connect: () => {
      this.connects.push(this.clock.now())
      this.attemptsAtConnect.push(this.attempted.length)
      if (this.failConnect) return Promise.reject(new Error('out of range'))
      this.isConnected = true
      return Promise.resolve(this.gatt)
    },
    disconnect: () => {
      if (!this.isConnected) return
      this.isConnected = false
      this.dispatchEvent(new Event('gattserverdisconnected')) // as Web Bluetooth does
    },
    getPrimaryService: (uuid) => {
      expect(uuid).toBe(NEEWER_SERVICE_UUID)
      return Promise.resolve({
        getCharacteristic: (c: string) => {
          expect(c).toBe(NEEWER_WRITE_UUID)
          const ch: BleCharacteristic = {
            properties: { write: true, writeWithoutResponse: true },
            writeValueWithoutResponse: (v) => {
              const h = hex(new Uint8Array(v as ArrayBuffer))
              this.attempted.push(h)
              if (this.failWrites > 0) {
                this.failWrites--
                return Promise.reject(new Error('GATT operation failed'))
              }
              this.written.push(h)
              return Promise.resolve()
            },
          }
          return Promise.resolve(ch)
        },
      })
    },
  }
  drop(): void {
    this.isConnected = false
    this.dispatchEvent(new Event('gattserverdisconnected'))
  }
}

function fakeApi() {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const listeners = new Map<string, (p: unknown) => void>()
  const api: BridgeApi = {
    send<C extends SendChannel>(channel: C, payload: SendPayload<C>) {
      sent.push({ channel, payload })
    },
    on<C extends EventChannel>(channel: C, listener: (p: EventPayload<C>) => void) {
      listeners.set(channel, listener as (p: unknown) => void)
      return () => listeners.delete(channel)
    },
  }
  const emit = (channel: EventChannel, payload: unknown) => listeners.get(channel)?.(payload)
  const states = () => sent.filter((s) => s.channel === 'ble.state').map((s) => (s.payload as { connection: string }).connection)
  return { api, sent, emit, states, listeners }
}

const command = (intensity: number): BleCommand => ({
  fixtureId: 'key',
  driver: 'neewer',
  deviceName: null,
  variant: null,
  state: { intensity, r: 1, g: 1, b: 1, cctK: 3200 },
})

describe('BleBridge', () => {
  it('rejects a light already owned by another fixture and accepts a distinct light', async () => {
    const clock = new FakeTimers()
    const first = new FakeDevice(clock, 'NW-RGB660', 'a')
    const second = new FakeDevice(clock, 'NW-RGB660', 'b')
    let picked = first
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(picked) }, clock)
    bridge.start()
    emit('ble.command', command(0.5))
    emit('ble.command', { ...command(0.8), fixtureId: 'fill' })
    await bridge.choose('key')
    await clock.advance(200)
    await expect(bridge.choose('fill')).rejects.toThrow(/already assigned to fixture.*key/)
    expect(bridge.getSnapshot().lights.fill?.hasDevice).toBe(false)
    expect(first.gatt.connected).toBe(true)
    picked = second
    expect(await bridge.choose('fill')).toBe(second.name)
    await clock.advance(200)
    expect(first.connects).toHaveLength(1)
    expect(second.connects).toHaveLength(1)
    bridge.stop()
  })

  it('sends power-off before releasing a removed light and drops waiting colour frames', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(device) }, clock)
    bridge.start()
    emit('ble.command', command(0.5))
    await bridge.choose('key')
    await clock.advance(0)
    emit('ble.command', { ...command(0), retired: true })
    expect(bridge.getSnapshot().lights.key).toBeUndefined()
    expect(device.gatt.connected).toBe(true)
    await clock.advance(200)
    expect(device.written).toEqual(['78 81 01 01 FB', '78 81 01 02 FC'])
    expect(device.gatt.connected).toBe(false)
    bridge.stop()
  })

  it('uses the newly saved device for a fixture and powers off the old one', async () => {
    const clock = new FakeTimers()
    const old = new FakeDevice(clock, 'NW-RGB660', 'a')
    const replacement = new FakeDevice(clock, 'NW-RGB480', 'b')
    let picked = old
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, {
      requestDevice: () => Promise.resolve(picked),
    }, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: old.name })
    await bridge.reselect('key')
    await clock.advance(200)
    const prior = old.written.length
    emit('ble.command', { ...command(0.8), deviceName: replacement.name })
    picked = replacement
    await bridge.reselect('key')
    await clock.advance(200)
    expect(old.written.slice(prior)).toEqual(['78 81 01 02 FC'])
    expect(old.gatt.connected).toBe(false)
    expect(replacement.written).toHaveLength(2)
    expect(bridge.getSnapshot().lights.key?.deviceName).toBe(replacement.name)
    bridge.stop()
  })

  it('powers off the previous light when the operator chooses a replacement', async () => {
    const clock = new FakeTimers()
    const old = new FakeDevice(clock, 'NW-RGB660', 'a')
    const replacement = new FakeDevice(clock, 'NW-RGB480', 'b')
    let chosen = old
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(chosen) }, clock)
    bridge.start()
    const cue = { ...command(0.8), deviceName: old.name }
    emit('ble.command', cue)
    await bridge.choose('key')
    await clock.advance(200)
    const prior = old.written.length
    chosen = replacement
    await bridge.choose('key')
    emit('ble.command', cue) // The old saved name can still arrive while the operator's choice is saved.
    await clock.advance(200)
    expect(old.written.slice(prior)).toEqual(['78 81 01 02 FC'])
    expect(old.gatt.connected).toBe(false)
    expect(replacement.written).toHaveLength(2)
    expect(bridge.getSnapshot().lights.key?.deviceName).toBe(replacement.name)
    bridge.stop()
  })

  it('waits for power-off before a new fixture can drive the same physical light', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, {
      requestDevice: () => Promise.resolve(device),
    }, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: device.name })
    await bridge.reselect('key')
    await clock.advance(0)
    emit('ble.command', { ...command(0), retired: true })
    emit('ble.command', { ...command(0.6), fixtureId: 'next', deviceName: device.name })
    const reselected = bridge.reselect('next')
    await clock.advance(200)
    expect(await reselected).toBe(device.name)
    expect(device.written).toEqual(['78 81 01 01 FB', '78 81 01 02 FC', '78 81 01 01 FB', '78 87 05 3C 20 32 00 00 92'])
    expect(device.gatt.connected).toBe(true)
    bridge.stop()
  })

  it('powers off a forgotten light and does not reconnect it on a repeated saved command', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, {
      requestDevice: () => Promise.resolve(device),
    }, clock)
    bridge.start()
    const cue = { ...command(0.8), deviceName: device.name }
    emit('ble.command', cue)
    await bridge.reselect('key')
    await clock.advance(200)
    expect(device.gatt.connected).toBe(true)
    bridge.forget('key')
    emit('ble.command', cue)
    await clock.advance(200)
    expect(device.written.at(-1)).toBe('78 81 01 02 FC')
    expect(device.gatt.connected).toBe(false)
    expect(device.connects).toHaveLength(1)
    expect(bridge.getSnapshot().lights.key?.hasDevice).toBe(false)
    bridge.stop()
  })

  it.each(['success', 'failure'])('keeps a replacement light connected after late %s from the old binding', async (outcome) => {
    const clock = new FakeTimers()
    const old = new FakeDevice(clock, 'NW-A', 'a')
    const replacement = new FakeDevice(clock, 'NW-B', 'b')
    let finish: (() => void) | undefined
    old.gatt.connect = () => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve(old.gatt) : reject(new Error('out of range'))
    })
    const { api, emit, states } = fakeApi()
    let picked = old
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(picked) }, clock)
    bridge.start()
    emit('ble.command', command(1))
    expect(await bridge.choose('key')).toBe(old.name)
    expect(finish).toBeDefined()
    picked = replacement
    expect(await bridge.choose('key')).toBe(replacement.name)
    emit('ble.command', command(0.8))
    await clock.advance(200)
    finish?.()
    await clock.advance(200)
    expect(replacement.written.length).toBeGreaterThan(0)
    expect(old.written).toHaveLength(0)
    expect(states().at(-1)).toBe('connected')
    bridge.stop()
  })

  it('connects a chosen device, writes the cue state, and reconnects with bounded backoff', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const bluetooth: BluetoothLike = { requestDevice: () => Promise.resolve(device) }
    const { api, emit, states, listeners } = fakeApi()
    const bridge = new BleBridge(api, bluetooth, clock)
    bridge.start()

    emit('ble.command', command(0.5))
    expect(states()).toEqual(['disconnected'])
    expect(await bridge.choose('key')).toBe('NW-RGB660')
    await clock.advance(0)
    expect(states().at(-1)).toBe('connected')
    await clock.advance(200)
    expect(device.written).toEqual(['78 81 01 01 FB', '78 87 05 32 20 32 00 00 88'])

    // Unchanged power is not resent; brightness changes are.
    emit('ble.command', command(0.6))
    await clock.advance(100)
    expect(device.written.at(-1)).toBe('78 87 05 3C 20 32 00 00 92')
    expect(device.written.filter((w) => w.startsWith('78 81'))).toHaveLength(1)

    // Lose the light: reconnects back off 2, 4, 8, 16, 16 s, then give up with an error.
    device.failConnect = true
    const droppedAt = clock.now()
    device.drop()
    await clock.advance(120_000)
    const tries = device.connects.slice(1)
    expect(tries).toHaveLength(MAX_RECONNECT_ATTEMPTS)
    expect(tries.map((t, i) => t - (i === 0 ? droppedAt : (tries[i - 1] as number)))).toEqual([2_000, 4_000, 8_000, 16_000, 16_000])
    expect(states().at(-1)).toBe('error')
    expect(clock.pending).toBe(0)

    // The operator presses Reconnect: it connects and the current state is sent again (power first).
    device.failConnect = false
    device.written = []
    bridge.reconnect('key')
    await clock.advance(200)
    expect(states().at(-1)).toBe('connected')
    expect(device.written[0]).toBe('78 81 01 01 FB')

    bridge.stop()
    expect(listeners.size).toBe(0)
  })

  it('cancels a chooser scan it did not ask for, and forwards a pick for one it did', async () => {
    const clock = new FakeTimers()
    let resolveRequest: (d: BleDevice) => void = () => undefined
    const bluetooth: BluetoothLike = { requestDevice: () => new Promise((r) => (resolveRequest = r)) }
    const { api, sent, emit } = fakeApi()
    const bridge = new BleBridge(api, bluetooth, clock)
    bridge.start()
    emit('ble.devices', { requestId: 4, devices: [{ deviceId: 'x', deviceName: 'Speaker' }], done: false })
    expect(sent.at(-1)).toEqual({ channel: 'ble.chooseDevice', payload: { requestId: 4, deviceId: null } })

    const choosing = bridge.choose('key')
    emit('ble.devices', { requestId: 5, devices: [{ deviceId: 'a', deviceName: 'Speaker' }, { deviceId: 'b', deviceName: 'NW-RGB480' }], done: false })
    expect(bridge.getSnapshot().chooser?.devices.map((d) => [d.deviceName, d.neewer])).toEqual([
      ['NW-RGB480', true],
      ['Speaker', false],
    ])
    bridge.pick('b')
    expect(sent.at(-1)).toEqual({ channel: 'ble.chooseDevice', payload: { requestId: 5, deviceId: 'b' } })
    emit('ble.devices', { requestId: 5, devices: [], done: true })
    expect(bridge.getSnapshot().chooser).toBeNull()
    resolveRequest(new FakeDevice(clock))
    await choosing
    await flush()
    bridge.stop()
  })

  it('Panic sends power-off before the waiting test-flash command can light the fixture', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(device) }, clock)
    bridge.start()
    const show = showWith({ fixtures: [{ id: 'key', name: 'key', kind: 'ble', driver: 'neewer', deviceName: device.name, variant: null }] })
    const sender = new BleCommandSender((cmd) => {
      emit('ble.command', cmd)
      return true
    })
    sender.update(show, new Map())
    await bridge.choose('key')
    await clock.advance(200)
    expect(device.written).toEqual(['78 81 01 02 FC'])

    bridge.testFlash('key')
    await flush()
    expect(device.written.at(-1)).toBe('78 81 01 01 FB')
    sender.update(show, new Map(), true)
    await clock.advance(150)
    expect(device.written).toEqual(['78 81 01 02 FC', '78 81 01 01 FB', '78 81 01 02 FC'])
    await clock.advance(600)
    expect(device.written).toHaveLength(3)
    bridge.stop()
  })

  it('a failed write is retried until the light has the latest state: the panic power-off is not lost', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit, states } = fakeApi()
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(device) }, clock)
    bridge.start()
    emit('ble.command', command(0.5))
    await bridge.choose('key')
    await clock.advance(200)
    expect(device.written).toEqual(['78 81 01 01 FB', '78 87 05 32 20 32 00 00 88'])

    // Panic: main sends intensity 0 once (it never resends an identical state). The write fails 3 times.
    device.failWrites = 3
    emit('ble.command', command(0))
    await clock.advance(50)
    expect(device.attempted.at(-1)).toBe('78 81 01 02 FC')
    expect(device.written).not.toContain('78 81 01 02 FC')
    expect(states().at(-1)).toBe('error')
    await clock.advance(10_000)
    expect(device.written.at(-1)).toBe('78 81 01 02 FC')
    expect(device.attempted.filter((a) => a === '78 81 01 02 FC')).toHaveLength(4)
    expect(states().at(-1)).toBe('connected')
    // Converged: no more writes once the light has the latest state.
    const n = device.attempted.length
    await clock.advance(60_000)
    expect(device.attempted).toHaveLength(n)
    expect(clock.pending).toBe(0)
    bridge.stop()
  })

  it('retries are bounded with backoff; past the bound the link is restarted and the state still converges', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(device) }, clock)
    bridge.start()
    emit('ble.command', command(0.5))
    await bridge.choose('key')
    await clock.advance(200)
    device.failWrites = 1_000
    const start = clock.now()
    const firstAt = device.attempted.length
    emit('ble.command', command(0))
    await clock.advance(20_000)
    expect(device.connects.length).toBeGreaterThanOrEqual(2) // gave up on this link and reconnected
    const onFirstLink = device.attempted.slice(firstAt, device.attemptsAtConnect[1]).filter((a) => a === '78 81 01 02 FC')
    expect(onFirstLink).toHaveLength(1 + MAX_WRITE_RETRIES) // the write and its bounded retries
    // 250, 500, 1000, 2000, 4000, 4000 ms between them, then the link restarts (2 s reconnect backoff).
    expect((device.connects[1] as number) - start).toBe(250 + 500 + 1_000 + 2_000 + 4_000 + 4_000 + 2_000)
    device.failWrites = 0
    await clock.advance(60_000)
    expect(device.written.at(-1)).toBe('78 81 01 02 FC')
    bridge.stop()
  })

  it('stops reconnecting when every connected link still fails to write', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(device) }, clock)
    bridge.start()
    emit('ble.command', command(0.5))
    await bridge.choose('key')
    await clock.advance(200)
    device.failWrites = 10_000
    emit('ble.command', command(0))
    await clock.advance(180_000)
    expect(device.connects).toHaveLength(1 + MAX_RECONNECT_ATTEMPTS)
    expect(clock.pending).toBe(0)
    expect(bridge.getSnapshot().lights.key?.message).toMatch(/press Reconnect/)
    device.failWrites = 0
    bridge.reconnect('key')
    await clock.advance(200)
    expect(device.written.at(-1)).toBe('78 81 01 02 FC')
    expect(bridge.getSnapshot().lights.key?.connection).toBe('connected')
    bridge.stop()
  })

  it('a saved name filters the scan and waits for the operator to confirm the device', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    let requested: unknown = null
    let confirm: (() => void) | undefined
    const bluetooth: BluetoothLike = {
      requestDevice: (opts) => {
        requested = opts
        return new Promise((resolve) => { confirm = () => resolve(device) })
      },
    }
    const { api, sent, emit, states } = fakeApi()
    const bridge = new BleBridge(api, bluetooth, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660' })
    await flush()
    const view = bridge.getSnapshot().lights['key']
    expect(view).toMatchObject({ needsReselect: true, deviceName: 'NW-RGB660', hasDevice: false, connection: 'disconnected' })
    expect(view?.message).toMatch(/^Needs re-selecting/)
    expect(states()).toEqual(['disconnected', 'disconnected'])
    expect((sent.filter((s) => s.channel === 'ble.state').at(-1)?.payload as { message: string }).message).toMatch(/^Needs re-selecting/)

    const chosen = bridge.reselect('key')
    expect(requested).toEqual({ filters: [{ name: 'NW-RGB660' }], optionalServices: [NEEWER_SERVICE_UUID] })
    emit('ble.devices', { requestId: 3, devices: [{ deviceId: 'other', deviceName: 'NW-RGB660' }, { deviceId: 'mine', deviceName: 'NW-RGB660' }], done: false })
    expect(bridge.getSnapshot().chooser?.devices).toHaveLength(2)
    expect(sent.filter((s) => s.channel === 'ble.chooseDevice')).toHaveLength(0)
    bridge.pick('mine')
    expect(sent.at(-1)).toEqual({ channel: 'ble.chooseDevice', payload: { requestId: 3, deviceId: 'mine' } })
    confirm?.()
    expect(await chosen).toBe('NW-RGB660')
    await clock.advance(200)
    expect(bridge.getSnapshot().lights['key']).toMatchObject({ needsReselect: false, connection: 'connected' })
    bridge.stop()
  })

  it('an existing browser grant does not identify a light saved by name alone', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const bluetooth: BluetoothLike = { requestDevice: () => Promise.reject(new Error('no gesture')), getDevices: () => Promise.resolve([device]) }
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, bluetooth, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660' })
    await clock.advance(200)
    expect(bridge.getSnapshot().lights['key']).toMatchObject({ needsReselect: true, connection: 'disconnected' })
    expect(device.written).toHaveLength(0)
    bridge.stop()
  })

  it('a fixture id of "__proto__" is an ordinary key in the snapshot', () => {
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, null, new FakeTimers())
    bridge.start()
    emit('ble.command', { ...command(0.5), fixtureId: '__proto__' })
    const lights = bridge.getSnapshot().lights
    expect(Object.hasOwn(lights, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(lights)).toBe(Object.prototype)
    bridge.stop()
  })

  describe('availability and chooser failures surface as clear messages, in bounded time', () => {
    it('no adapter: the snapshot says so, and choosing fails at once without opening a chooser', async () => {
      const clock = new FakeTimers()
      let requested = 0
      const bluetooth: BluetoothLike = {
        getAvailability: () => Promise.resolve(false),
        requestDevice: () => {
          requested++
          return Promise.reject(new Error('unreachable'))
        },
      }
      const { api } = fakeApi()
      const bridge = new BleBridge(api, bluetooth, clock)
      bridge.start()
      await flush()
      expect(bridge.getSnapshot()).toMatchObject({ availability: 'unavailable', availabilityMessage: NO_ADAPTER_MESSAGE })
      await expect(bridge.choose('key')).rejects.toThrow(NO_ADAPTER_MESSAGE)
      expect(requested).toBe(0)
      bridge.stop()
    })

    it('an adapter that appears later is picked up from availabilitychanged', async () => {
      const clock = new FakeTimers()
      const target = new EventTarget()
      const bluetooth: BluetoothLike = Object.assign(target, {
        getAvailability: () => Promise.resolve(false),
        requestDevice: () => Promise.reject(new Error('x')),
      })
      const { api } = fakeApi()
      const bridge = new BleBridge(api, bluetooth, clock)
      bridge.start()
      await flush()
      expect(bridge.getSnapshot().availability).toBe('unavailable')
      target.dispatchEvent(Object.assign(new Event('availabilitychanged'), { value: true }))
      expect(bridge.getSnapshot()).toMatchObject({ availability: 'available', availabilityMessage: null })
      bridge.stop()
    })

    it('getAvailability that never answers is reported after 3 s instead of hanging', async () => {
      const clock = new FakeTimers()
      const bluetooth: BluetoothLike = { getAvailability: () => new Promise(() => undefined), requestDevice: () => Promise.reject(new Error('x')) }
      const { api } = fakeApi()
      const bridge = new BleBridge(api, bluetooth, clock)
      bridge.start()
      expect(bridge.getSnapshot().availability).toBe('checking')
      await clock.advance(AVAILABILITY_TIMEOUT_MS)
      expect(bridge.getSnapshot()).toMatchObject({ availability: 'unknown' })
      expect(bridge.getSnapshot().availabilityMessage).toMatch(/did not answer within 3 s/)
      bridge.stop()
    })

    it('requestDevice failures become clear messages: no adapter, not allowed, and a chooser that never answers', async () => {
      const clock = new FakeTimers()
      const errors: Record<string, () => Promise<never>> = {
        adapter: () => Promise.reject(Object.assign(new Error('Bluetooth adapter not available.'), { name: 'NotFoundError' })),
        denied: () => Promise.reject(Object.assign(new Error('Must be handling a user gesture to show a permission request.'), { name: 'SecurityError' })),
        hang: () => new Promise<never>(() => undefined),
      }
      let mode = 'adapter'
      const bluetooth: BluetoothLike = { getAvailability: () => Promise.resolve(true), requestDevice: () => (errors[mode] as () => Promise<never>)() }
      const { api } = fakeApi()
      const bridge = new BleBridge(api, bluetooth, clock)
      bridge.start()
      await flush()
      await expect(bridge.choose('key')).rejects.toThrow(NO_ADAPTER_MESSAGE)
      expect(bridge.getSnapshot().availability).toBe('unavailable')
      mode = 'denied'
      // availability is re-checked on every attempt, so the adapter is "back" here
      await expect(bridge.choose('key')).rejects.toThrow('Bluetooth was not allowed: Must be handling a user gesture to show a permission request.')
      mode = 'hang'
      const hanging = bridge.choose('key')
      const outcome = hanging.then(
        () => 'resolved',
        (e: unknown) => (e as Error).message,
      )
      await clock.advance(REQUEST_TIMEOUT_MS)
      expect(await outcome).toMatch(/The Bluetooth device chooser did not answer within 70 s/)
      expect(bridge.getSnapshot().chooser).toBeNull()
      bridge.stop()
    })
  })
})
