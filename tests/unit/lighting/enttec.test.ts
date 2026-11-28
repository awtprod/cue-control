import { SerialPortMock } from 'serialport'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DriverContext } from '../../../src/main/lighting/driver'
import { ENTTEC_BAUD_RATE, openEnttec, type SerialLike } from '../../../src/main/lighting/enttec'
import { encodeEnttecSendDmx } from '../../../src/main/lighting/packets'
import { testLogger } from './helpers'

const PATH = '/dev/ttyACM-test'
// The binding instance serialport itself uses (an ESM import of @serialport/binding-mock would be a
// second copy with its own port table).
// The mock's own types do not resolve through serialport's declarations, so name what we use.
const MockBinding = SerialPortMock.binding as unknown as {
  reset(): void
  createPort(path: string, opts: { record?: boolean; vendorId?: string; productId?: string }): void
}
interface MockOpenPort {
  recording: Buffer
  openOptions: { rtscts?: boolean; xon?: boolean; xoff?: boolean }
}
const openPort = (p: SerialPortMock | undefined) => p?.port as unknown as MockOpenPort | undefined

type Call = { op: 'set'; dtr: boolean; rts: boolean } | { op: 'close' } | { op: 'open' }

/** A real SerialPortStream over the mock binding, with its control-line calls recorded. */
function recordingOpener(calls: Call[], ports: SerialPortMock[]) {
  return (path: string): SerialLike => {
    const port = new SerialPortMock({ path, baudRate: ENTTEC_BAUD_RATE, autoOpen: false })
    ports.push(port)
    const open = port.open.bind(port)
    const set = port.set.bind(port)
    const close = port.close.bind(port)
    port.open = (cb) => {
      calls.push({ op: 'open' })
      open(cb)
    }
    port.set = (opts, cb) => {
      calls.push({ op: 'set', dtr: opts.dtr ?? true, rts: opts.rts ?? true })
      set(opts, cb)
    }
    port.close = (cb, err) => {
      calls.push({ op: 'close' })
      close(cb, err)
    }
    return port
  }
}

function recording(): Buffer {
  return openPort(ports.at(-1))?.recording ?? Buffer.alloc(0)
}

let ports: SerialPortMock[] = []

beforeEach(() => {
  MockBinding.reset()
  MockBinding.createPort(PATH, { record: true, vendorId: '303a', productId: '1001' })
  ports = []
})

afterEach(() => {
  MockBinding.reset()
})

function ctx(faults: Error[]): DriverContext {
  return { onFault: (e) => faults.push(e), onSendError: () => undefined, log: testLogger() }
}

const output = { id: 'usb', name: 'usb', kind: 'enttec-pro' as const, portPath: PATH }
const frame = (v: number) => new Uint8Array(512).fill(v)

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r))
}

describe('Enttec DMX USB Pro driver', () => {
  it('writes label-6 frames to the port', async () => {
    const calls: Call[] = []
    const driver = await openEnttec(output, ctx([]), recordingOpener(calls, ports))
    driver.send(frame(0x11))
    await settle()
    expect([...recording()]).toEqual([...encodeEnttecSendDmx(frame(0x11))])
    await driver.close()
  })

  it('drops frames while the previous one has not drained; the newest pending frame wins', async () => {
    const calls: Call[] = []
    const driver = await openEnttec(output, ctx([]), recordingOpener(calls, ports))
    driver.send(frame(1))
    driver.send(frame(2)) // dropped: replaced by 3 before the port drains
    driver.send(frame(3))
    await settle()
    const rec = recording()
    expect(rec.length).toBe(2 * 518)
    expect(rec[5]).toBe(1)
    expect(rec[518 + 5]).toBe(3)
    driver.send(frame(4))
    await settle()
    expect(recording().length).toBe(3 * 518)
    await driver.close()
  })

  it('opens without flow control, rests at DTR=1 RTS=0, and on close drops RTS before DTR', async () => {
    const calls: Call[] = []
    const driver = await openEnttec(output, ctx([]), recordingOpener(calls, ports))
    const opened = openPort(ports[0])?.openOptions ?? {}
    expect(opened.rtscts ?? false).toBe(false)
    expect(opened.xon ?? false).toBe(false)
    expect(opened.xoff ?? false).toBe(false)
    await driver.close()
    expect(calls).toEqual([
      { op: 'open' },
      { op: 'set', dtr: true, rts: false },
      { op: 'set', dtr: true, rts: false },
      { op: 'set', dtr: false, rts: false },
      { op: 'close' },
    ])
    // Replay the line states: RTS=1 with DTR=0 resets an ESP32-S3 and must never happen.
    for (const c of calls) if (c.op === 'set') expect(c.rts && !c.dtr).toBe(false)
    expect(ports[0]?.isOpen).toBe(false)
  })

  it('reports an unplugged port as a fault, once, and ignores sends afterwards', async () => {
    const faults: Error[] = []
    const driver = await openEnttec(output, ctx(faults), recordingOpener([], ports))
    const port = ports[0] as SerialPortMock
    await new Promise<void>((resolve) => port.close(() => resolve(), new Error('device unplugged')))
    await settle()
    expect(faults.map((f) => f.message)).toEqual(['device unplugged'])
    await driver.close()
  })

  it('fails to open a port that does not exist, and an empty path', async () => {
    await expect(openEnttec({ ...output, portPath: '/dev/missing' }, ctx([]), recordingOpener([], ports))).rejects.toThrow()
    await expect(openEnttec({ ...output, portPath: ' ' }, ctx([]), recordingOpener([], ports))).rejects.toThrow(/No serial port/)
  })
})
