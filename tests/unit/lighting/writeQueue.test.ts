import { describe, expect, it } from 'vitest'
import type { CommandKind, NeewerCommand } from '../../../src/renderer/control/ble/neewer'
import { LightWriteQueue, WriteTimeoutError, type WriteResult } from '../../../src/renderer/control/ble/writeQueue'
import { FakeTimers, flush } from './helpers'

const cmd = (kind: CommandKind, b: number): NeewerCommand => ({ kind, bytes: Uint8Array.from([0x78, b]) })

/** A transport whose writes complete at once unless told to hang or fail. */
function transport(clock: FakeTimers) {
  const writes: Array<{ at: number; b: number }> = []
  let mode: 'ok' | 'hang' | 'fail' | 'defer' = 'ok'
  const deferred: Array<() => void> = []
  return {
    writes,
    set: (m: typeof mode) => (mode = m),
    /** Complete the oldest 'defer' write. */
    release: () => deferred.shift()?.(),
    write: (bytes: Uint8Array): Promise<void> => {
      writes.push({ at: clock.now(), b: bytes[1] as number })
      if (mode === 'fail') return Promise.reject(new Error('GATT write failed'))
      if (mode === 'hang') return new Promise(() => undefined)
      if (mode === 'defer') return new Promise<void>((resolve) => deferred.push(resolve))
      return Promise.resolve()
    },
  }
}

describe('LightWriteQueue', () => {
  it('writes the first frame at once, spaces writes 50 ms apart and coalesces a drag to the newest value', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const q = new LightWriteQueue(t.write, { clock })
    q.submit([cmd('cct', 1)])
    await flush()
    expect(t.writes).toEqual([{ at: 0, b: 1 }])
    for (let v = 2; v <= 21; v++) q.submit([cmd('cct', v)])
    expect(q.pendingCount).toBe(1)
    await clock.advance(49)
    expect(t.writes).toHaveLength(1)
    await clock.advance(1)
    expect(t.writes).toEqual([
      { at: 0, b: 1 },
      { at: 50, b: 21 },
    ])
    await clock.advance(500)
    expect(t.writes).toHaveLength(2) // intermediate values never sent
  })

  it('independent frames keep their order and spacing', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const q = new LightWriteQueue(t.write, { clock })
    q.submit([cmd('power', 1), cmd('brightness', 2), cmd('cctOnlyTemperature', 3)])
    await clock.advance(200)
    expect(t.writes).toEqual([
      { at: 0, b: 1 },
      { at: 50, b: 2 },
      { at: 100, b: 3 },
    ])
  })

  it.each([['cct', 'hsi'], ['hsi', 'cct']] as const)('the newest %s look replaces a waiting %s look', async (latest, other) => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const q = new LightWriteQueue(t.write, { clock })
    q.submit([cmd('status', 0)]) // occupy the link
    q.submit([cmd('power', 1), cmd(latest, 2)])
    q.submit([cmd(other, 3)])
    q.submit([cmd(latest, 4)])
    await clock.advance(200)
    expect(t.writes.map((w) => w.b)).toEqual([0, 1, 4])
  })

  it('a replaced frame keeps its place in line', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const q = new LightWriteQueue(t.write, { clock })
    q.submit([cmd('status', 0)])
    q.submit([cmd('power', 1), cmd('cct', 2)])
    q.submit([cmd('power', 9)])
    await clock.advance(200)
    expect(t.writes.map((w) => w.b)).toEqual([0, 9, 2])
  })

  it('dropWaiting: the frames still waiting are dropped, the one in flight finishes, and the new frames are the last written', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const q = new LightWriteQueue(t.write, { clock })
    q.submit([cmd('cct', 1)])
    await flush()
    q.submit([cmd('power', 2), cmd('cct', 3)]) // waiting behind the 50 ms spacing
    q.submit([cmd('power', 4)], true)
    expect(q.pendingCount).toBe(1)
    await clock.advance(500)
    expect(t.writes.map((w) => w.b)).toEqual([1, 4])
  })

  it('after a write times out it writes nothing more until the link is re-established (cancelAll)', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const results: WriteResult[] = []
    const q = new LightWriteQueue(t.write, { clock, writeTimeoutMs: 3_000, onResult: (r) => results.push(r) })
    t.set('hang')
    q.submit([cmd('power', 1)])
    q.submit([cmd('cct', 2)])
    await clock.advance(2_999)
    expect(results).toHaveLength(0)
    expect(t.writes).toHaveLength(1)
    t.set('ok')
    await clock.advance(1)
    expect(results[0]?.error).toBeInstanceOf(WriteTimeoutError)
    expect(q.blocked).toBe(true)
    // The timed-out write may still be pending in the GATT stack: no next write, however long we wait.
    q.submit([cmd('hsi', 3)])
    await clock.advance(60_000)
    expect(t.writes.map((w) => w.b)).toEqual([1])
    expect(clock.pending).toBe(0)
    // The bridge reconnects and starts over: the queue writes again.
    q.cancelAll()
    expect(q.blocked).toBe(false)
    q.submit([cmd('cct', 4)])
    await clock.advance(100)
    expect(t.writes.map((w) => w.b)).toEqual([1, 4])
  })

  it('a failed write is reported with its bytes', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const results: WriteResult[] = []
    const q = new LightWriteQueue(t.write, { clock, onResult: (r) => results.push(r) })
    t.set('fail')
    q.submit([cmd('power', 5)])
    await flush()
    expect(results).toHaveLength(1)
    expect(results[0]?.error?.message).toBe('GATT write failed')
    expect([...(results[0]?.bytes ?? [])]).toEqual([0x78, 5])
  })

  it('cancelAll drops pending frames and ignores the write in flight', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    const results: WriteResult[] = []
    const q = new LightWriteQueue(t.write, { clock, onResult: (r) => results.push(r) })
    q.submit([cmd('power', 0)])
    await flush()
    q.submit([cmd('cct', 1)])
    q.cancelAll()
    expect(q.pendingCount).toBe(0)
    await clock.advance(1_000)
    expect(t.writes).toHaveLength(1)
    expect(clock.pending).toBe(0)
  })

  it('is bounded: never more than maxPending frames wait', async () => {
    const clock = new FakeTimers()
    const t = transport(clock)
    t.set('defer')
    const q = new LightWriteQueue(t.write, { clock, maxPending: 2, writeTimeoutMs: 10_000 })
    q.submit([cmd('power', 1)])
    q.submit([cmd('cct', 2), cmd('hsi', 3), cmd('brightness', 4), cmd('status', 5)])
    expect(q.pendingCount).toBe(2)
    t.set('ok')
    await clock.advance(100)
    t.release()
    await clock.advance(200)
    expect(t.writes.map((w) => w.b)).toEqual([1, 4, 5])
  })
})
