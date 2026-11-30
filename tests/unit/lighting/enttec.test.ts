import { SerialPortMock } from 'serialport'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const output = { id: 'usb', name: 'usb', kind: 'enttec-pro' as const, enabled: true, portPath: PATH }
const frame = (v: number) => new Uint8Array(512).fill(v)

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r))
}

describe('Enttec DMX USB Pro driver', () => {
  it('writes label-6 frames to the port', async () => {
    const calls: Call[] = []
    const driver = await openEnttec(output, ctx([]), { opener: recordingOpener(calls, ports) })
    driver.send(frame(0x11))
    await settle()
    expect([...recording()]).toEqual([...encodeEnttecSendDmx(frame(0x11))])
    await driver.close()
  })

  it('drops frames while the previous one has not drained; the newest pending frame wins', async () => {
    const calls: Call[] = []
    const driver = await openEnttec(output, ctx([]), { opener: recordingOpener(calls, ports) })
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

  it('reports a busy port instead of allowing a live frame to replace the test frame', async () => {
    const driver = await openEnttec(output, ctx([]), { opener: recordingOpener([], ports) })
    driver.send(frame(1))
    const probe = driver.probe?.(frame(2))
    driver.send(frame(3))
    await expect(probe).rejects.toThrow('The output is busy sending DMX frames.')
    await settle()
    await expect(driver.probe?.(frame(4))).resolves.toMatchObject({ proof: 'port-accepting' })
    expect([recording()[5], recording()[518 + 5], recording()[2 * 518 + 5]]).toEqual([1, 3, 4])
    await driver.close()
  })

  it('opens without flow control, rests at DTR=1 RTS=0, and on close drops RTS before DTR', async () => {
    const calls: Call[] = []
    const driver = await openEnttec(output, ctx([]), { opener: recordingOpener(calls, ports) })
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
    const driver = await openEnttec(output, ctx(faults), { opener: recordingOpener([], ports) })
    const port = ports[0] as SerialPortMock
    await new Promise<void>((resolve) => port.close(() => resolve(), new Error('device unplugged')))
    await settle()
    expect(faults.map((f) => f.message)).toEqual(['device unplugged'])
    await driver.close()
  })

  it('fails to open a port that does not exist, and an empty path', async () => {
    await expect(openEnttec({ ...output, portPath: '/dev/missing' }, ctx([]), { opener: recordingOpener([], ports) })).rejects.toThrow()
    await expect(openEnttec({ ...output, portPath: ' ' }, ctx([]), { opener: recordingOpener([], ports) })).rejects.toThrow(/No serial port/)
  })
})

describe('Enttec write watchdog', () => {
  /** A port whose writes can be told to stall (the callback is kept, not called). */
  class StallPort implements SerialLike {
    isOpen = false
    stall = false
    written: number[] = []
    stuck: Array<(err: Error | null) => void> = []
    open(cb: (err: Error | null) => void) {
      this.isOpen = true
      setImmediate(() => cb(null))
    }
    write(data: Buffer, cb: (err: Error | null) => void) {
      this.written.push(data[5] as number)
      if (this.stall) this.stuck.push(cb)
      else setImmediate(() => cb(null))
      return true
    }
    set(_o: { dtr: boolean; rts: boolean }, cb: (err: Error | null) => void) {
      setImmediate(() => cb(null))
    }
    close(cb: (err: Error | null) => void) {
      this.isOpen = false
      setImmediate(() => cb(null))
    }
    on() {
      return this
    }
  }

  it('a write that never completes is a fault: the manager reopens the port, and the stuck callback cannot disturb the new driver', async () => {
    const { OutputManager, realTimers } = await import('../../../src/main/lighting/outputManager')
    const opened: StallPort[] = []
    const manager = new OutputManager({
      factory: (o, c) =>
        o.kind === 'enttec-pro'
          ? openEnttec(o, c, {
              // Wide enough that all 8 sends below (10 ms apart; ~16 ms each with Windows' timer
              // resolution) happen while the first write is still stuck.
              writeStallMs: 250,
              opener: () => {
                const p = new StallPort()
                p.stall = opened.length === 0 // the first port hangs on its first write
                opened.push(p)
                return p
              },
            })
          : Promise.reject(new Error('x')),
      timers: realTimers(() => performance.now()),
      log: testLogger(),
      initialBackoffMs: 20,
    })
    const states: string[] = []
    const errors: Array<string | null> = []
    const watch = setInterval(() => {
      const h = manager.health()['usb']
      if (h && states.at(-1) !== h.state) {
        states.push(h.state)
        errors.push(h.error)
      }
    }, 2)
    manager.reconcile([output])
    await settle()
    for (let i = 1; i <= 8; i++) {
      manager.send('usb', frame(i))
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(opened[0]?.written).toEqual([1]) // one write, stuck; later frames wait behind it
    await vi.waitFor(() => expect(opened).toHaveLength(2), { timeout: 2_000, interval: 5 })
    await vi.waitFor(() => expect(manager.health()['usb']?.state).toBe('ok'), { timeout: 2_000, interval: 5 })
    clearInterval(watch)
    const r = states.indexOf('retrying')
    expect(r).toBeGreaterThan(0) // it stopped claiming 'ok' while nothing went out
    expect(states.slice(0, r)).not.toContain('retrying')
    expect(errors[r]).toMatch(/has not completed in 250 ms/)
    expect(opened[0]?.isOpen).toBe(false) // closed for the retry

    // The old port's write finally "completes" (and once more with an error): nothing changes.
    opened[0]?.stuck[0]?.(null)
    opened[0]?.stuck[0]?.(new Error('late error'))
    for (let i = 20; i < 25; i++) {
      manager.send('usb', frame(i))
      await settle()
    }
    expect(opened[1]?.written).toEqual([20, 21, 22, 23, 24])
    expect(opened[0]?.written).toEqual([1])
    expect(manager.health()['usb']).toMatchObject({ ok: true, state: 'ok' })
    await manager.dispose()
  })
})

describe('lighting.testOutput proof (serial)', () => {
  it('an Enttec output proves "port open and accepting data" once a frame was written', async () => {
    const { OutputManager, realTimers } = await import('../../../src/main/lighting/outputManager')
    const manager = new OutputManager({
      factory: (o, c) => (o.kind === 'enttec-pro' ? openEnttec(o, c, { opener: recordingOpener([], ports) }) : Promise.reject(new Error('x'))),
      timers: realTimers(() => performance.now()),
      log: testLogger(),
    })
    manager.reconcile([output])
    await settle()
    const result = await manager.test('usb', frame(0x42))
    expect(result).toEqual({ ok: true, proof: 'port-accepting', message: `Port ${PATH} is open and accepting data. Nothing confirms that a DMX device is listening.` })
    expect([...recording().subarray(0, 6)]).toEqual([0x7e, 6, 0x01, 0x02, 0x00, 0x42]) // the frame really was written
    await manager.dispose()
  })
})
