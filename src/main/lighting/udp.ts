// Art-Net and sACN drivers over UDP (node:dgram). One socket per output.
//
// Send errors (ENETUNREACH, EHOSTUNREACH, EPERM, ENOBUFS: a cable pulled, a network that has not
// come up yet) are SOFT: the socket is kept and every frame is still sent, the output is reported
// 'failing', and it is healthy again on the first send that succeeds. Only a socket-level 'error'
// makes the manager close and reopen the driver.

import { errorMessage } from '../../shared/errorMessage'
import { createSocket as createDgramSocket } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { NetworkInterfaceInfo } from '../../shared/ipc'
import type { DmxOutput } from '../../shared/schema'
import type { DmxDriver, DriverContext } from './driver'
import { toError } from './driver'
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

/** The slice of a dgram socket the drivers use (a fake one in tests). */
export interface UdpSocketLike {
  bind(port: number, address: string | undefined, callback: () => void): unknown
  setBroadcast(flag: boolean): void
  setMulticastInterface(address: string): void
  send(msg: Uint8Array, port: number, address: string, callback: (err: Error | null) => void): void
  close(callback: () => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  once(event: 'error', listener: (err: Error) => void): unknown
  off(event: 'error', listener: (err: Error) => void): unknown
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0)
}

function intToIpv4(n: number): string {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.')
}

/** The machine's IPv4 interfaces with their directed-broadcast address (system.networkInterfaces). */
export function listIpv4Interfaces(ifaces: InterfaceMap = networkInterfaces()): NetworkInterfaceInfo[] {
  const out: NetworkInterfaceInfo[] = []
  for (const [name, list] of Object.entries(ifaces)) {
    for (const i of list ?? []) {
      if (i.family !== 'IPv4' || !isIPv4(i.address) || !isIPv4(i.netmask)) continue
      const broadcast = intToIpv4((ipv4ToInt(i.address) | ~ipv4ToInt(i.netmask)) >>> 0)
      out.push({ name, address: i.address, netmask: i.netmask, broadcast, internal: i.internal })
    }
  }
  return out.sort((a, b) => Number(a.internal) - Number(b.internal) || a.name.localeCompare(b.name) || a.address.localeCompare(b.address))
}

/** Directed-broadcast addresses of the local IPv4 interfaces. */
export function interfaceBroadcasts(ifaces: InterfaceMap = networkInterfaces()): Set<string> {
  return new Set(listIpv4Interfaces(ifaces).map((i) => i.broadcast))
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

/**
 * The local address to send from: null for the OS default, else it must be an IPv4 address of
 * this machine (checked at every open, so an adapter plugged in later is picked up on retry).
 */
export function checkInterfaceAddress(address: string | null, ifaces: InterfaceMap = networkInterfaces()): string | null {
  if (address === null || address.trim() === '') return null
  const a = address.trim()
  if (!isIPv4(a)) throw new Error(`Network interface "${a}" is not an IPv4 address`)
  if (!listIpv4Interfaces(ifaces).some((i) => i.address === a)) {
    throw new Error(`Network interface ${a} is not present on this machine; pick another interface for this output or connect that adapter`)
  }
  return a
}

function bindSocket(socket: UdpSocketLike, address: string | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    socket.once('error', onError)
    // Ephemeral source port: binding 6454/5568 would collide with other lighting software (or a
    // visualiser) on the same machine. Receivers do not require a fixed source port.
    socket.bind(0, address ?? undefined, () => {
      socket.off('error', onError)
      resolve()
    })
  })
}

function closeSocket(socket: UdpSocketLike): Promise<void> {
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
  socket: UdpSocketLike
  hasSentData(): boolean
  send(packet: Uint8Array, blackout?: boolean): void
  /** Send now, waiting for the OS to take it (used for the final terminate packets). */
  sendAndWait(packet: Uint8Array): Promise<void>
  /** Send now; resolve when the OS took it, reject with its error (lighting.testOutput). */
  probe(packet: Uint8Array): Promise<void>
  /** Where packets go, for people. */
  readonly target: string
}

/** Log the first failure, then at most once per this period while it persists. */
const SEND_ERROR_LOG_MS = 10_000
const FINAL_PACKET_TIMEOUT_MS = 250

async function openUdp(
  address: string,
  port: number,
  ctx: DriverContext,
  opts: { broadcast: boolean; bindAddress: string | null; multicastInterface: string | null; createSocket: () => UdpSocketLike },
): Promise<UdpSender> {
  const socket = opts.createSocket()
  try {
    await bindSocket(socket, opts.bindAddress)
    if (opts.broadcast) socket.setBroadcast(true)
    if (opts.multicastInterface !== null) socket.setMulticastInterface(opts.multicastInterface)
  } catch (err) {
    await closeSocket(socket)
    throw err
  }
  socket.on('error', (err) => ctx.onFault(err))
  let inFlight = 0
  let sentData = false
  let dropped = 0
  let failing = false
  let failedSends = 0
  let lastLog = Number.NEGATIVE_INFINITY
  const onSent = (err: Error | null) => {
    inFlight--
    if (err) {
      failedSends++
      const now = performance.now()
      if (!failing || now - lastLog >= SEND_ERROR_LOG_MS) {
        lastLog = now
        ctx.log.warn(`sending to ${address}:${port} failed (${errorMessage(err)}); ${failedSends} failed so far, still sending`)
      }
      if (!failing) {
        failing = true
        ctx.onSendError(err)
      }
      return
    }
    if (failing) {
      failing = false
      ctx.log.info(`sending to ${address}:${port} works again after ${failedSends} failed send(s)`)
      failedSends = 0
      ctx.onSendError(null)
    }
  }
  return {
    socket,
    hasSentData: () => sentData,
    send(packet, blackout = false) {
      // Reserve one slot for Panic's blackout, even while ordinary frames are backlogged.
      if (inFlight >= MAX_IN_FLIGHT + Number(blackout)) {
        dropped++
        if (dropped === 1 || dropped % 400 === 0) ctx.log.warn(`network is not keeping up; dropped ${dropped} frame(s) for ${address}`)
        return
      }
      inFlight++
      socket.send(packet, port, address, onSent)
      sentData = true
    },
    target: `${address}:${port}`,
    probe(packet) {
      if (inFlight >= MAX_IN_FLIGHT) return Promise.reject(new Error('The output is busy sending DMX frames.'))
      return new Promise((resolve, reject) => {
        inFlight++
        socket.send(packet, port, address, (err) => {
          onSent(err)
          if (err) reject(err)
          else resolve()
        })
        sentData = true
      })
    },
    sendAndWait(packet) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`final packet to ${address} timed out`)), FINAL_PACKET_TIMEOUT_MS)
        try {
          socket.send(packet, port, address, (err) => {
            clearTimeout(timer)
            if (err) ctx.log.warn(`final packet to ${address} failed: ${errorMessage(err)}`)
            resolve()
          })
        } catch (err) {
          clearTimeout(timer)
          reject(toError(err))
        }
      })
    },
  }
}

export interface UdpDriverOptions {
  /** Override the destination port (tests use an ephemeral one). */
  port?: number
  /** Override the broadcast decision (tests). */
  broadcasts?: ReadonlySet<string>
  /** The machine's interfaces (tests). */
  interfaces?: () => InterfaceMap
  /** Socket factory (tests inject a fake one to produce send errors). */
  createSocket?: () => UdpSocketLike
}

const realSocket = (): UdpSocketLike => createDgramSocket({ type: 'udp4' })

export async function openArtNet(
  output: Extract<DmxOutput, { kind: 'artnet' }>,
  ctx: DriverContext,
  options: UdpDriverOptions = {},
): Promise<DmxDriver> {
  const ifaces = (options.interfaces ?? networkInterfaces)()
  const local = checkInterfaceAddress(output.interfaceAddress, ifaces)
  const address = await resolveIpv4(output.host)
  const sender = await openUdp(address, options.port ?? ARTNET_PORT, ctx, {
    broadcast: needsBroadcast(address, options.broadcasts ?? interfaceBroadcasts(ifaces)),
    bindAddress: local,
    multicastInterface: null,
    createSocket: options.createSocket ?? realSocket,
  })
  let sequence = 0
  let closed = false
  return {
    send(universe, blackout) {
      if (closed) return
      sequence = nextArtNetSequence(sequence)
      sender.send(encodeArtDmx(sequence, output.universe, universe), blackout)
    },
    async probe(universe) {
      if (closed) throw new Error('The output is closed')
      sequence = nextArtNetSequence(sequence)
      await sender.probe(encodeArtDmx(sequence, output.universe, universe))
      return { proof: 'sending', message: `Sending Art-Net to ${sender.target}. Nothing confirms that a receiver got it.` }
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
  /** Pending terminations by universe for this factory's shared CID. */
  terminations?: Map<number, Promise<void>>
}

export async function openSacn(
  output: Extract<DmxOutput, { kind: 'sacn' }>,
  ctx: DriverContext,
  options: SacnDriverOptions,
): Promise<DmxDriver> {
  const ifaces = (options.interfaces ?? networkInterfaces)()
  const local = checkInterfaceAddress(output.interfaceAddress, ifaces)
  const multicast = output.host === null || output.host.trim() === ''
  const address = multicast ? sacnMulticastAddress(output.universe) : await resolveIpv4(output.host ?? '')
  const stream = output.universe
  const terminations = options.terminations
  const sender = await openUdp(address, options.port ?? SACN_PORT, ctx, {
    broadcast: !multicast && needsBroadcast(address, options.broadcasts ?? interfaceBroadcasts(ifaces)),
    bindAddress: local,
    multicastInterface: multicast ? local : null,
    createSocket: options.createSocket ?? realSocket,
  })
  // This factory shares a CID. A prior driver must finish terminating the same stream before
  // the replacement can send. Await after binding in case the prior driver closed meanwhile.
  let pending = terminations?.get(stream)
  while (pending) {
    await pending
    const latest = terminations?.get(stream)
    if (latest === pending) break
    pending = latest
  }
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
    send(universe, blackout) {
      if (closed) return
      last = universe
      sender.send(packet(universe, 0), blackout)
    },
    async probe(universe) {
      if (closed) throw new Error('The output is closed')
      last = universe
      await sender.probe(packet(universe, 0))
      const where = multicast ? `multicast group ${sender.target}` : sender.target
      return { proof: 'sending', message: `Sending sACN to ${where}. Nothing confirms that a receiver got it.` }
    },
    async close() {
      if (closed) return
      closed = true
      // Tell receivers this source is gone, so they stop holding our last look.
      if (!sender.hasSentData()) {
        await closeSocket(sender.socket)
        return
      }
      const finished = (terminations?.get(stream) ?? Promise.resolve()).then(async () => {
        try {
          for (let i = 0; i < SACN_TERMINATE_PACKETS; i++) await sender.sendAndWait(packet(last, SACN_OPTION_STREAM_TERMINATED))
        } catch (err) {
          ctx.log.warn(`could not send sACN stream-terminated: ${errorMessage(err)}`)
        }
      })
      terminations?.set(stream, finished)
      await finished
      if (terminations?.get(stream) === finished) terminations.delete(stream)
      await closeSocket(sender.socket)
    },
  }
}
