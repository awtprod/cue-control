// Art-Net and sACN drivers over UDP (node:dgram). One socket per output.

import { createSocket, type Socket } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { DmxOutput } from '../../shared/schema'
import { toError, type DmxDriver, type DriverContext } from './driver'
import {
  ARTNET_PORT,
  encodeArtDmx,
  encodeSacnData,
  nextArtNetSequence,
  SACN_OPTION_STREAM_TERMINATED,
  SACN_PORT,
  sacnMulticastAddress,
} from './packets'

/** Sends in flight on one socket before new frames are dropped (newest-wins by dropping). */
export const MAX_IN_FLIGHT = 4
/** E1.31: a source that stops sends three Stream_Terminated packets. */
export const SACN_TERMINATE_PACKETS = 3

type InterfaceMap = ReturnType<typeof networkInterfaces>

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0)
}

function intToIpv4(n: number): string {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.')
}

/** Directed-broadcast addresses of the local IPv4 interfaces. */
export function interfaceBroadcasts(ifaces: InterfaceMap = networkInterfaces()): Set<string> {
  const out = new Set<string>()
  for (const list of Object.values(ifaces)) {
    for (const i of list ?? []) {
      if (i.family !== 'IPv4' || !isIPv4(i.netmask)) continue
      const addr = ipv4ToInt(i.address)
      const mask = ipv4ToInt(i.netmask)
      out.add(intToIpv4((addr | ~mask) >>> 0))
    }
  }
  return out
}

/**
 * Does sending to this IPv4 address need SO_BROADCAST? The limited broadcast address, the
 * directed broadcast of a local interface, or any x.x.x.255 (a /24-style broadcast on a network
 * whose mask we cannot see). Enabling it for a unicast address that happens to end in .255 is
 * harmless; not enabling it for a real broadcast address makes every send fail with EACCES.
 */
export function needsBroadcast(ip: string, broadcasts: ReadonlySet<string> = interfaceBroadcasts()): boolean {
  if (!isIPv4(ip)) return false
  return ip === '255.255.255.255' || ip.endsWith('.255') || broadcasts.has(ip)
}

/** Resolve a host name to an IPv4 address once, at open, so sends never wait on DNS. */
export async function resolveIpv4(host: string): Promise<string> {
  const trimmed = host.trim()
  if (trimmed === '') throw new Error('No host or IP address set')
  if (isIPv4(trimmed)) return trimmed
  const { address } = await lookup(trimmed, { family: 4 })
  return address
}

function bindSocket(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    socket.once('error', onError)
    // Ephemeral source port: binding 6454/5568 would collide with other lighting software (or a
    // visualiser) on the same machine. Receivers do not require a fixed source port.
    socket.bind(0, () => {
      socket.off('error', onError)
      resolve()
    })
  })
}

function closeSocket(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    try {
      socket.close(() => resolve())
    } catch {
      // Already closed (ERR_SOCKET_DGRAM_NOT_RUNNING): nothing left to release.
      resolve()
    }
  })
}

interface UdpSender {
  socket: Socket
  send(packet: Uint8Array): void
  /** Send now, waiting for the OS to take it (used for the final terminate packets). */
  sendAndWait(packet: Uint8Array): Promise<void>
}

async function openUdp(address: string, port: number, ctx: DriverContext, opts: { broadcast: boolean }): Promise<UdpSender> {
  const socket = createSocket({ type: 'udp4' })
  try {
    await bindSocket(socket)
    if (opts.broadcast) socket.setBroadcast(true)
  } catch (err) {
    await closeSocket(socket)
    throw err
  }
  socket.on('error', (err) => ctx.onFault(err))
  let inFlight = 0
  let dropped = 0
  return {
    socket,
    send(packet) {
      if (inFlight >= MAX_IN_FLIGHT) {
        dropped++
        if (dropped === 1 || dropped % 400 === 0) ctx.log.warn(`network is not keeping up; dropped ${dropped} frame(s) for ${address}`)
        return
      }
      inFlight++
      socket.send(packet, port, address, (err) => {
        inFlight--
        if (err) ctx.onFault(err)
      })
    },
    sendAndWait(packet) {
      return new Promise((resolve) => {
        socket.send(packet, port, address, (err) => {
          if (err) ctx.log.warn(`final packet to ${address} failed: ${err.message}`)
          resolve()
        })
      })
    },
  }
}

export interface UdpDriverOptions {
  /** Override the destination port (tests use an ephemeral one). */
  port?: number
  /** Override the broadcast decision (tests). */
  broadcasts?: ReadonlySet<string>
}

export async function openArtNet(
  output: Extract<DmxOutput, { kind: 'artnet' }>,
  ctx: DriverContext,
  options: UdpDriverOptions = {},
): Promise<DmxDriver> {
  const address = await resolveIpv4(output.host)
  const sender = await openUdp(address, options.port ?? ARTNET_PORT, ctx, { broadcast: needsBroadcast(address, options.broadcasts) })
  let sequence = 0
  let closed = false
  return {
    send(universe) {
      if (closed) return
      sequence = nextArtNetSequence(sequence)
      sender.send(encodeArtDmx(sequence, output.universe, universe))
    },
    async close() {
      if (closed) return
      closed = true
      await closeSocket(sender.socket)
    },
  }
}

export interface SacnDriverOptions extends UdpDriverOptions {
  cid: Uint8Array
  sourceName: string
}

export async function openSacn(
  output: Extract<DmxOutput, { kind: 'sacn' }>,
  ctx: DriverContext,
  options: SacnDriverOptions,
): Promise<DmxDriver> {
  const multicast = output.host === null || output.host.trim() === ''
  const address = multicast ? sacnMulticastAddress(output.universe) : await resolveIpv4(output.host ?? '')
  const sender = await openUdp(address, options.port ?? SACN_PORT, ctx, {
    broadcast: !multicast && needsBroadcast(address, options.broadcasts),
  })
  let sequence = 0
  let last: Uint8Array = new Uint8Array(512)
  let closed = false
  const packet = (data: Uint8Array, opts: number) => {
    const p = encodeSacnData({
      cid: options.cid,
      sourceName: options.sourceName,
      priority: output.priority,
      sequence,
      universe: output.universe,
      options: opts,
      data,
    })
    sequence = (sequence + 1) & 0xff
    return p
  }
  return {
    send(universe) {
      if (closed) return
      last = universe
      sender.send(packet(universe, 0))
    },
    async close() {
      if (closed) return
      closed = true
      // Tell receivers this source is gone, so they stop holding our last look.
      try {
        for (let i = 0; i < SACN_TERMINATE_PACKETS; i++) await sender.sendAndWait(packet(last, SACN_OPTION_STREAM_TERMINATED))
      } catch (err) {
        ctx.log.warn(`could not send sACN stream-terminated: ${toError(err).message}`)
      }
      await closeSocket(sender.socket)
    },
  }
}
