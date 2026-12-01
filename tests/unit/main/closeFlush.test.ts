import { describe, expect, it, vi } from 'vitest'
import { CLOSE_FLUSH_TIMEOUT_MS, createFlushRequester } from '../../../src/main/closeFlush'

describe('close: ask the control window to flush first (bounded)', () => {
  it('resolves with the window’s answer', async () => {
    const sent: number[] = []
    const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
    const p = r.request()
    r.answer(sent[0] as number, true)
    await expect(p).resolves.toEqual({ unapplied: true, timedOut: false })
  })

  it('gives up after about a second when the window does not answer, and ignores late answers', async () => {
    vi.useFakeTimers()
    try {
      const sent: number[] = []
      const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
      const p = r.request()
      expect(CLOSE_FLUSH_TIMEOUT_MS).toBeLessThanOrEqual(1_000)
      vi.advanceTimersByTime(CLOSE_FLUSH_TIMEOUT_MS)
      await expect(p).resolves.toEqual({ unapplied: false, timedOut: true })
      r.answer(sent[0] as number, true) // late: no effect, no throw
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait for a window that is gone', async () => {
    const r = createFlushRequester({ send: () => false })
    await expect(r.request()).resolves.toEqual({ unapplied: false, timedOut: true })
  })

  it('matches answers to requests', async () => {
    const sent: number[] = []
    const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
    const a = r.request()
    const b = r.request()
    r.answer(sent[1] as number, false)
    r.answer(sent[0] as number, true)
    await expect(a).resolves.toEqual({ unapplied: true, timedOut: false })
    await expect(b).resolves.toEqual({ unapplied: false, timedOut: false })
  })
})

describe('a clean close skips the round trip (item 9)', () => {
  it('flushes only when main is dirty or the window reported pending or rejected edits (or nothing yet)', async () => {
    const { needsFlushBeforeClose } = await import('../../../src/main/closeFlush')
    expect(needsFlushBeforeClose({ dirty: false, renderer: { pending: false, unapplied: false } })).toBe(false)
    expect(needsFlushBeforeClose({ dirty: true, renderer: { pending: false, unapplied: false } })).toBe(true)
    expect(needsFlushBeforeClose({ dirty: false, renderer: { pending: true, unapplied: false } })).toBe(true)
    expect(needsFlushBeforeClose({ dirty: false, renderer: { pending: true, unapplied: true } })).toBe(true)
    expect(needsFlushBeforeClose({ dirty: false, renderer: null })).toBe(true)
  })
})
