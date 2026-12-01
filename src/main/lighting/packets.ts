// Wire formats. Pure functions; byte-exact tests in tests/unit/lighting/packets.test.ts.
//
// Art-Net: "Art-Net 4" protocol specification (Artistic Licence), ArtDmx packet definition.
// sACN: ANSI E1.31 (Streaming ACN), E1.31 Data Packet: ACN root layer, framing layer, DMP layer.
// Enttec: "DMX USB Pro API" (ENTTEC), Application Message Format and "Output Only Send DMX Packet
// Request (Label=6)".

import { UNIVERSE_SIZE } from './patch'

// ---------- Art-Net ----------

export const ARTNET_PORT = 0x1936 // 6454
const ARTNET_ID = [0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00] // "Art-Net\0"
const OP_DMX = 0x5000
const ARTNET_PROTOCOL_VERSION = 14
export const ARTDMX_HEADER_SIZE = 18

/**
 * ArtDmx. `sequence` 1..255 (0 disables re-sequencing at the receiver), `portAddress` the 15-bit
 * Port-Address (Net in bits 14-8, Sub-Net 7-4, Universe 3-0). `data` must have an even length
 * 2..512; we always send 512.
 */
export function encodeArtDmx(sequence: number, portAddress: number, data: Uint8Array, physical = 0): Uint8Array {
  if (!Number.isInteger(portAddress) || portAddress < 0 || portAddress > 0x7fff) {
    throw new RangeError(`Art-Net Port-Address must be 0..32767, got ${portAddress}`)
  }
  if (data.length < 2 || data.length > UNIVERSE_SIZE || data.length % 2 !== 0) {
    throw new RangeError(`ArtDmx data length must be even and 2..512, got ${data.length}`)
  }
  const out = new Uint8Array(ARTDMX_HEADER_SIZE + data.length)
  out.set(ARTNET_ID, 0)
  out[8] = OP_DMX & 0xff // OpCode, low byte first
  out[9] = OP_DMX >> 8
  out[10] = 0 // ProtVerHi
  out[11] = ARTNET_PROTOCOL_VERSION // ProtVerLo
  out[12] = sequence & 0xff
  out[13] = physical & 0xff
  out[14] = portAddress & 0xff // SubUni
  out[15] = (portAddress >> 8) & 0x7f // Net
  out[16] = data.length >> 8 // LengthHi
  out[17] = data.length & 0xff // Length (low)
  out.set(data, ARTDMX_HEADER_SIZE)
  return out
}

/** Art-Net sequence numbers run 1..255 and wrap back to 1 (0 means "sequencing off"). */
export function nextArtNetSequence(seq: number): number {
  return seq >= 255 ? 1 : seq + 1
}

// ---------- sACN / E1.31 ----------

export const SACN_PORT = 5568
export const SACN_HEADER_SIZE = 126
export const SACN_SOURCE_NAME_SIZE = 64
const ACN_PACKET_IDENTIFIER = [0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00] // "ASC-E1.17\0\0\0"
const VECTOR_ROOT_E131_DATA = 0x00000004
const VECTOR_E131_DATA_PACKET = 0x00000002
const VECTOR_DMP_SET_PROPERTY = 0x02
const DMP_ADDRESS_AND_DATA_TYPE = 0xa1
export const SACN_OPTION_PREVIEW = 0x80
export const SACN_OPTION_STREAM_TERMINATED = 0x40
const FRAMING_OFFSET = 38
const DMP_OFFSET = 115

export interface SacnDataPacket {
  /** 16-byte CID (component identifier, a UUID). */
  cid: Uint8Array
  sourceName: string
  /** 0..200. */
  priority: number
  /** 0..255, wraps. */
  sequence: number
  /** 1..63999. */
  universe: number
  /** Options bit field (SACN_OPTION_*). */
  options?: number
  /** DMX slots after the start code, 1..512 of them. */
  data: Uint8Array
}

function flagsAndLength(buf: Uint8Array, offset: number, length: number): void {
  // Flags 0x7 (vector, header and data present) in the top nibble, 12-bit PDU length below.
  buf[offset] = 0x70 | ((length >> 8) & 0x0f)
  buf[offset + 1] = length & 0xff
}

function u16(buf: Uint8Array, offset: number, v: number): void {
  buf[offset] = (v >> 8) & 0xff
  buf[offset + 1] = v & 0xff
}

function u32(buf: Uint8Array, offset: number, v: number): void {
  buf[offset] = (v >>> 24) & 0xff
  buf[offset + 1] = (v >>> 16) & 0xff
  buf[offset + 2] = (v >>> 8) & 0xff
  buf[offset + 3] = v & 0xff
}

/** UTF-8 into a fixed 64-byte field, always null-terminated, never splitting a character. */
export function encodeSourceName(name: string): Uint8Array {
  const out = new Uint8Array(SACN_SOURCE_NAME_SIZE)
  const encoder = new TextEncoder()
  let used = 0
  for (const ch of name) {
    const bytes = encoder.encode(ch)
    if (used + bytes.length > SACN_SOURCE_NAME_SIZE - 1) break
    out.set(bytes, used)
    used += bytes.length
  }
  return out
}

export function encodeSacnData(p: SacnDataPacket): Uint8Array {
  if (p.cid.length !== 16) throw new RangeError('sACN CID must be 16 bytes')
  if (!Number.isInteger(p.universe) || p.universe < 1 || p.universe > 63999) {
    throw new RangeError(`sACN universe must be 1..63999, got ${p.universe}`)
  }
  if (p.data.length < 1 || p.data.length > UNIVERSE_SIZE) throw new RangeError(`sACN slot count must be 1..512, got ${p.data.length}`)
  const slots = p.data.length
  const total = SACN_HEADER_SIZE + slots
  const out = new Uint8Array(total)
  // Root layer
  u16(out, 0, 0x0010) // preamble size
  u16(out, 2, 0x0000) // postamble size
  out.set(ACN_PACKET_IDENTIFIER, 4)
  flagsAndLength(out, 16, total - 16)
  u32(out, 18, VECTOR_ROOT_E131_DATA)
  out.set(p.cid, 22)
  // Framing layer
  flagsAndLength(out, FRAMING_OFFSET, total - FRAMING_OFFSET)
  u32(out, 40, VECTOR_E131_DATA_PACKET)
  out.set(encodeSourceName(p.sourceName), 44)
  out[108] = Math.max(0, Math.min(200, Math.round(p.priority)))
  u16(out, 109, 0) // synchronization address: no sync
  out[111] = p.sequence & 0xff
  out[112] = (p.options ?? 0) & 0xff
  u16(out, 113, p.universe)
  // DMP layer
  flagsAndLength(out, DMP_OFFSET, total - DMP_OFFSET)
  out[117] = VECTOR_DMP_SET_PROPERTY
  out[118] = DMP_ADDRESS_AND_DATA_TYPE
  u16(out, 119, 0x0000) // first property address
  u16(out, 121, 0x0001) // address increment
  u16(out, 123, slots + 1) // property value count, start code included
  out[125] = 0x00 // DMX512 null start code
  out.set(p.data, SACN_HEADER_SIZE)
  return out
}

/** IPv4 multicast group of an sACN universe: 239.255.<hi>.<lo>. */
export function sacnMulticastAddress(universe: number): string {
  return `239.255.${(universe >> 8) & 0xff}.${universe & 0xff}`
}

/** Parse a canonical UUID string into the 16 bytes of an sACN CID. null when malformed. */
export function uuidToBytes(uuid: string): Uint8Array | null {
  const hex = uuid.trim().toLowerCase()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(hex)) return null
  const flat = hex.replace(/-/g, '')
  const out = new Uint8Array(16)
  for (let i = 0; i < 16; i++) out[i] = parseInt(flat.slice(i * 2, i * 2 + 2), 16)
  return out
}

// ---------- Enttec DMX USB Pro ----------

export const ENTTEC_START = 0x7e
export const ENTTEC_END = 0xe7
export const ENTTEC_LABEL_SEND_DMX = 6

/** "Output Only Send DMX Packet Request" (label 6): start code 0 followed by 24..512 slots. */
export function encodeEnttecSendDmx(data: Uint8Array): Uint8Array {
  if (data.length < 24 || data.length > UNIVERSE_SIZE) throw new RangeError(`Enttec DMX slot count must be 24..512, got ${data.length}`)
  const length = data.length + 1 // start code + slots
  const out = new Uint8Array(length + 5)
  out[0] = ENTTEC_START
  out[1] = ENTTEC_LABEL_SEND_DMX
  out[2] = length & 0xff // data length LSB
  out[3] = length >> 8 // data length MSB
  out[4] = 0x00 // DMX start code
  out.set(data, 5)
  out[out.length - 1] = ENTTEC_END
  return out
}
