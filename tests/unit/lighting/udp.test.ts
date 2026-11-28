import { createSocket, type Socket } from 'node:dgram'
import { afterEach, describe, expect, it } from 'vitest'
import { interfaceBroadcasts, needsBroadcast, openArtNet, openSacn } from '../../../src/main/lighting/udp'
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
  return { onFault: (e: Error) => faults.push(e), log: testLogger() }
}

const universe = Uint8Array.from({ length: 512 }, (_, i) => (i * 7) & 0xff)

describe('UDP drivers over loopback', () => {
  it('Art-Net unicast: ArtDmx packets with increasing sequence numbers arrive byte for byte', async () => {
    const rx = await receiver()
    const faults: Error[] = []
    const driver = await openArtNet({ id: 'a', name: 'a', kind: 'artnet', host: '127.0.0.1', universe: 0x0103 }, ctx(faults), { port: rx.port })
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
      { id: 's', name: 's', kind: 'sacn', host: '127.0.0.1', universe: 7, priority: 150 },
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
    const driver = await openArtNet({ id: 'a', name: 'a', kind: 'artnet', host: '127.0.0.1', universe: 0 }, ctx(), { port: rx.port })
    await driver.close()
    expect(() => driver.send(universe)).not.toThrow()
  })

  it('an empty host fails to open (so the manager retries)', async () => {
    await expect(openArtNet({ id: 'a', name: 'a', kind: 'artnet', host: '  ', universe: 0 }, ctx())).rejects.toThrow(/No host/)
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
