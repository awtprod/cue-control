// A DMX output that is switched off opens nothing and sends nothing (shared venue networks).

import { createSocket, type Socket } from 'node:dgram'
import { randomInt } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { DmxDriver, DriverFactory } from '../../../src/main/lighting/driver'
import { OutputManager, realTimers, type Timers } from '../../../src/main/lighting/outputManager'
import { LightingService } from '../../../src/main/lighting/service'
import { openArtNet, openSacn } from '../../../src/main/lighting/udp'
import { BleCommandSender } from '../../../src/main/lighting/bleCommands'
import type { FixtureState } from '../../../src/shared/engine'
import type { LightingFrame } from '../../../src/shared/ipc'
import type { DmxOutput, Show } from '../../../src/shared/schema'
import { dmx, FakeTimers, flush, showWith, testLogger } from './helpers'

const full: FixtureState = { intensity: 1, r: 1, g: 1, b: 1, cctK: null }

function out(id: string, enabled: boolean, over: Partial<Extract<DmxOutput, { kind: 'artnet' }>> = {}): DmxOutput {
  return { id, name: id, kind: 'artnet', host: '127.0.0.1', universe: 1, interfaceAddress: null, enabled, ...over }
}

function harness(factory: DriverFactory, timers: Timers = new FakeTimers()) {
  const manager = new OutputManager({ factory, timers, log: testLogger() })
  const frames: LightingFrame[] = []
  const service = new LightingService({
    engine: { lightFrame: () => new Map([['f', full]]), status: () => ({ blackout: false }) },
    manager,
    ble: new BleCommandSender(() => true),
    log: testLogger(),
    hasSubscribers: () => true,
    publish: (f) => frames.push(f),
  })
  const show = (enabled: boolean, extra: Partial<Extract<DmxOutput, { kind: 'artnet' }>> = {}): Show =>
    showWith({ outputs: [out('a', enabled, extra)], fixtures: [dmx('f', 'a', 1, 'dimmer')] })
  return { manager, service, frames, timers, show }
}

class FakeDriver implements DmxDriver {
  sent: number[] = []
  closed = 0
  send(u: Uint8Array) {
    this.sent.push(u[0] as number)
  }
  close() {
    this.closed++
    return Promise.resolve()
  }
}

describe('DMX output enabled switch', () => {
  it('a disabled output opens no driver and sends nothing; health is off; the monitor still shows its universe', async () => {
    const opened: string[] = []
    const h = harness((o) => {
      opened.push(o.id)
      return Promise.resolve(new FakeDriver())
    })
    h.service.setShow(h.show(false))
    await flush()
    for (let t = 0; t < 1_000; t += 25) h.service.frame(t)
    expect(opened).toEqual([])
    expect(h.manager.health()['a']).toEqual({ ok: false, error: null, state: 'off', retryInMs: null })
    const last = h.frames.at(-1) as LightingFrame
    expect(last.universes['a']?.[0]).toBe(255) // what WOULD be sent
    expect(last.outputs['a']?.state).toBe('off')
    expect(last.patch).toEqual([]) // patched to a switched-off output is not a problem
    expect(await h.manager.test('a', new Uint8Array(512))).toEqual({ ok: false, error: 'This output is switched off. Switch it on to test it.' })
    expect(opened).toEqual([]) // testing did not open it
  })

  it('enabling starts sending within a few frames; disabling stops within a frame and closes the driver', async () => {
    const drivers: FakeDriver[] = []
    const h = harness(() => {
      const d = new FakeDriver()
      drivers.push(d)
      return Promise.resolve(d)
    })
    h.service.setShow(h.show(false))
    h.service.frame(0)
    h.service.setShow(h.show(true))
    await flush()
    h.service.frame(25)
    h.service.frame(50)
    expect(drivers).toHaveLength(1)
    expect(drivers[0]?.sent).toEqual([255, 255])
    expect(h.manager.health()['a']?.state).toBe('ok')

    h.service.setShow(h.show(false))
    h.service.frame(75)
    h.service.frame(100)
    expect(drivers[0]?.sent).toEqual([255, 255]) // nothing after the switch-off
    await flush()
    expect(drivers[0]?.closed).toBe(1)
    expect(h.manager.health()['a']?.state).toBe('off')
  })

  it('panic sends a blackout only to enabled outputs', async () => {
    const drivers = new Map<string, FakeDriver>()
    const timers = new FakeTimers()
    const manager = new OutputManager({
      factory: (o) => {
        const d = new FakeDriver()
        drivers.set(o.id, d)
        return Promise.resolve(d)
      },
      timers,
      log: testLogger(),
    })
    const service = new LightingService({
      engine: { lightFrame: () => new Map([['f', full], ['g', full]]), status: () => ({ blackout: false }) },
      manager,
      ble: new BleCommandSender(() => true),
      log: testLogger(),
      hasSubscribers: () => false,
      publish: () => undefined,
    })
    service.setShow(showWith({ outputs: [out('on', true), out('off', false)], fixtures: [dmx('f', 'on', 1, 'dimmer'), dmx('g', 'off', 1, 'dimmer')] }))
    await flush()
    service.blackout(0)
    expect(drivers.get('on')?.sent).toEqual([0])
    expect(drivers.has('off')).toBe(false)
  })
})

describe('switched-off outputs on the wire', () => {
  const sockets: Socket[] = []
  afterEach(async () => {
    await Promise.all(sockets.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  })

  /** A listener on a random loopback address (Linux routes 127/8 to lo), else 127.0.0.1. */
  async function listener() {
    for (const address of [`127.${1 + randomInt(254)}.${randomInt(256)}.${1 + randomInt(254)}`, '127.0.0.1']) {
      const s = createSocket('udp4')
      const ok = await new Promise<boolean>((resolve) => {
        s.once('error', () => resolve(false))
        s.bind(0, address, () => resolve(true))
      })
      if (!ok) {
        await new Promise<void>((r) => s.close(() => r()))
        continue
      }
      sockets.push(s)
      const got: Buffer[] = []
      s.on('message', (m) => got.push(m))
      return { address, port: s.address().port, got }
    }
    throw new Error('no loopback address to bind')
  }

  it('a disabled Art-Net output opens no socket and sends nothing; enabled, real packets arrive', async () => {
    const rx = await listener()
    let socketsMade = 0
    const timers = realTimers(() => performance.now())
    const h = harness(
      (o, c) =>
        o.kind === 'artnet'
          ? openArtNet(o, c, {
              port: rx.port,
              createSocket: () => {
                socketsMade++
                return createSocket('udp4')
              },
            })
          : Promise.reject(new Error('x')),
      timers,
    )
    h.service.setShow(h.show(false, { host: rx.address }))
    for (let i = 0; i < 8; i++) {
      h.service.frame(performance.now())
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(socketsMade).toBe(0)
    expect(rx.got).toHaveLength(0)

    h.service.setShow(h.show(true, { host: rx.address }))
    for (let i = 0; i < 8 && rx.got.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25))
      h.service.frame(performance.now())
    }
    await new Promise((r) => setTimeout(r, 50))
    expect(socketsMade).toBe(1)
    expect(rx.got.length).toBeGreaterThan(0)
    expect(rx.got[0]?.[18]).toBe(255)
    await h.manager.dispose()
  })

  it('switching an sACN output off sends its stream-terminated packets and then nothing', async () => {
    const rx = await listener()
    const timers = realTimers(() => performance.now())
    const manager = new OutputManager({
      factory: (o, c) => (o.kind === 'sacn' ? openSacn(o, c, { port: rx.port, cid: new Uint8Array(16), sourceName: 't' }) : Promise.reject(new Error('x'))),
      timers,
      log: testLogger(),
    })
    const s = (enabled: boolean): DmxOutput => ({ id: 's', name: 's', kind: 'sacn', universe: 5, host: rx.address, priority: 100, interfaceAddress: null, enabled })
    manager.reconcile([s(true)])
    await new Promise((r) => setTimeout(r, 20))
    manager.send('s', new Uint8Array(512))
    await new Promise((r) => setTimeout(r, 30))
    manager.reconcile([s(false)])
    manager.send('s', new Uint8Array(512))
    await new Promise((r) => setTimeout(r, 100))
    expect(rx.got.map((p) => p[112])).toEqual([0, 0x40, 0x40, 0x40]) // one data packet, then terminated x3
    expect(manager.health()['s']?.state).toBe('off')
    await manager.dispose()
  })
})
