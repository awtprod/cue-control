import { describe, expect, it, vi } from 'vitest'
import { CLOSE_FLUSH_TIMEOUT_MS, createFlushRequester, editsAfterFlush, settleEdits, type RendererEdits } from '../../../src/main/closeFlush'

describe('close: ask the control window to flush first (bounded)', () => {
  it('resolves with the window’s answer', async () => {
    const sent: number[] = []
    const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
    const p = r.request()
    r.answer(sent[0] as number, true)
    await expect(p).resolves.toEqual({ unapplied: true, timedOut: false, sent: true })
  })

  it('gives up after about a second when the window does not answer, and ignores late answers', async () => {
    vi.useFakeTimers()
    try {
      const sent: number[] = []
      const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
      const p = r.request()
      expect(CLOSE_FLUSH_TIMEOUT_MS).toBeLessThanOrEqual(1_000)
      vi.advanceTimersByTime(CLOSE_FLUSH_TIMEOUT_MS)
      await expect(p).resolves.toEqual({ unapplied: false, timedOut: true, sent: true })
      r.answer(sent[0] as number, true) // late: no effect, no throw
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait for a window that is gone', async () => {
    const r = createFlushRequester({ send: () => false })
    await expect(r.request()).resolves.toEqual({ unapplied: false, timedOut: true, sent: false })
  })

  it('matches answers to requests', async () => {
    const sent: number[] = []
    const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
    const a = r.request()
    const b = r.request()
    r.answer(sent[1] as number, false)
    r.answer(sent[0] as number, true)
    await expect(a).resolves.toEqual({ unapplied: true, timedOut: false, sent: true })
    await expect(b).resolves.toEqual({ unapplied: false, timedOut: false, sent: true })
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

describe('edits the window reported but did not confirm in time are not treated as gone', () => {
  const timedOut = { unapplied: false, timedOut: true, sent: true }

  it('an answer in time is taken at its word', () => {
    expect(editsAfterFlush({ unapplied: false, timedOut: false, sent: true }, { pending: true, unapplied: false })).toBe('in-sync')
    expect(editsAfterFlush({ unapplied: true, timedOut: false, sent: true }, { pending: false, unapplied: true })).toBe('unapplied')
  })

  it('a timeout after the window reported pending or refused edits is "unconfirmed", never "in sync"', () => {
    expect(editsAfterFlush(timedOut, { pending: true, unapplied: false })).toBe('unconfirmed')
    expect(editsAfterFlush(timedOut, { pending: false, unapplied: true })).toBe('unconfirmed')
  })

  it('a timeout holds nothing back when the window reported nothing pending, never reported, or is gone', () => {
    expect(editsAfterFlush(timedOut, { pending: false, unapplied: false })).toBe('in-sync')
    expect(editsAfterFlush(timedOut, null)).toBe('in-sync')
    expect(editsAfterFlush({ unapplied: false, timedOut: true, sent: false }, { pending: true, unapplied: false })).toBe('in-sync')
  })

  it('settleEdits: no round trip when clean; otherwise judged on the window’s report when the wait ended', async () => {
    let requests = 0
    let renderer: RendererEdits = { pending: false, unapplied: false }
    const request = () => {
      requests++
      return Promise.resolve(timedOut)
    }
    expect(await settleEdits({ dirty: () => false, renderer: () => renderer, request })).toBe('in-sync')
    expect(requests).toBe(0)

    renderer = { pending: true, unapplied: false } // typing in a field: main's show is still clean
    expect(await settleEdits({ dirty: () => false, renderer: () => renderer, request })).toBe('unconfirmed')
    expect(requests).toBe(1)

    // The edit arrived and the window reported so while main waited; only the answer was late.
    const lateReport = () => {
      renderer = { pending: false, unapplied: false }
      return Promise.resolve(timedOut)
    }
    renderer = { pending: true, unapplied: false }
    expect(await settleEdits({ dirty: () => false, renderer: () => renderer, request: lateReport })).toBe('in-sync')
  })

  it('with the real requester: a window that answers after the deadline leaves the verdict "unconfirmed"', async () => {
    vi.useFakeTimers()
    try {
      const sent: number[] = []
      const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
      const verdict = settleEdits({ dirty: () => false, renderer: () => ({ pending: true, unapplied: false }), request: () => r.request() })
      await vi.advanceTimersByTimeAsync(CLOSE_FLUSH_TIMEOUT_MS)
      r.answer(sent[0] as number, false) // too late to count
      await expect(verdict).resolves.toBe('unconfirmed')
    } finally {
      vi.useRealTimers()
    }
  })
})
