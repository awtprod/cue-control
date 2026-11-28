import { describe, expect, it } from 'vitest'
import { BleBridge, MAX_RECONNECT_ATTEMPTS, type BridgeApi } from '../../../src/renderer/control/ble/bridge'
import { hex, NEEWER_SERVICE_UUID, NEEWER_WRITE_UUID } from '../../../src/renderer/control/ble/neewer'
import type { BleCharacteristic, BleDevice, BleGattServer, BluetoothLike } from '../../../src/renderer/control/ble/webBluetooth'
import type { BleCommand, EventChannel, EventPayload, SendChannel, SendPayload } from '../../../src/shared/ipc'
import { FakeTimers, flush } from './helpers'

class FakeDevice extends EventTarget implements BleDevice {
  readonly id = 'dev-1'
  readonly name = 'NW-RGB660'
  written: string[] = []
  connects: number[] = []
  failConnect = false
  private isConnected = false
  constructor(private readonly clock: FakeTimers) {
    super()
  }
  readonly gatt: BleGattServer = {
    connected: false,
    connect: () => {
      this.connects.push(this.clock.now())
      if (this.failConnect) return Promise.reject(new Error('out of range'))
      this.isConnected = true
      return Promise.resolve(this.gatt)
    },
    disconnect: () => {
      this.isConnected = false
    },
    getPrimaryService: (uuid) => {
      expect(uuid).toBe(NEEWER_SERVICE_UUID)
      return Promise.resolve({
        getCharacteristic: (c: string) => {
          expect(c).toBe(NEEWER_WRITE_UUID)
          const ch: BleCharacteristic = {
            properties: { write: true, writeWithoutResponse: true },
            writeValueWithoutResponse: (v) => {
              this.written.push(hex(new Uint8Array(v as ArrayBuffer)))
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
})
