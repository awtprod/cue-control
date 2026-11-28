// Quitting: run every slice's disposer at once, bounded by a time budget, and report which failed or
// did not finish, so the process can exit non-zero instead of claiming a clean shutdown.

import type { Logger } from './context'

export interface NamedDisposer {
  name: string
  dispose: () => void | Promise<void>
}

export interface ShutdownOutcome {
  /** Slices whose disposer threw or rejected. */
  failed: string[]
  /** Slices whose disposer had not settled when the budget ran out. */
  timedOut: string[]
}

export async function runDisposers(disposers: readonly NamedDisposer[], budgetMs: number, log: Pick<Logger, 'error' | 'warn'>): Promise<ShutdownOutcome> {
  const failed: string[] = []
  const pending = new Set(disposers.map((d) => d.name))
  const all = Promise.all(
    disposers.map(async ({ name, dispose }) => {
      try {
        await dispose()
      } catch (err) {
        failed.push(name)
        log.error(`slice ${name}: disposer failed`, err)
      } finally {
        pending.delete(name)
      }
    }),
  )
  let budget: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((done) => {
    budget = setTimeout(done, budgetMs)
  })
  try {
    await Promise.race([all, timeout])
  } finally {
    clearTimeout(budget)
  }
  const timedOut = [...pending]
  if (timedOut.length > 0) log.warn(`slice disposers still running after ${budgetMs} ms (${timedOut.join(', ')}); quitting anyway`)
  return { failed, timedOut }
}

/** 0 for a clean shutdown, 1 when any disposer failed or overran its budget. */
export function shutdownExitCode(outcome: ShutdownOutcome): number {
  return outcome.failed.length === 0 && outcome.timedOut.length === 0 ? 0 : 1
}
