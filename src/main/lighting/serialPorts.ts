// system.serialPorts: every serial port the OS reports. Not filtered by vendor: Enttec-protocol
// dongles come with FTDI, Espressif, WCH, Silicon Labs and other USB chips.

import { basename } from 'node:path'
import type { SerialPortInfo } from '../../shared/ipc'

export interface RawPortInfo {
  path: string
  manufacturer?: string | undefined
  serialNumber?: string | undefined
  vendorId?: string | undefined
  productId?: string | undefined
}

const KNOWN_DEVICES: Record<string, string> = {
  '0403:6001': 'FTDI FT232R (Enttec DMX USB Pro and clones)',
  '303a:1001': 'Espressif USB JTAG/serial (ESP32-S3/C3)',
}

const KNOWN_VENDORS: Record<string, string> = {
  '0403': 'FTDI',
  '303a': 'Espressif',
  '10c4': 'Silicon Labs',
  '1a86': 'WCH',
  '067b': 'Prolific',
  '2341': 'Arduino',
  '239a': 'Adafruit',
  '2e8a': 'Raspberry Pi',
}

function hexId(id: string | undefined): string | null {
  if (id === undefined) return null
  const clean = id.trim().toLowerCase().replace(/^0x/, '')
  if (!/^[0-9a-f]{1,4}$/.test(clean)) return null
  return clean.padStart(4, '0')
}

function text(v: string | undefined): string | null {
  const t = v?.trim()
  return t ? t : null
}

export function describePort(raw: RawPortInfo): SerialPortInfo {
  const vendorId = hexId(raw.vendorId)
  const productId = hexId(raw.productId)
  const manufacturer = text(raw.manufacturer)
  const ids = vendorId !== null && productId !== null ? `${vendorId}:${productId}` : null
  const name = (ids !== null ? KNOWN_DEVICES[ids] : undefined) ?? manufacturer ?? (vendorId !== null ? KNOWN_VENDORS[vendorId] : undefined) ?? 'Serial port'
  const label = `${name}${ids !== null ? ` (${ids.toUpperCase()})` : ''} - ${basename(raw.path) || raw.path}`
  return { path: raw.path, manufacturer, serialNumber: text(raw.serialNumber), vendorId, productId, label }
}

export const SERIAL_LIST_TIMEOUT_MS = 5_000

/** USB devices first, then the rest, each sorted by path. Bounded: rejects after the timeout. */
export async function listSerialPorts(list: () => Promise<RawPortInfo[]>, timeoutMs = SERIAL_LIST_TIMEOUT_MS): Promise<SerialPortInfo[]> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Listing serial ports took longer than ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    const raw = await Promise.race([list(), timeout])
    return raw
      .map(describePort)
      .sort((a, b) => Number(b.vendorId !== null) - Number(a.vendorId !== null) || a.path.localeCompare(b.path))
  } finally {
    clearTimeout(timer)
  }
}
