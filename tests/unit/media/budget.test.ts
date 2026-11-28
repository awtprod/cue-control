// Item 6: decoded audio is bounded by bytes.

import { describe, expect, it } from 'vitest'
import { BUFFER_FILE_MAX_BYTES, BUFFER_TOTAL_MAX_BYTES, BufferBudget, decodedBytes, fitsPerFile } from '../../../src/renderer/audio/bufferBudget'

const MiB = 1_048_576

describe('decoded-audio budget', () => {
  it('documents its numbers: 32 MiB per file (~87 s of 48 kHz stereo), 256 MiB in total', () => {
    expect(BUFFER_FILE_MAX_BYTES).toBe(32 * MiB)
    expect(BUFFER_TOTAL_MAX_BYTES).toBe(256 * MiB)
    expect(decodedBytes(60_000, 48_000)).toBe(60 * 48_000 * 2 * 4)
    expect(fitsPerFile(87_000, 48_000)).toBe(true)
    expect(fitsPerFile(88_000, 48_000)).toBe(false)
    expect(fitsPerFile(null, 48_000)).toBe(false) // unknown length: stream
  })

  it('refuses a file over the per-file budget', () => {
    const b = new BufferBudget()
    expect(b.admit('big', BUFFER_FILE_MAX_BYTES + 1, () => true, () => undefined)).toBe(false)
    expect(b.usedBytes).toBe(0)
  })

  it('evicts preload-only entries, least recently used first, never playing ones', () => {
    const b = new BufferBudget(40, 100)
    const evicted: string[] = []
    const playing = new Set(['a'])
    const canEvict = (k: string) => !playing.has(k)
    const evict = (k: string) => evicted.push(k)
    expect(b.admit('a', 40, canEvict, evict)).toBe(true)
    expect(b.admit('b', 30, canEvict, evict)).toBe(true)
    expect(b.admit('c', 30, canEvict, evict)).toBe(true)
    b.touch('b') // c is now the least recently used evictable
    expect(b.admit('d', 30, canEvict, evict)).toBe(true)
    expect(evicted).toEqual(['c'])
    expect(b.usedBytes).toBe(100)
    // Nothing evictable is left that would make room: refused, nothing changed.
    playing.add('b').add('d')
    expect(b.admit('e', 20, canEvict, evict)).toBe(false)
    expect(b.usedBytes).toBe(100)
    b.release('d')
    expect(b.admit('e', 20, canEvict, evict)).toBe(true)
  })
})
