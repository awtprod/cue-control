import { createSocket, type Socket } from 'node:dgram'
import type { networkInterfaces } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { sacnMulticastAddress } from '../../../src/main/lighting/packets'
import { interfaceBroadcasts, listIpv4Interfaces, MAX_IN_FLIGHT, needsBroadcast, openArtNet, openSacn } from '../../../src/main/lighting/udp'
import type { DmxDriver } from '../../../src/main/lighting/driver'
import { testLogger } from './helpers'

const sockets: Socket[] = []
const drivers: DmxDriver[] = []

afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()))
  await Promise.all(sockets.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

async function receiver(): Promise<{ port: number; next(count: number): Promise<Buffer[]> }> {
  const s = createSocket('udp4')
  sockets.push(s)
  const got: Buffer[] = []
  const waiters: Array<() => void> = []
  s.on('message', (msg) => {
    got.push(msg)
    for (const w of waiters.splice(0)) w()
  })
  await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', () => resolve()))
  const port = s.address().port
  return {
    port,
    async next(count) {
      const deadline = Date.now() + 2_000
      while (got.length < count) {
        if (Date.now() > deadline) throw new Error(`only ${got.length} of ${count} packets arrived`)
        await new Promise<void>((resolve) => {
          waiters.push(resolve)
          setTimeout(resolve, 50)
        })
      }
      return got.splice(0, count)
    },
  }
}

function ctx(faults: Error[] = []) {
  return { onFault: (e: Error) => faults.push(e), onSendError: () => undefined, log: testLogger() }
}

const universe = Uint8Array.from({ length: 512 }, (_, i) => (i * 7) & 0xff)

describe('UDP drivers over loopback', () => {
  it('Art-Net unicast: ArtDmx packets with increasing sequence numbers arrive byte for byte', async () => {
    const rx = await receiver()
    const faults: Error[] = []
    const driver = await openArtNet({ id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '127.0.0.1', universe: 0x0103, interfaceAddress: null }, ctx(faults), { port: rx.port })
    drivers.push(driver)
    driver.send(universe)
    driver.send(new Uint8Array(512))
    const [first, second] = await rx.next(2)
    expect(first?.length).toBe(530)
    expect([...(first as Buffer).subarray(0, 18)]).toEqual([0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00, 0x00, 0x50, 0x00, 14, 1, 0, 0x03, 0x01, 0x02, 0x00])
    expect([...(first as Buffer).subarray(18)]).toEqual([...universe])
    expect(second?.[12]).toBe(2)
    expect([...(second as Buffer).subarray(18)].every((v) => v === 0)).toBe(true)
    expect(faults).toEqual([])
  })

  it('sACN unicast: data packets, then three stream-terminated packets on close', async () => {
    const rx = await receiver()
    const cid = Uint8Array.from({ length: 16 }, (_, i) => i)
    const driver = await openSacn(
      { id: 's', name: 's', kind: 'sacn', enabled: true, host: '127.0.0.1', universe: 7, priority: 150, interfaceAddress: null },
      ctx(),
      { port: rx.port, cid, sourceName: 'Test source' },
    )
    driver.send(universe)
    const [data] = await rx.next(1)
    expect(data?.length).toBe(638)
    expect([...(data as Buffer).subarray(22, 38)]).toEqual([...cid])
    expect(data?.[108]).toBe(150)
    expect(data?.[111]).toBe(0)
    expect([data?.[113], data?.[114]]).toEqual([0, 7])
    expect([...(data as Buffer).subarray(126)]).toEqual([...universe])
    await driver.close()
    const terminated = await rx.next(3)
    expect(terminated.map((p) => p[112])).toEqual([0x40, 0x40, 0x40])
    expect(terminated.map((p) => p[111])).toEqual([1, 2, 3])
  })

  it('a send after close is ignored, not thrown', async () => {
    const rx = await receiver()
    const driver = await openArtNet({ id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '127.0.0.1', universe: 0, interfaceAddress: null }, ctx(), { port: rx.port })
    await driver.close()
    expect(() => driver.send(universe)).not.toThrow()
  })

  it('an empty host fails to open (so the manager retries)', async () => {
    await expect(openArtNet({ id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '  ', universe: 0, interfaceAddress: null }, ctx())).rejects.toThrow(/No host/)
  })
})

describe('broadcast detection', () => {
  it('enables SO_BROADCAST only for broadcast addresses', () => {
    const local = new Set(['192.168.1.127'])
    expect(needsBroadcast('255.255.255.255', local)).toBe(true)
    expect(needsBroadcast('2.255.255.255', local)).toBe(true)
    expect(needsBroadcast('10.0.0.255', local)).toBe(true)
    expect(needsBroadcast('192.168.1.127', local)).toBe(true)
    expect(needsBroadcast('192.168.1.20', local)).toBe(false)
    expect(needsBroadcast('127.0.0.1', local)).toBe(false)
  })

  it('computes directed broadcasts from interface masks', () => {
    const set = interfaceBroadcasts({
      eth0: [{ address: '192.168.1.20', netmask: '255.255.255.128', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null }],
      eth1: [{ address: '10.1.2.3', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null }],
    })
    expect([...set].sort()).toEqual(['10.1.255.255', '192.168.1.127'])
  })
})

// ---------- soft send errors, interface choice, multicast (fake sockets where the OS cannot be made to fail) ----------

type SendCb = (err: Error | null) => void

/** A dgram-like socket whose sends fail with `failWith` while it is set. Records every call. */
class FakeSocket {
  failWith: (Error & { code?: string }) | null = null
  sent: Array<{ data: Uint8Array; port: number; address: string }> = []
  calls: string[] = []
  private errorListeners: Array<(e: Error) => void> = []
  bind(port: number, address: string | undefined, cb: () => void) {
    this.calls.push(`bind ${port} ${address ?? '*'}`)
    setImmediate(cb)
  }
  setBroadcast(flag: boolean) {
    this.calls.push(`broadcast ${flag}`)
  }
  setMulticastInterface(address: string) {
    this.calls.push(`multicastInterface ${address}`)
  }
  send(data: Uint8Array, port: number, address: string, cb: SendCb) {
    this.sent.push({ data: Uint8Array.from(data), port, address })
    const err = this.failWith
    setImmediate(() => cb(err))
  }
  close(cb: () => void) {
    this.calls.push('close')
    setImmediate(cb)
  }
  on(_e: 'error', l: (e: Error) => void) {
    this.errorListeners.push(l)
  }
  once(_e: 'error', l: (e: Error) => void) {
    this.errorListeners.push(l)
  }
  off(_e: 'error', l: (e: Error) => void) {
    this.errorListeners = this.errorListeners.filter((x) => x !== l)
  }
  emitError(e: Error) {
    for (const l of [...this.errorListeners]) l(e)
  }
}

const netErr = (code: string) => Object.assign(new Error(`send ${code} 10.0.0.9:5568`), { code })
const ifaces = () =>
  ({
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    eth0: [
      { address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '192.168.1.20/24' },
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:01', internal: false, cidr: 'fe80::1/64', scopeid: 2 },
    ],
  }) as ReturnType<typeof networkInterfaces>

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r))
}

describe('UDP send errors are soft', () => {
  it('reserves capacity for a blackout when ordinary UDP sends are backlogged', async () => {
    const socket = new FakeSocket()
    const ctx = { onFault: () => undefined, onSendError: () => undefined, log: testLogger() }
    const driver = await openArtNet(
      { id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '127.0.0.1', universe: 0, interfaceAddress: null },
      ctx,
      { createSocket: () => socket, interfaces: ifaces },
    )
    drivers.push(driver)
    for (let i = 0; i <= MAX_IN_FLIGHT; i++) driver.send(new Uint8Array(512).fill(255))
    expect(socket.sent).toHaveLength(MAX_IN_FLIGHT)
    const probe = driver.probe?.(universe)
    driver.send(new Uint8Array(512), true)
    driver.send(new Uint8Array(512), true)
    await expect(probe).rejects.toThrow('The output is busy sending DMX frames.')
    expect(socket.sent).toHaveLength(MAX_IN_FLIGHT + 1)
    expect(socket.sent.at(-1)?.data.at(-1)).toBe(0)
    await settle()
    await expect(driver.probe?.(universe)).resolves.toMatchObject({ proof: 'sending' })
  })

  it('waits on sACN termination only for a matching universe on the same CID', async () => {
    const terminations = new Map<number, Promise<void>>()
    const ctx = { onFault: () => undefined, onSendError: () => undefined, log: testLogger() }
    const output = { id: 'a', name: 'a', kind: 'sacn', enabled: true, host: '127.0.0.1', universe: 1, priority: 100, interfaceAddress: null } as const
    const oldSocket = new FakeSocket()
    const opts = { cid: new Uint8Array(16), sourceName: 't', terminations, interfaces: ifaces }
    const old = await openSacn(output, ctx, { ...opts, createSocket: () => oldSocket })
    old.send(universe)
    const send = oldSocket.send.bind(oldSocket)
    let release: (() => void) | undefined
    oldSocket.send = (packet, port, address, cb) => {
      if (release) send(packet, port, address, cb)
      else release = () => send(packet, port, address, cb)
    }

    const closing = old.close()
    let opened = false
    const replacement = openSacn({ ...output, host: '127.0.0.2' }, ctx, { ...opts, createSocket: () => new FakeSocket() }).then((driver) => {
      opened = true
      drivers.push(driver)
    })
    const other = await openSacn({ ...output, universe: 2 }, ctx, { ...opts, createSocket: () => new FakeSocket() })
    drivers.push(other)
    expect(opened).toBe(false)
    expect(release).toBeTypeOf('function')
    release?.()
    await closing
    await replacement
    expect(oldSocket.sent).toHaveLength(4)
    expect(terminations.size).toBe(0)
  })

  it('closes an sACN socket without terminating a stream it never sent', async () => {
    const socket = new FakeSocket()
    const driver = await openSacn(
      { id: 'a', name: 'a', kind: 'sacn', enabled: true, host: '127.0.0.1', universe: 1, priority: 100, interfaceAddress: null },
      ctx(),
      { createSocket: () => socket, cid: new Uint8Array(16), sourceName: 't', interfaces: ifaces },
    )
    await driver.close()
    expect(socket.sent).toEqual([])
    expect(socket.calls).toContain('close')
  })

  it('ENETUNREACH keeps the socket and sends every frame, health is failing, and it recovers on the first good send', async () => {
    const { OutputManager, realTimers } = await import('../../../src/main/lighting/outputManager')
    const sockets: FakeSocket[] = []
    const createSocket = () => {
      const s = new FakeSocket()
      sockets.push(s)
      return s
    }
    const log = testLogger()
    const manager = new OutputManager({
      factory: (output, c) =>
        output.kind === 'sacn' ? openSacn(output, c, { cid: new Uint8Array(16), sourceName: 't', createSocket, interfaces: ifaces }) : Promise.reject(new Error('x')),
      timers: realTimers(() => performance.now()),
      log,
    })
    manager.reconcile([{ id: 's', name: 's', kind: 'sacn', enabled: true, host: '10.0.0.9', universe: 1, priority: 100, interfaceAddress: null }])
    await settle()
    expect(manager.health()['s']?.state).toBe('ok')
    const socket = sockets[0] as FakeSocket

    socket.failWith = netErr('ENETUNREACH')
    for (let i = 0; i < 40; i++) {
      manager.send('s', new Uint8Array(512).fill(i))
      await settle()
    }
    expect(sockets).toHaveLength(1) // never reopened
    expect(socket.calls).not.toContain('close')
    expect(socket.sent).toHaveLength(40) // every frame still went to the socket
    expect(socket.sent.every((p) => p.data[112] === 0)).toBe(true) // no stream-terminated packets
    expect(manager.health()['s']).toEqual({ ok: false, error: 'send ENETUNREACH 10.0.0.9:5568', state: 'failing', retryInMs: null })
    expect(log.lines.filter((l) => l.message.includes('ENETUNREACH'))).toHaveLength(1) // rate-limited

    socket.failWith = null
    manager.send('s', new Uint8Array(512))
    await settle()
    expect(manager.health()['s']).toEqual({ ok: true, error: null, state: 'ok', retryInMs: null })
    await manager.dispose()
  })

  it('a socket-level error still reopens the driver', async () => {
    const { OutputManager, realTimers } = await import('../../../src/main/lighting/outputManager')
    const sockets: FakeSocket[] = []
    const manager = new OutputManager({
      factory: (output, c) =>
        output.kind === 'artnet'
          ? openArtNet(output, c, { interfaces: ifaces, createSocket: () => (sockets.push(new FakeSocket()), sockets.at(-1) as FakeSocket) })
          : Promise.reject(new Error('x')),
      timers: realTimers(() => performance.now()),
      log: testLogger(),
      initialBackoffMs: 10,
    })
    manager.reconcile([{ id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '10.0.0.9', universe: 0, interfaceAddress: null }])
    await settle()
    sockets[0]?.emitError(new Error('socket exploded'))
    expect(manager.health()['a']).toMatchObject({ state: 'retrying', error: 'socket exploded' })
    await new Promise((r) => setTimeout(r, 30))
    await settle()
    expect(sockets).toHaveLength(2)
    expect(sockets[0]?.calls).toContain('close')
    expect(manager.health()['a']?.state).toBe('ok')
    await manager.dispose()
  })
})

describe('network interface choice', () => {
  it('lists IPv4 interfaces with their broadcast address, external first', () => {
    expect(listIpv4Interfaces(ifaces())).toEqual([
      { name: 'eth0', address: '192.168.1.20', netmask: '255.255.255.0', broadcast: '192.168.1.255', internal: false },
      { name: 'lo', address: '127.0.0.1', netmask: '255.0.0.0', broadcast: '127.255.255.255', internal: true },
    ])
  })

  it('Art-Net binds to the chosen interface address and enables broadcast for its broadcast address', async () => {
    const s = new FakeSocket()
    const d = await openArtNet({ id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '192.168.1.255', universe: 0, interfaceAddress: '192.168.1.20' }, ctx(), {
      interfaces: ifaces,
      broadcasts: new Set(),
      createSocket: () => s,
    })
    d.send(new Uint8Array(512))
    expect(s.calls.slice(0, 2)).toEqual(['bind 0 192.168.1.20', 'broadcast true'])
    expect(s.sent[0]).toMatchObject({ address: '192.168.1.255', port: 6454 })
    await d.close()
  })

  it('an interface address that is not on this machine fails to open with a clear error (so health says why)', async () => {
    const { OutputManager, realTimers } = await import('../../../src/main/lighting/outputManager')
    const manager = new OutputManager({
      factory: (output, c) => (output.kind === 'artnet' ? openArtNet(output, c, { interfaces: ifaces, createSocket: () => new FakeSocket() }) : Promise.reject(new Error('x'))),
      timers: realTimers(() => performance.now()),
      log: testLogger(),
    })
    manager.reconcile([{ id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '10.0.0.9', universe: 0, interfaceAddress: '10.9.9.9' }])
    await settle()
    expect(manager.health()['a']).toMatchObject({ ok: false, state: 'retrying', error: expect.stringMatching(/10\.9\.9\.9 is not present on this machine/) as string })
    await manager.dispose()
  })

  it('show files without interfaceAddress still load (defaulted to null) and a chosen one is kept', async () => {
    const { DmxOutputSchema } = await import('../../../src/shared/schema')
    expect(DmxOutputSchema.parse({ id: 'a', kind: 'artnet', enabled: true, host: '2.255.255.255', universe: 1 })).toMatchObject({ interfaceAddress: null })
    expect(DmxOutputSchema.parse({ id: 's', kind: 'sacn', enabled: true, universe: 1 })).toMatchObject({ interfaceAddress: null, host: null })
    expect(DmxOutputSchema.parse({ id: 's', kind: 'sacn', enabled: true, universe: 1, interfaceAddress: '192.168.1.20' })).toMatchObject({ interfaceAddress: '192.168.1.20' })
  })
})

describe('sACN multicast', () => {
  it('sends to 239.255.hi.lo:5568 from the chosen interface, without SO_BROADCAST', async () => {
    const s = new FakeSocket()
    const d = await openSacn({ id: 's', name: 's', kind: 'sacn', enabled: true, host: null, universe: 0x0102, priority: 100, interfaceAddress: '192.168.1.20' }, ctx(), {
      cid: new Uint8Array(16),
      sourceName: 't',
      interfaces: ifaces,
      createSocket: () => s,
    })
    d.send(new Uint8Array(512))
    expect(s.calls).toEqual(['bind 0 192.168.1.20', 'multicastInterface 192.168.1.20'])
    expect(s.sent[0]).toMatchObject({ address: '239.255.1.2', port: 5568 })
    await d.close()
  })

  it('a real multicast packet arrives over loopback', async (t) => {
    const rx = createSocket({ type: 'udp4', reuseAddr: true })
    sockets.push(rx)
    const got: Buffer[] = []
    rx.on('message', (m) => got.push(m))
    await new Promise<void>((resolve) => rx.bind(0, () => resolve()))
    // A random universe (so group) and an ephemeral port: concurrent runs never see each other's packets.
    const u = 1 + Math.floor(Math.random() * 63_999)
    try {
      rx.addMembership(sacnMulticastAddress(u), '127.0.0.1')
    } catch (err) {
      t.skip(`this host cannot join a multicast group on loopback: ${(err as Error).message}`)
      return
    }
    const d = await openSacn({ id: 's', name: 's', kind: 'sacn', enabled: true, host: null, universe: u, priority: 100, interfaceAddress: '127.0.0.1' }, ctx(), {
      cid: new Uint8Array(16),
      sourceName: 'multicast test',
      port: rx.address().port,
    })
    drivers.push(d)
    d.send(universe)
    const deadline = Date.now() + 2_000
    while (got.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
    expect(got).toHaveLength(1)
    expect([got[0]?.[113], got[0]?.[114]]).toEqual([u >> 8, u & 0xff])
    expect([...(got[0] as Buffer).subarray(126)]).toEqual([...universe])
  })
})

describe('lighting.testOutput proof (UDP)', () => {
  it('Art-Net and sACN outputs prove only "sending": nothing confirms a receiver', async () => {
    const { OutputManager, realTimers } = await import('../../../src/main/lighting/outputManager')
    const rx = await receiver()
    const manager = new OutputManager({
      factory: (o, c) =>
        o.kind === 'artnet'
          ? openArtNet(o, c, { port: rx.port })
          : o.kind === 'sacn'
            ? openSacn(o, c, { port: rx.port, cid: new Uint8Array(16), sourceName: 't' })
            : Promise.reject(new Error('x')),
      timers: realTimers(() => performance.now()),
      log: testLogger(),
    })
    manager.reconcile([
      { id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '127.0.0.1', universe: 0, interfaceAddress: null },
      { id: 's', name: 's', kind: 'sacn', enabled: true, host: '127.0.0.1', universe: 1, priority: 100, interfaceAddress: null },
    ])
    await settle()
    expect(await manager.test('a', universe)).toEqual({
      ok: true,
      proof: 'sending',
      message: `Sending Art-Net to 127.0.0.1:${rx.port}. Nothing confirms that a receiver got it.`,
    })
    expect(await manager.test('s', universe)).toEqual({
      ok: true,
      proof: 'sending',
      message: `Sending sACN to 127.0.0.1:${rx.port}. Nothing confirms that a receiver got it.`,
    })
    await rx.next(2)
    await manager.dispose()
  })

  it('a test whose send fails reports the error, not success', async () => {
    const { OutputManager, realTimers } = await import('../../../src/main/lighting/outputManager')
    const s = new FakeSocket()
    s.failWith = netErr('EHOSTUNREACH')
    const manager = new OutputManager({
      factory: (o, c) => (o.kind === 'artnet' ? openArtNet(o, c, { interfaces: ifaces, createSocket: () => s }) : Promise.reject(new Error('x'))),
      timers: realTimers(() => performance.now()),
      log: testLogger(),
    })
    manager.reconcile([{ id: 'a', name: 'a', kind: 'artnet', enabled: true, host: '10.0.0.9', universe: 0, interfaceAddress: null }])
    await settle()
    expect(await manager.test('a', universe)).toEqual({ ok: false, error: 'send EHOSTUNREACH 10.0.0.9:5568' })
    await manager.dispose()
  })
})
