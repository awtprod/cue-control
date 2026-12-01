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

  it('after a show is replaced from outside, the window’s edits are stale until it answers the marker sent with the new show', async () => {
    vi.useFakeTimers()
    try {
      const sent: number[] = []
      const r = createFlushRequester({ send: (id) => (sent.push(id), true) })
      r.showRead() // the window's page started
      expect(r.holdsStaleEdits()).toBe(false)
      const p = r.request() // the busy window never answers in time
      vi.advanceTimersByTime(CLOSE_FLUSH_TIMEOUT_MS)
      await p
      const marker = r.showReplaced()
      expect(sent, 'the marker travels with the new show, not as a request of its own').toHaveLength(1)
      expect(r.holdsStaleEdits()).toBe(true)
      r.answer(sent[0] as number, false) // its late answer to the request from before the new show
      expect(r.holdsStaleEdits()).toBe(true)
      r.showRead() // the same page reading the show again proves nothing
      expect(r.holdsStaleEdits()).toBe(true)
      r.answer(marker, false) // it took the new show
      expect(r.holdsStaleEdits()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a second replacement waits for its own marker', () => {
    const r = createFlushRequester({ send: () => true })
    r.showRead()
    const first = r.showReplaced()
    const second = r.showReplaced()
    r.answer(first, false)
    expect(r.holdsStaleEdits()).toBe(true)
    r.answer(second, false)
    expect(r.holdsStaleEdits()).toBe(false)
  })

  it('a page that starts after the replacement reads the new show and holds nothing stale, though it never got the marker', () => {
    const r = createFlushRequester({ send: () => true })
    // Replaced before the window's first page read anything (a show opened from the OS at startup).
    r.showReplaced()
    expect(r.holdsStaleEdits()).toBe(true)
    r.showRead()
    expect(r.holdsStaleEdits()).toBe(false)

    // Replaced while the window loads again: the page before it may still send (it is stale) until
    // the new page has read the show.
    r.showReplaced()
    r.pageLoaded()
    expect(r.holdsStaleEdits()).toBe(true)
    r.showRead()
    expect(r.holdsStaleEdits()).toBe(false)

    // Read first, replaced after (the page listens late): only the marker's answer ends it.
    r.pageLoaded()
    r.showRead()
    const marker = r.showReplaced()
    r.showRead()
    expect(r.holdsStaleEdits()).toBe(true)
    r.answer(marker, false)
    expect(r.holdsStaleEdits()).toBe(false)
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
