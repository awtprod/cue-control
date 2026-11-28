// Quitting reports which slices failed or overran their budget, and the exit code says so.

import { describe, expect, it } from 'vitest'
import { runDisposers, shutdownExitCode } from '../../../src/main/shutdown'

function logger() {
  const lines: string[] = []
  return { lines, log: { error: (m: string) => lines.push(`error ${m}`), warn: (m: string) => lines.push(`warn ${m}`) } }
}

describe('shutdown', () => {
  it('all disposers finish: exit 0', async () => {
    const { log, lines } = logger()
    const done: string[] = []
    const outcome = await runDisposers(
      [
        { name: 'lighting', dispose: () => void done.push('lighting') },
        { name: 'media', dispose: () => Promise.resolve().then(() => void done.push('media')) },
      ],
      1_000,
      log,
    )
    expect(outcome).toEqual({ failed: [], timedOut: [] })
    expect(shutdownExitCode(outcome)).toBe(0)
    expect(done.sort()).toEqual(['lighting', 'media'])
    expect(lines).toEqual([])
  })

  it('a disposer that throws or rejects: named, and exit 1', async () => {
    const { log, lines } = logger()
    const outcome = await runDisposers(
      [
        { name: 'lighting', dispose: () => Promise.reject(new Error('port stuck')) },
        { name: 'media', dispose: () => undefined },
        {
          name: 'sync',
          dispose: () => {
            throw new Error('boom')
          },
        },
      ],
      1_000,
      log,
    )
    expect(outcome.failed.sort()).toEqual(['lighting', 'sync'])
    expect(outcome.timedOut).toEqual([])
    expect(shutdownExitCode(outcome)).toBe(1)
    expect(lines.filter((l) => l.startsWith('error'))).toHaveLength(2)
  })

  it('a disposer that never finishes: the budget ends the wait, it is named, and exit 1', async () => {
    const { log, lines } = logger()
    const started = Date.now()
    const outcome = await runDisposers(
      [
        { name: 'media', dispose: () => new Promise<void>(() => undefined) },
        { name: 'lighting', dispose: () => undefined },
      ],
      50,
      log,
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(outcome).toEqual({ failed: [], timedOut: ['media'] })
    expect(shutdownExitCode(outcome)).toBe(1)
    expect(lines.some((l) => l.startsWith('warn') && l.includes('media'))).toBe(true)
  })
})
