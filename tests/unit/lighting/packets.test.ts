// Byte-exact wire formats. Expected bytes are written out from the published layouts:
// Art-Net 4 "ArtDmx packet definition", ANSI E1.31 data packet (root / framing / DMP layers),
// and the Enttec "DMX USB Pro API" application message format with label 6.

import { describe, expect, it } from 'vitest'
import {
  encodeArtDmx,
  encodeEnttecSendDmx,
  encodeSacnData,
  encodeSourceName,
  nextArtNetSequence,
  SACN_OPTION_STREAM_TERMINATED,
  sacnMulticastAddress,
  uuidToBytes,
} from '../../../src/main/lighting/packets'
import { bytes } from './helpers'

function universe(fill: (i: number) => number): Uint8Array {
  return Uint8Array.from({ length: 512 }, (_, i) => fill(i) & 0xff)
}

describe('ArtDmx', () => {
  it('has the Art-Net 4 header, little-endian OpCode, 15-bit Port-Address and big-endian length', () => {
    const data = universe((i) => i)
    const p = encodeArtDmx(1, 0x1234, data)
    expect(p.length).toBe(18 + 512)
    expect([...p.subarray(0, 18)]).toEqual(
      bytes(`
        41 72 74 2D 4E 65 74 00
        00 50
        00 0E
        01
        00
        34
        12
        02 00`),
    )
    expect([...p.subarray(18)]).toEqual([...data])
  })

  it('puts Net in the top 7 bits and Sub-Net/Universe in the low byte', () => {
    const p = encodeArtDmx(200, 32767, universe(() => 0))
    expect(p[12]).toBe(200)
    expect(p[14]).toBe(0xff) // SubUni
    expect(p[15]).toBe(0x7f) // Net
    const zero = encodeArtDmx(5, 0, universe(() => 0))
    expect([zero[14], zero[15]]).toEqual([0, 0])
  })

  it('rejects out-of-range Port-Addresses and odd lengths', () => {
    expect(() => encodeArtDmx(1, 32768, universe(() => 0))).toThrow(RangeError)
    expect(() => encodeArtDmx(1, 0, new Uint8Array(511))).toThrow(RangeError)
  })

  it('sequence runs 1..255 and skips 0 when it wraps', () => {
    expect(nextArtNetSequence(0)).toBe(1)
    expect(nextArtNetSequence(254)).toBe(255)
    expect(nextArtNetSequence(255)).toBe(1)
  })
})

describe('E1.31 data packet', () => {
  const cid = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i)

  it('encodes root, framing and DMP layers at their octet offsets', () => {
    const data = universe((i) => 255 - i)
    const p = encodeSacnData({ cid, sourceName: 'Cue Control', priority: 100, sequence: 7, universe: 1, data })
    expect(p.length).toBe(638)
    // Root layer
    expect([...p.subarray(0, 16)]).toEqual(bytes('00 10 00 00 41 53 43 2D 45 31 2E 31 37 00 00 00'))
    expect([...p.subarray(16, 22)]).toEqual(bytes('72 6E 00 00 00 04')) // flags+length 622, VECTOR_ROOT_E131_DATA
    expect([...p.subarray(22, 38)]).toEqual([...cid])
    // Framing layer
    expect([...p.subarray(38, 44)]).toEqual(bytes('72 58 00 00 00 02')) // flags+length 600, VECTOR_E131_DATA_PACKET
    const name = [...new TextEncoder().encode('Cue Control')]
    expect([...p.subarray(44, 108)]).toEqual([...name, ...new Array<number>(64 - name.length).fill(0)])
    expect([...p.subarray(108, 115)]).toEqual(bytes('64 00 00 07 00 00 01')) // priority, sync addr, seq, options, universe
    // DMP layer
    expect([...p.subarray(115, 126)]).toEqual(bytes('72 0B 02 A1 00 00 00 01 02 01 00'))
    expect([...p.subarray(126)]).toEqual([...data])
  })

  it('carries the stream-terminated option, universe and priority', () => {
    const p = encodeSacnData({ cid, sourceName: '', priority: 200, sequence: 255, universe: 63999, options: SACN_OPTION_STREAM_TERMINATED, data: universe(() => 0) })
    expect(p[108]).toBe(200)
    expect(p[111]).toBe(255)
    expect(p[112]).toBe(0x40)
    expect([p[113], p[114]]).toEqual([0xf9, 0xff])
  })

  it('source name is UTF-8, null-terminated within 64 bytes and never splits a character', () => {
    const long = encodeSourceName('é'.repeat(40)) // 2 bytes each
    expect(long.length).toBe(64)
    expect(long[62]).toBe(0)
    expect(long[63]).toBe(0)
    expect(new TextDecoder().decode(long.subarray(0, 62))).toBe('é'.repeat(31))
  })

  it('multicast group is 239.255.hi.lo', () => {
    expect(sacnMulticastAddress(1)).toBe('239.255.0.1')
    expect(sacnMulticastAddress(256)).toBe('239.255.1.0')
    expect(sacnMulticastAddress(63999)).toBe('239.255.249.255')
  })

  it('rejects universes outside 1..63999', () => {
    expect(() => encodeSacnData({ cid, sourceName: '', priority: 100, sequence: 0, universe: 0, data: universe(() => 0) })).toThrow(RangeError)
    expect(() => encodeSacnData({ cid, sourceName: '', priority: 100, sequence: 0, universe: 64000, data: universe(() => 0) })).toThrow(RangeError)
  })

  it('parses a UUID into a 16-byte CID', () => {
    expect([...(uuidToBytes('00112233-4455-6677-8899-AABBCCDDEEFF\n') ?? [])]).toEqual(bytes('00 11 22 33 44 55 66 77 88 99 AA BB CC DD EE FF'))
    expect(uuidToBytes('not-a-uuid')).toBeNull()
  })
})

describe('Enttec DMX USB Pro label 6', () => {
  it('is 7E, label, LSB/MSB length of start code + 512 slots, start code 0, data, E7', () => {
    const data = universe((i) => i * 3)
    const p = encodeEnttecSendDmx(data)
    expect(p.length).toBe(518)
    expect([...p.subarray(0, 5)]).toEqual(bytes('7E 06 01 02 00'))
    expect([...p.subarray(5, 517)]).toEqual([...data])
    expect(p[517]).toBe(0xe7)
  })

  it('accepts the documented 24..512 slot range only', () => {
    expect(encodeEnttecSendDmx(new Uint8Array(24)).subarray(0, 4)).toEqual(Uint8Array.from(bytes('7E 06 19 00')))
    expect(() => encodeEnttecSendDmx(new Uint8Array(23))).toThrow(RangeError)
    expect(() => encodeEnttecSendDmx(new Uint8Array(513))).toThrow(RangeError)
  })
})
