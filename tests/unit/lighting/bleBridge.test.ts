import { describe, expect, it } from 'vitest'
import {
  AVAILABILITY_TIMEOUT_MS,
  BLACKOUT_FLASH_MESSAGE,
  BleBridge,
  CONNECT_TIMEOUT_MS,
  MAX_RECONNECT_ATTEMPTS,
  MAX_WRITE_RETRIES,
  NO_ADAPTER_MESSAGE,
  TEST_FLASH_MS,
  REQUEST_TIMEOUT_MS,
  type BridgeApi,
} from '../../../src/renderer/control/ble/bridge'
import { hex, NEEWER_SERVICE_UUID, NEEWER_WRITE_UUID } from '../../../src/renderer/control/ble/neewer'
import type { BleCharacteristic, BleDevice, BleGattServer, BluetoothLike } from '../../../src/renderer/control/ble/webBluetooth'
import type { BleCommand, EventChannel, EventPayload, SendChannel, SendPayload } from '../../../src/shared/ipc'
import { FakeTimers, flush } from './helpers'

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
  /** connect() stays pending until comeUp(). */
  holdConnect = false
  /** The next this-many service lookups reject. */
  failServiceLookups = 0
  private held: Array<(g: BleGattServer) => void> = []
  private isConnected = false
  disconnects = 0
  constructor(
    private readonly clock: FakeTimers,
    readonly name = 'NW-RGB660',
    /** Web Bluetooth's own id: opaque, and not the system's Bluetooth id the chooser lists. */
    readonly id = 'dev-1',
  ) {
    super()
  }
  readonly gatt: BleGattServer = {
    connected: false,
    connect: () => {
      this.connects.push(this.clock.now())
      this.attemptsAtConnect.push(this.attempted.length)
      if (this.failConnect) return Promise.reject(new Error('out of range'))
      if (this.holdConnect) return new Promise<BleGattServer>((resolve) => this.held.push(resolve))
      this.isConnected = true
      Object.assign(this.gatt, { connected: true })
      return Promise.resolve(this.gatt)
    },
    disconnect: () => {
      if (!this.isConnected) return
      this.disconnects++
      this.isConnected = false
      Object.assign(this.gatt, { connected: false })
      this.dispatchEvent(new Event('gattserverdisconnected')) // as Web Bluetooth does
    },
    getPrimaryService: (uuid) => {
      expect(uuid).toBe(NEEWER_SERVICE_UUID)
      if (this.failServiceLookups > 0) {
        this.failServiceLookups--
        return Promise.reject(new Error('GATT Service not found'))
      }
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
  /** The radio link comes up: every connect() still pending resolves. */
  comeUp(): void {
    this.isConnected = true
    Object.assign(this.gatt, { connected: true })
    for (const resolve of this.held.splice(0)) resolve(this.gatt)
  }
  drop(): void {
    this.isConnected = false
    Object.assign(this.gatt, { connected: false })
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
  deviceId: null,
  variant: null,
  state: { intensity, r: 1, g: 1, b: 1, cctK: 3200 },
  blackout: false,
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
    expect(await bridge.choose('fill')).toMatchObject({ deviceName: second.name })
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
    emit('ble.fixtures', { fixtureIds: [] })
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
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, {
      requestDevice: () => Promise.resolve(old),
      getDevices: () => Promise.resolve([old, replacement]),
    }, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: old.name })
    await clock.advance(200)
    const prior = old.written.length
    emit('ble.command', { ...command(0.8), deviceName: replacement.name })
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
      getDevices: () => Promise.resolve([device]),
    }, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: device.name })
    await clock.advance(0)
    emit('ble.fixtures', { fixtureIds: [] })
    emit('ble.command', { ...command(0.6), fixtureId: 'next', deviceName: device.name })
    await clock.advance(200)
    expect(device.written).toEqual(['78 81 01 01 FB', '78 81 01 02 FC', '78 81 01 01 FB', '78 87 05 3C 20 32 00 00 92'])
    expect(device.gatt.connected).toBe(true)
    bridge.stop()
  })

  it('assigns a retiring device to only one of two fixtures that saved it', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, {
      requestDevice: () => Promise.resolve(device),
      getDevices: () => Promise.resolve([device]),
    }, clock)
    bridge.start()
    const chosen = bridge.choose('key')
    emit('ble.devices', { requestId: 1, devices: [{ deviceId: 'AA:01', deviceName: device.name }], done: false })
    bridge.pick('AA:01')
    await chosen
    const cue = { ...command(0.5), deviceName: device.name, deviceId: 'AA:01' }
    emit('ble.command', cue)
    await clock.advance(0)

    emit('ble.fixtures', { fixtureIds: ['first', 'second'] })
    emit('ble.command', { ...cue, fixtureId: 'first' })
    emit('ble.command', { ...cue, fixtureId: 'second' })
    await clock.advance(200)
    expect(bridge.getSnapshot().lights.first).toMatchObject({ hasDevice: true, connection: 'connected' })
    expect(bridge.getSnapshot().lights.second).toMatchObject({ hasDevice: false, needsReselect: true })
    expect(device.connects).toHaveLength(2)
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
    const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(old), getDevices: () => Promise.resolve([old, replacement]) }, clock)
    bridge.start()
    emit('ble.command', { ...command(1), deviceName: old.name })
    await clock.advance(0)
    expect(finish).toBeDefined()
    emit('ble.command', { ...command(0.8), deviceName: replacement.name })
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
    expect(await bridge.choose('key')).toEqual({ deviceName: 'NW-RGB660', deviceId: null })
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

  it('a fixture saved by name only (an older show) needs re-selecting, and Re-select waits for the operator to pick the unit', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    let requested: unknown = null
    let resolveRequest: (d: BleDevice) => void = () => undefined
    const bluetooth: BluetoothLike = {
      requestDevice: (opts) => {
        requested = opts
        return new Promise((resolve) => (resolveRequest = resolve))
      },
    } // no getDevices(): Electron 45 cannot restore a grant after a reload
    const { api, sent, emit, states } = fakeApi()
    const bridge = new BleBridge(api, bluetooth, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660' })
    await flush()
    const view = bridge.getSnapshot().lights['key']
    expect(view).toMatchObject({ needsReselect: true, deviceName: 'NW-RGB660', hasDevice: false, connection: 'disconnected' })
    expect(view?.message).toMatch(/^Needs re-selecting: only the name "NW-RGB660" is saved/)
    expect(states()).toEqual(['disconnected', 'disconnected'])
    expect((sent.filter((s) => s.channel === 'ble.state').at(-1)?.payload as { message: string }).message).toMatch(/^Needs re-selecting/)

    const chosen = bridge.reselect('key')
    expect(requested).toEqual({ filters: [{ name: 'NW-RGB660' }], optionalServices: [NEEWER_SERVICE_UUID] })
    // Two units advertise the saved name. Neither is picked for the operator.
    emit('ble.devices', { requestId: 3, devices: [{ deviceId: 'AA:BB:CC:00:00:02', deviceName: 'NW-RGB660' }, { deviceId: 'AA:BB:CC:00:00:01', deviceName: 'NW-RGB660' }], done: false })
    expect(sent.filter((s) => s.channel === 'ble.chooseDevice')).toHaveLength(0)
    expect(bridge.getSnapshot().chooser).toMatchObject({ preselect: 'NW-RGB660', preselectId: null })
    expect(bridge.getSnapshot().chooser?.devices.map((d) => d.label)).toEqual(['NW-RGB660 (…00:01)', 'NW-RGB660 (…00:02)']) // told apart
    bridge.pick('AA:BB:CC:00:00:02')
    expect(sent.at(-1)).toEqual({ channel: 'ble.chooseDevice', payload: { requestId: 3, deviceId: 'AA:BB:CC:00:00:02' } })
    resolveRequest(device)
    // The unit's id comes back with the name, so the show can save which one it is.
    expect(await chosen).toEqual({ deviceName: 'NW-RGB660', deviceId: 'AA:BB:CC:00:00:02' })
    await clock.advance(200)
    expect(bridge.getSnapshot().lights['key']).toMatchObject({ needsReselect: false, connection: 'connected' })
    bridge.stop()
  })

  describe('lights that advertise the same name (review finding 7)', () => {
    const A = 'AA:BB:CC:00:00:0A'
    const B = 'AA:BB:CC:00:00:0B'
    const listed = (...ids: string[]) => ids.map((deviceId) => ({ deviceId, deviceName: 'NW-RGB660' }))

    for (const order of [
      [A, B],
      [B, A],
    ]) {
      it(`Re-select with a saved id picks that unit in one click, found ${order[0] === A ? 'first' : 'last'}`, async () => {
        const clock = new FakeTimers()
        const device = new FakeDevice(clock)
        let resolveRequest: (d: BleDevice) => void = () => undefined
        const { api, sent, emit } = fakeApi()
        const bridge = new BleBridge(api, { requestDevice: () => new Promise((r) => (resolveRequest = r)) }, clock)
        bridge.start()
        emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660', deviceId: B })
        await flush()
        expect(bridge.getSnapshot().lights['key']?.message).toMatch(/^Needs re-selecting: "NW-RGB660" was chosen before/)
        const chosen = bridge.reselect('key')
        // The scan reports devices as it finds them: first only the unit found first.
        emit('ble.devices', { requestId: 8, devices: listed(order[0] as string), done: false })
        const picks = () => sent.filter((s) => s.channel === 'ble.chooseDevice').map((s) => (s.payload as { deviceId: string }).deviceId)
        expect(picks()).toEqual(order[0] === B ? [B] : []) // the other unit, found first, is not taken
        emit('ble.devices', { requestId: 8, devices: listed(...order), done: false })
        emit('ble.devices', { requestId: 8, devices: listed(...order), done: false })
        expect(picks()).toEqual([B]) // the saved unit, once
        resolveRequest(device)
        expect(await chosen).toEqual({ deviceName: 'NW-RGB660', deviceId: B })
        bridge.stop()
      })
    }

    it('two fixtures saved under one name never restore on their own, in either order the granted devices come', async () => {
      for (const reversed of [false, true]) {
        const clock = new FakeTimers()
        const one = new FakeDevice(clock, 'NW-RGB660', 'web-1')
        const two = new FakeDevice(clock, 'NW-RGB660', 'web-2')
        const granted = reversed ? [two, one] : [one, two]
        const { api, emit } = fakeApi()
        const bridge = new BleBridge(api, { requestDevice: () => Promise.reject(new Error('no gesture')), getDevices: () => Promise.resolve(granted) }, clock)
        bridge.start()
        emit('ble.command', { ...command(0.5), fixtureId: 'left', deviceName: 'NW-RGB660' })
        emit('ble.command', { ...command(0.5), fixtureId: 'right', deviceName: 'NW-RGB660' })
        await clock.advance(200)
        const lights = bridge.getSnapshot().lights
        expect(lights['left']).toMatchObject({ hasDevice: false, needsReselect: true })
        expect(lights['right']).toMatchObject({ hasDevice: false, needsReselect: true })
        expect(one.connects.length + two.connects.length).toBe(0) // not both on one unit, not swapped: none
        bridge.stop()
      }
    })

    it('a second fixture with the same name arriving later takes back a restore that was made on the name alone', async () => {
      const clock = new FakeTimers()
      const only = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.reject(new Error('no gesture')), getDevices: () => Promise.resolve([only]) }, clock)
      bridge.start()
      emit('ble.command', { ...command(0.5), fixtureId: 'left', deviceName: 'NW-RGB660' })
      await clock.advance(200)
      expect(bridge.getSnapshot().lights['left']).toMatchObject({ connection: 'connected' }) // one fixture, one granted unit
      expect(only.written[0]).toBe('78 81 01 01 FB')
      emit('ble.command', { ...command(0.5), fixtureId: 'right', deviceName: 'NW-RGB660' })
      await clock.advance(200)
      expect(bridge.getSnapshot().lights['left']).toMatchObject({ hasDevice: false, needsReselect: true })
      expect(bridge.getSnapshot().lights['right']).toMatchObject({ hasDevice: false, needsReselect: true })
      expect(only.disconnects).toBe(1)
      expect(only.written.at(-1)).toBe('78 81 01 02 FC')
      bridge.stop()
    })

    it('honours a pending pick when a same-name fixture arrives and retires the restored light', async () => {
      const clock = new FakeTimers()
      const device = new FakeDevice(clock)
      let resolveRequest: (d: BleDevice) => void = () => undefined
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, {
        requestDevice: () => new Promise((resolve) => { resolveRequest = resolve }),
        getDevices: () => Promise.resolve([device]),
      }, clock)
      bridge.start()
      emit('ble.command', { ...command(0.5), fixtureId: 'left', deviceName: device.name })
      await clock.advance(200)
      expect(bridge.getSnapshot().lights.left?.connection).toBe('connected')

      const chosen = bridge.choose('left')
      emit('ble.devices', { requestId: 9, devices: listed(A), done: false })
      emit('ble.command', { ...command(0.5), fixtureId: 'right', deviceName: device.name })
      bridge.pick(A)
      resolveRequest(device)
      await clock.advance(200)

      expect(await chosen).toEqual({ deviceName: device.name, deviceId: A })
      expect(device.disconnects).toBe(1)
      expect(device.attempted[(device.attemptsAtConnect[1] ?? 0) - 1]).toBe('78 81 01 02 FC')
      expect(bridge.getSnapshot().lights.left?.connection).toBe('connected')
      expect(bridge.getSnapshot().lights.right?.hasDevice).toBe(false)
      bridge.stop()
    })

    it('after a pick in this window, each fixture restores its own unit by id whatever order the granted devices come', async () => {
      for (const reversed of [false, true]) {
        const clock = new FakeTimers()
        const unitA = new FakeDevice(clock, 'NW-RGB660', 'web-a')
        const unitB = new FakeDevice(clock, 'NW-RGB660', 'web-b')
        let next: FakeDevice = unitA
        const granted: FakeDevice[] = []
        const bluetooth: BluetoothLike = {
          requestDevice: () => {
            granted.push(next)
            return Promise.resolve(next)
          },
          getDevices: () => Promise.resolve(reversed ? [...granted].reverse() : [...granted]),
        }
        const { api, emit } = fakeApi()
        const bridge = new BleBridge(api, bluetooth, clock)
        bridge.start()
        const pickFor = async (fixtureId: string, unit: FakeDevice, id: string) => {
          next = unit
          const chosen = bridge.choose(fixtureId)
          emit('ble.devices', { requestId: fixtureId === 'left' ? 1 : 2, devices: listed(A, B), done: false })
          bridge.pick(id)
          expect(await chosen).toEqual({ deviceName: 'NW-RGB660', deviceId: id })
          // The show saves it, and main says so.
          emit('ble.command', { ...command(0.5), fixtureId, deviceName: 'NW-RGB660', deviceId: id })
        }
        await pickFor('left', unitA, A)
        await pickFor('right', unitB, B)
        await clock.advance(200)
        // The operator swaps the two in the show (or opens a show that has them the other way round).
        emit('ble.command', { ...command(0.5), fixtureId: 'left', deviceName: 'NW-RGB660', deviceId: B })
        emit('ble.command', { ...command(0.5), fixtureId: 'right', deviceName: 'NW-RGB660', deviceId: A })
        await clock.advance(200)
        unitA.written = []
        unitB.written = []
        emit('ble.command', { ...command(0.9), fixtureId: 'left', deviceName: 'NW-RGB660', deviceId: B })
        await clock.advance(200)
        expect(unitB.written).toEqual(['78 87 05 5A 20 32 00 00 B0']) // left's cue goes to unit B
        expect(unitA.written).toEqual([])
        bridge.stop()
      }
    })
  })

  describe('a connect attempt left behind by a reassignment never keeps its unit connected (PR 14 review R4, R5)', () => {
    /** Fixture `key` starts connecting to `old` (connect() pending), then the show gives it `replacement`. */
    async function reassigned() {
      const clock = new FakeTimers()
      const old = new FakeDevice(clock, 'NW-A', 'a')
      const replacement = new FakeDevice(clock, 'NW-B', 'b')
      old.holdConnect = true
      const { api, sent, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(old), getDevices: () => Promise.resolve([old, replacement]) }, clock)
      bridge.start()
      const statesOf = (fixtureId: string) =>
        sent.filter((s) => s.channel === 'ble.state' && (s.payload as { fixtureId: string }).fixtureId === fixtureId).map((s) => (s.payload as { connection: string }).connection)
      emit('ble.command', { ...command(1), deviceName: old.name })
      await clock.advance(0)
      expect(old.connects).toHaveLength(1)
      emit('ble.command', { ...command(0.8), deviceName: replacement.name })
      await clock.advance(200)
      expect(replacement.written.length).toBeGreaterThan(0)
      expect(statesOf('key').at(-1)).toBe('connected')
      return { clock, old, replacement, bridge, emit, statesOf }
    }
    /** The old unit is wanted again: by the same fixture, or by another fixture of the show. */
    const owners = [
      { who: 'the same fixture is given the old unit again', fixtureId: 'key' },
      { who: 'another fixture is given the old unit', fixtureId: 'fill' },
    ]

    it('the old link comes up and its service lookup then fails: the old unit is disconnected', async () => {
      const { clock, old, replacement, bridge, emit, statesOf } = await reassigned()
      old.failServiceLookups = 1
      const reported = statesOf('key').length
      const before = replacement.written.length
      old.comeUp()
      await clock.advance(120_000)
      expect(old.gatt.connected).toBe(false)
      expect(old.connects).toHaveLength(1) // no reconnect to the retired unit
      expect(old.attempted).toHaveLength(0)
      // The replacement is untouched: still connected, nothing reported, and it gets the next cue.
      expect(replacement.gatt.connected).toBe(true)
      expect(replacement.disconnects).toBe(0)
      expect(statesOf('key')).toHaveLength(reported)
      emit('ble.command', { ...command(0.3), deviceName: replacement.name })
      await clock.advance(200)
      expect(replacement.written.length).toBeGreaterThan(before)
      expect(old.attempted).toHaveLength(0)
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ deviceName: 'NW-B', connection: 'connected', message: null })
      bridge.stop()
    })

    it('the old attempt times out and its connect() succeeds afterwards: the old unit is disconnected', async () => {
      const { clock, old, replacement, bridge, emit, statesOf } = await reassigned()
      await clock.advance(CONNECT_TIMEOUT_MS + 1_000)
      const reported = statesOf('key').length
      const before = replacement.written.length
      old.comeUp() // the unit comes into range: the connect() nobody waits for any more resolves
      await clock.advance(120_000)
      expect(old.gatt.connected).toBe(false)
      expect(old.connects).toHaveLength(1)
      expect(old.attempted).toHaveLength(0)
      expect(replacement.gatt.connected).toBe(true)
      expect(replacement.disconnects).toBe(0)
      expect(statesOf('key')).toHaveLength(reported)
      emit('ble.command', { ...command(0.3), deviceName: replacement.name })
      await clock.advance(200)
      expect(replacement.written.length).toBeGreaterThan(before)
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ deviceName: 'NW-B', connection: 'connected', message: null })
      bridge.stop()
    })

    it.each(owners)('$who before the old service lookup fails: the unit stays connected for its owner', async ({ fixtureId }) => {
      const { clock, old, replacement, bridge, emit, statesOf } = await reassigned()
      old.failServiceLookups = 1 // the retired attempt's lookup; the owner's own lookup succeeds
      emit('ble.command', { ...command(0.6), fixtureId, deviceName: old.name })
      await clock.advance(0)
      expect(old.connects).toHaveLength(2) // the owner's attempt is pending next to the retired one
      old.comeUp()
      await clock.advance(120_000)
      expect(old.gatt.connected).toBe(true)
      expect(old.disconnects).toBe(0)
      expect(old.connects).toHaveLength(2)
      expect(old.written.length).toBeGreaterThan(0)
      expect(statesOf(fixtureId).at(-1)).toBe('connected')
      expect(statesOf(fixtureId)).not.toContain('error')
      const before = old.written.length
      emit('ble.command', { ...command(0.3), fixtureId, deviceName: old.name })
      await clock.advance(200)
      expect(old.written.length).toBeGreaterThan(before)
      expect(bridge.getSnapshot().lights[fixtureId]).toMatchObject({ deviceName: 'NW-A', connection: 'connected', message: null })
      if (fixtureId === 'fill') {
        // `key` keeps the replacement: link, status and writes.
        expect(replacement.gatt.connected).toBe(true)
        expect(replacement.disconnects).toBe(0)
        expect(statesOf('key').at(-1)).toBe('connected')
        const kept = replacement.written.length
        emit('ble.command', { ...command(0.4), deviceName: replacement.name })
        await clock.advance(200)
        expect(replacement.written.length).toBeGreaterThan(kept)
      } else {
        expect(replacement.gatt.connected).toBe(false) // `key` moved back: the replacement is let go
      }
      bridge.stop()
    })

    it.each(owners)('$who before the timed-out connect() succeeds: the unit stays connected for its owner', async ({ fixtureId }) => {
      const { clock, old, replacement, bridge, emit, statesOf } = await reassigned()
      await clock.advance(CONNECT_TIMEOUT_MS + 1_000)
      old.holdConnect = false
      emit('ble.command', { ...command(0.6), fixtureId, deviceName: old.name })
      await clock.advance(200)
      expect(old.gatt.connected).toBe(true)
      const before = old.written.length
      expect(before).toBeGreaterThan(0)
      const reported = statesOf(fixtureId).length
      old.comeUp() // the retired attempt's connect() resolves on the link its new owner is using
      await clock.advance(120_000)
      expect(old.gatt.connected).toBe(true)
      expect(old.disconnects).toBe(0)
      expect(old.connects).toHaveLength(2)
      expect(statesOf(fixtureId)).toHaveLength(reported) // no drop, no reconnect
      emit('ble.command', { ...command(0.3), fixtureId, deviceName: old.name })
      await clock.advance(200)
      expect(old.written.length).toBeGreaterThan(before)
      expect(bridge.getSnapshot().lights[fixtureId]).toMatchObject({ deviceName: 'NW-A', connection: 'connected', message: null })
      if (fixtureId === 'fill') {
        expect(replacement.gatt.connected).toBe(true)
        expect(replacement.disconnects).toBe(0)
        expect(statesOf('key').at(-1)).toBe('connected')
        const kept = replacement.written.length
        emit('ble.command', { ...command(0.4), deviceName: replacement.name })
        await clock.advance(200)
        expect(replacement.written.length).toBeGreaterThan(kept)
      } else {
        expect(replacement.gatt.connected).toBe(false)
      }
      bridge.stop()
    })
  })

  describe('a show change never leaves a fixture driving the previous show\'s light (review finding 4)', () => {
    it('two shows share a fixture id but save different lights: the old light gets nothing of the new show', async () => {
      const clock = new FakeTimers()
      const oldLight = new FakeDevice(clock, 'NW-RGB660', 'web-old')
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(oldLight) }, clock)
      bridge.start()
      emit('ble.fixtures', { fixtureIds: ['key'] })
      emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660' })
      await bridge.choose('key')
      await clock.advance(200)
      expect(oldLight.written.at(-1)).toBe('78 87 05 32 20 32 00 00 88')
      const before = oldLight.attempted.length

      // The other show is opened: same fixture id, another light saved, a brighter look.
      emit('ble.fixtures', { fixtureIds: ['key'] })
      emit('ble.command', { ...command(1), deviceName: 'NW-RGB480' })
      await clock.advance(60_000)
      expect(oldLight.attempted.slice(before)).toEqual(['78 81 01 02 FC'])
      expect(oldLight.disconnects).toBe(1)
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ hasDevice: false, deviceName: 'NW-RGB480', needsReselect: true })
      expect(clock.pending).toBe(0) // no reconnect or retry left running against the old light
      bridge.stop()
    })

    it('the same name but another saved id is another light too', async () => {
      const clock = new FakeTimers()
      const oldLight = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(oldLight) }, clock)
      bridge.start()
      const chosen = bridge.choose('key')
      emit('ble.devices', { requestId: 1, devices: [{ deviceId: 'AA:01', deviceName: 'NW-RGB660' }], done: false })
      bridge.pick('AA:01')
      expect(await chosen).toEqual({ deviceName: 'NW-RGB660', deviceId: 'AA:01' })
      emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660', deviceId: 'AA:01' })
      await clock.advance(200)
      const before = oldLight.attempted.length
      emit('ble.command', { ...command(1), deviceName: 'NW-RGB660', deviceId: 'AA:02' })
      await clock.advance(1_000)
      expect(oldLight.attempted.slice(before)).toEqual(['78 81 01 02 FC'])
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ hasDevice: false, needsReselect: true })
      bridge.stop()
    })

    it('a show that saves the same light keeps the link (Save As, reopening): no disconnect', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(light) }, clock)
      bridge.start()
      emit('ble.command', command(0.5))
      await bridge.choose('key')
      // Commands still on their way with the old saved device (none) must not undo the choice...
      emit('ble.command', command(0.6))
      await clock.advance(200)
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ hasDevice: true, connection: 'connected' })
      // ...and the show saving the chosen name is the same light.
      emit('ble.fixtures', { fixtureIds: ['key'] })
      emit('ble.command', { ...command(0.7), deviceName: 'NW-RGB660' })
      await clock.advance(200)
      expect(light.disconnects).toBe(0)
      expect(light.written.at(-1)).toBe('78 87 05 46 20 32 00 00 9C')
      bridge.stop()
    })

    it('a fixture that left the show is retired: link dropped, reconnect timer gone, and a late chooser binds nothing', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      let resolveRequest: (d: BleDevice) => void = () => undefined
      let hold = false
      const bluetooth: BluetoothLike = { requestDevice: () => (hold ? new Promise((r) => (resolveRequest = r)) : Promise.resolve(light)) }
      const { api, sent, emit } = fakeApi()
      const bridge = new BleBridge(api, bluetooth, clock)
      bridge.start()
      emit('ble.fixtures', { fixtureIds: ['key', 'fill'] })
      emit('ble.command', command(0.5))
      emit('ble.command', { ...command(0.5), fixtureId: 'fill' })
      await bridge.choose('key')
      await clock.advance(200)
      // The light drops out of range: the bridge is waiting to reconnect.
      light.failConnect = true
      light.drop()
      await clock.advance(100)
      expect(clock.pending).toBe(1)
      const connectsBefore = light.connects.length
      // A chooser is open for the other fixture when both leave the show.
      hold = true
      const choosing = bridge.choose('fill')
      emit('ble.devices', { requestId: 6, devices: [{ deviceId: 'x', deviceName: 'NW-RGB660' }], done: false })

      emit('ble.fixtures', { fixtureIds: [] }) // another show, without these fixtures
      expect(Object.keys(bridge.getSnapshot().lights)).toEqual([])
      expect(bridge.getSnapshot().chooser).toBeNull()
      expect(sent.at(-1)).toEqual({ channel: 'ble.chooseDevice', payload: { requestId: 6, deviceId: null } })
      // The system chooser answers late with a device anyway.
      const late = new FakeDevice(clock, 'NW-RGB660', 'web-late')
      resolveRequest(late)
      expect(await choosing).toBeNull()
      await clock.advance(120_000)
      expect(late.connects).toHaveLength(0)
      expect(light.connects).toHaveLength(connectsBefore) // no reconnect to the old show's light
      expect(clock.pending).toBe(0)
      expect(Object.keys(bridge.getSnapshot().lights)).toEqual([])
      bridge.stop()
    })

    it('a connected light of a removed fixture is powered off before disconnecting', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(light) }, clock)
      bridge.start()
      emit('ble.command', command(0.5))
      await bridge.choose('key')
      await clock.advance(200)
      emit('ble.fixtures', { fixtureIds: ['someone-else'] })
      await clock.advance(0)
      expect(light.written.at(-1)).toBe('78 81 01 02 FC')
      expect(light.disconnects).toBe(1)
      expect(bridge.getSnapshot().lights['key']).toBeUndefined()
      await clock.advance(60_000)
      expect(light.connects).toHaveLength(1)
      bridge.stop()
    })
  })

  describe('Forget (review finding 16)', () => {
    it('drops the link and the name, is not undone by a command still carrying the saved device, and stays empty once the show is cleared', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      // getDevices() still lists the light in this run: the easiest way for it to come straight back.
      const bluetooth: BluetoothLike = { requestDevice: () => Promise.resolve(light), getDevices: () => Promise.resolve([light]) }
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, bluetooth, clock)
      bridge.start()
      emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660' })
      await clock.advance(200)
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ connection: 'connected' })

      bridge.forget('key')
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ hasDevice: false, deviceName: null, needsReselect: false, connection: 'disconnected', message: 'No Bluetooth device chosen.' })
      emit('ble.command', { ...command(0.6), deviceName: 'NW-RGB660' }) // the show edit has not arrived yet
      await clock.advance(200)
      expect(light.written.at(-1)).toBe('78 81 01 02 FC')
      expect(light.disconnects).toBe(1)
      expect(light.connects).toHaveLength(1)
      emit('ble.command', { ...command(0.6), deviceName: null }) // the show no longer saves a device
      await clock.advance(10_000)
      expect(light.connects).toHaveLength(1)
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ hasDevice: false, deviceName: null, needsReselect: false })
      bridge.stop()
    })

    it('also forgets a saved light that was never reconnected (waiting for Re-select)', async () => {
      const clock = new FakeTimers()
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.reject(new Error('x')) }, clock)
      bridge.start()
      emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660', deviceId: 'AA:01' })
      await flush()
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ needsReselect: true, deviceName: 'NW-RGB660' })
      bridge.forget('key')
      expect(bridge.getSnapshot().lights['key']).toMatchObject({ needsReselect: false, deviceName: null, message: 'No Bluetooth device chosen.' })
      bridge.stop()
    })
  })

  describe('Test flash under blackout (review finding 1)', () => {
    it('is refused with the reason and writes nothing while blackout is on', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(light) }, clock)
      bridge.start()
      emit('ble.command', { ...command(0), blackout: true })
      await bridge.choose('key')
      await clock.advance(200)
      const before = light.attempted.length
      expect(bridge.testFlash('key')).toBe(BLACKOUT_FLASH_MESSAGE)
      await clock.advance(5_000)
      expect(light.attempted).toHaveLength(before)
      // Blackout off: the flash works and the light goes back to the cue state afterwards.
      emit('ble.command', { ...command(0), blackout: false })
      await clock.advance(200)
      expect(bridge.testFlash('key')).toBeNull()
      await clock.advance(100)
      expect(light.written.at(-1)).toBe('78 87 05 64 38 32 00 00 D2') // full, white
      await clock.advance(TEST_FLASH_MS + 500)
      expect(light.written.at(-1)).toBe('78 81 01 02 FC') // off again
      bridge.stop()
    })

    it('blackout during a flash ends it now, and the flash does not come back', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(light) }, clock)
      bridge.start()
      emit('ble.command', command(0.5))
      await bridge.choose('key')
      await clock.advance(200)
      expect(bridge.testFlash('key')).toBeNull()
      await clock.advance(100)
      emit('ble.command', { ...command(0), blackout: true })
      await clock.advance(200)
      expect(light.written.at(-1)).toBe('78 81 01 02 FC') // dark within the write queue's pace
      const n = light.attempted.length
      await clock.advance(TEST_FLASH_MS * 5)
      expect(light.attempted).toHaveLength(n) // the flash's "back to the cue" timer is gone too
      expect(clock.pending).toBe(0)
      expect(bridge.testFlash('fixture-that-is-not-here')).toBe('This light is not connected.')
      bridge.stop()
    })

    it('blackout while the flash is still waiting to be written: the power-off is the last frame the light gets', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(light) }, clock)
      bridge.start()
      emit('ble.command', command(0.5))
      await bridge.choose('key')
      await clock.advance(200)
      // A cue change was written a moment ago, so both flash frames (power on, full) wait their turn.
      emit('ble.command', command(0.6))
      await clock.advance(10)
      const before = light.written.length
      expect(bridge.testFlash('key')).toBeNull()
      emit('ble.command', { ...command(0), blackout: true })
      await clock.advance(TEST_FLASH_MS * 5)
      // Not "off, then full": a frame written after the power-off could light the lamp again.
      expect(light.written.slice(before)).toEqual(['78 81 01 02 FC'])
      expect(clock.pending).toBe(0)
      bridge.stop()
    })

    it('Panic right after GO from dark: the frames of the look that were still waiting are not written after the power-off', async () => {
      const clock = new FakeTimers()
      const light = new FakeDevice(clock)
      const { api, emit } = fakeApi()
      const bridge = new BleBridge(api, { requestDevice: () => Promise.resolve(light) }, clock)
      bridge.start()
      emit('ble.command', command(0))
      await bridge.choose('key')
      await clock.advance(200)
      expect(light.written).toEqual(['78 81 01 02 FC'])
      // The link came up dark a moment ago. GO, and Panic before the look's first frame had its turn.
      emit('ble.command', command(0.01))
      await clock.advance(60)
      emit('ble.command', command(0))
      await clock.advance(10)
      const before = light.written.length
      emit('ble.command', command(0.8))
      emit('ble.command', { ...command(0), blackout: true })
      await clock.advance(1_000)
      expect(light.written.slice(before)).toEqual(['78 81 01 02 FC'])
      // The next look after the blackout is written in full, power first.
      emit('ble.command', command(0.8))
      await clock.advance(200)
      expect(light.written.slice(before + 1)).toEqual(['78 81 01 01 FB', '78 87 05 50 20 32 00 00 A6'])
      bridge.stop()
    })
  })

  it('with getDevices() the saved light reconnects without a click', async () => {
    const clock = new FakeTimers()
    const device = new FakeDevice(clock)
    const bluetooth: BluetoothLike = { requestDevice: () => Promise.reject(new Error('no gesture')), getDevices: () => Promise.resolve([device]) }
    const { api, emit } = fakeApi()
    const bridge = new BleBridge(api, bluetooth, clock)
    bridge.start()
    emit('ble.command', { ...command(0.5), deviceName: 'NW-RGB660' })
    await clock.advance(200)
    expect(bridge.getSnapshot().lights['key']).toMatchObject({ needsReselect: false, connection: 'connected' })
    expect(device.written[0]).toBe('78 81 01 01 FB')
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
