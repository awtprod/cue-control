// Enttec DMX USB Pro driver (label 6 "Output Only Send DMX Packet") over `serialport`.
//
// Also drives home-built dongles that speak the same protocol, such as an ESP32-S3 with native USB
// (VID 0x303A). Those reset when the host holds RTS=1 with DTR=0, so the control lines are handled
// carefully on every platform:
// - open without flow control (rtscts/xon/xoff off). POSIX opens with DTR=1 RTS=1; Windows with
//   DTR=1 (hupcl) RTS=0 (no rtscts). Neither is the reset state.
// - right after open, set DTR=1 RTS=0 (POSIX applies both lines in one TIOCMSET; Windows clears
//   RTS before it sets DTR), so every platform rests in the same safe state.
// - on close, drop RTS first (DTR=1 RTS=0), then DTR (DTR=0 RTS=0), then close.
// We never read from the port.

import { errorMessage } from '../../shared/errorMessage'
import { SerialPort } from 'serialport'
import type { DmxOutput } from '../../shared/schema'
import { toError, type DmxDriver, type DriverContext } from './driver'
import { encodeEnttecSendDmx } from './packets'

/** The Pro ignores the baud rate (it is a virtual COM port); CDC dongles do too. */
export const ENTTEC_BAUD_RATE = 57_600

/**
 * A 518-byte frame takes ~23 ms on the DMX line and far less over USB. A write still pending after
 * this long means the port is stuck (a dongle that stopped reading, a driver hang): report a fault
 * so the manager closes and reopens the port, instead of showing 'ok' while nothing goes out.
 */
export const WRITE_STALL_MS = 400

type Callback = (err: Error | null | undefined) => void

/** The slice of a serialport stream the driver uses (SerialPort, or SerialPortMock in tests). */
export interface SerialLike {
  readonly isOpen: boolean
  open(callback: Callback): void
  write(data: Buffer, callback: Callback): boolean
  set(options: { dtr: boolean; rts: boolean }, callback: Callback): void
  close(callback: Callback): void
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'close', listener: (err?: Error | null) => void): unknown
}

export type SerialOpener = (path: string) => SerialLike

export const openRealSerial: SerialOpener = (path) =>
  new SerialPort({
    path,
    baudRate: ENTTEC_BAUD_RATE,
    autoOpen: false,
    rtscts: false,
    xon: false,
    xoff: false,
    xany: false,
    hupcl: true,
  })

function call(fn: (cb: Callback) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      fn((err) => (err ? reject(err) : resolve()))
    } catch (err) {
      reject(toError(err))
    }
  })
}

/** DTR=1 RTS=0, then DTR=0 RTS=0. Never DTR=0 with RTS=1. */
export async function dropControlLines(port: SerialLike): Promise<void> {
  await call((cb) => port.set({ dtr: true, rts: false }, cb))
  await call((cb) => port.set({ dtr: false, rts: false }, cb))
}

export interface EnttecOptions {
  opener?: SerialOpener
  /** A write still pending after this long is a fault (the port is stuck). */
  writeStallMs?: number
}

export async function openEnttec(
  output: Extract<DmxOutput, { kind: 'enttec-pro' }>,
  ctx: DriverContext,
  options: EnttecOptions = {},
): Promise<DmxDriver> {
  const opener = options.opener ?? openRealSerial
  const path = output.portPath.trim()
  if (path === '') throw new Error('No serial port chosen')
  const port = opener(path)
  let closed = false
  // Registered before open so an early 'error' never goes unhandled (that would crash main).
  port.on('error', (err) => {
    if (!closed) ctx.onFault(err)
    else ctx.log.warn(`serial port ${path} error after close: ${errorMessage(err)}`)
  })
  port.on('close', (err) => {
    if (!closed) ctx.onFault(err ?? new Error(`Serial port ${path} closed`))
  })
  try {
    await call((cb) => port.open(cb))
    await call((cb) => port.set({ dtr: true, rts: false }, cb))
  } catch (err) {
    closed = true
    if (port.isOpen) await call((cb) => port.close(cb)).catch((e: unknown) => ctx.log.warn(`closing ${path} failed`, e))
    throw err
  }

  // One frame in flight; while it is, the newest frame waits in `pending` and replaces any older one.
  // Every write gets a token: a callback for anything but the current write (a write abandoned by
  // the watchdog that completes late) is ignored, so it can never restart or fault this driver.
  const stallMs = options.writeStallMs ?? WRITE_STALL_MS
  let writing = false
  let pending: Uint8Array | null = null
  let token = 0
  let watchdog: NodeJS.Timeout | undefined
  /** lighting.testOutput: resolved by the first write that started after the probe and completed. */
  let probes: Array<{ after: number; resolve: () => void; reject: (err: Error) => void }> = []
  const failProbes = (err: Error) => {
    const waiting = probes
    probes = []
    for (const p of waiting) p.reject(err)
  }
  const fault = (err: Error) => {
    failProbes(err)
    ctx.onFault(err)
  }
  const write = (universe: Uint8Array) => {
    writing = true
    const mine = ++token
    watchdog = setTimeout(() => {
      if (closed || mine !== token) return
      token++ // the stuck write's callback is now stale
      pending = null
      fault(new Error(`Serial write to ${path} has not completed in ${stallMs} ms; the port looks stuck`))
    }, stallMs)
    port.write(Buffer.from(encodeEnttecSendDmx(universe)), (err) => {
      if (mine !== token || closed) return
      clearTimeout(watchdog)
      writing = false
      if (err) {
        fault(err)
        return
      }
      const done = probes.filter((p) => p.after < mine)
      if (done.length > 0) {
        probes = probes.filter((p) => p.after >= mine)
        for (const p of done) p.resolve()
      }
      if (pending !== null) {
        const next = pending
        pending = null
        write(next)
      }
    })
  }

  const send = (universe: Uint8Array) => {
    if (closed) return
    if (writing) {
      pending = universe
      return
    }
    write(universe)
  }

  return {
    send,
    probe(universe) {
      if (closed) return Promise.reject(new Error('The output is closed'))
      if (writing) return Promise.reject(new Error('The output is busy sending DMX frames.'))
      return new Promise((resolve, reject) => {
        probes.push({
          after: token,
          resolve: () => resolve({ proof: 'port-accepting', message: `Port ${path} is open and accepting data. Nothing confirms that a DMX device is listening.` }),
          reject,
        })
        send(universe)
      })
    },
    async close() {
      if (closed) return
      closed = true
      pending = null
      clearTimeout(watchdog)
      failProbes(new Error('The output was closed'))
      if (!port.isOpen) return
      try {
        await dropControlLines(port)
      } catch (err) {
        ctx.log.warn(`could not drop the control lines of ${path}: ${errorMessage(err)}`)
      }
      await call((cb) => port.close(cb)).catch((err: unknown) => ctx.log.warn(`closing ${path} failed: ${errorMessage(err)}`))
    },
  }
}
