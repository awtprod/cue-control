// Keeps one driver per DMX output, reconciles them with the show, tracks health and retries
// failed drivers with bounded exponential backoff. Nothing here throws into the caller, and one
// output's trouble (a hanging open, a throwing send) never delays the others: send() is synchronous
// and only touches its own driver.

import { errorMessage } from '../../shared/errorMessage'
import type { OutputHealth, TestOutputResult } from '../../shared/ipc'
import type { DmxOutput } from '../../shared/schema'
import type { Logger } from '../context'
import { toError, type DmxDriver, type DriverFactory } from './driver'

export interface Timers {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realTimers = (now: () => number): Timers => ({
  now,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
})

export interface OutputManagerOptions {
  factory: DriverFactory
  timers: Timers
  log: Logger
  /** First retry delay; doubles per failure up to `maxBackoffMs`. */
  initialBackoffMs?: number
  maxBackoffMs?: number
  /** An open that takes longer counts as failed (a late driver is closed when it arrives). */
  openTimeoutMs?: number
  /** Bound on waiting for one driver's close(). */
  closeTimeoutMs?: number
  /**
   * A driver must run this long without a fault before its failure count (and so the backoff)
   * resets. A driver that opens but fails on every send keeps backing off instead of flapping.
   */
  stableMs?: number
}

type State = OutputHealth['state']

/** Driver open and usable: 'failing' still sends every frame (soft send errors). */
const isOpen = (s: State) => s === 'ok' || s === 'failing'

interface Entry {
  output: DmxOutput
  key: string
  state: State
  driver: DmxDriver | null
  error: string | null
  failures: number
  okSince: number
  retryAt: number | null
  retryTimer: unknown
  /** Bumped on every open attempt and on removal, so late results of old attempts are ignored. */
  generation: number
  removed: boolean
  opening: Promise<void> | null
}

/** Everything that matters to the driver; renaming an output does not reopen it. */
export function outputKey(output: DmxOutput): string {
  const { name: _name, ...rest } = output
  return JSON.stringify(rest)
}

export class OutputManager {
  private readonly entries = new Map<string, Entry>()
  private readonly closing = new Set<Promise<void>>()
  private readonly initialBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly openTimeoutMs: number
  private readonly closeTimeoutMs: number
  private readonly stableMs: number
  private disposed = false

  constructor(private readonly opts: OutputManagerOptions) {
    this.initialBackoffMs = opts.initialBackoffMs ?? 500
    this.maxBackoffMs = opts.maxBackoffMs ?? 10_000
    this.openTimeoutMs = opts.openTimeoutMs ?? 5_000
    this.closeTimeoutMs = opts.closeTimeoutMs ?? 2_000
    this.stableMs = opts.stableMs ?? 5_000
  }

  /** Open added outputs, close removed ones, reopen edited ones. Unchanged outputs are left alone. */
  reconcile(outputs: readonly DmxOutput[]): void {
    if (this.disposed) return
    const wanted = new Map(outputs.map((o) => [o.id, o]))
    for (const [id, entry] of this.entries) {
      const next = wanted.get(id)
      if (next === undefined || outputKey(next) !== entry.key) this.remove(entry)
      else entry.output = next
    }
    for (const [id, output] of wanted) {
      if (this.entries.has(id)) continue
      const entry: Entry = {
        output,
        key: outputKey(output),
        // Switched off: no driver, nothing sent, never retried. Switching it on changes the key,
        // so the next reconcile replaces this entry with one that opens through the normal path.
        state: output.enabled ? 'opening' : 'off',
        driver: null,
        error: null,
        failures: 0,
        okSince: 0,
        retryAt: null,
        retryTimer: undefined,
        generation: 0,
        removed: false,
        opening: null,
      }
      this.entries.set(id, entry)
      if (output.enabled) this.open(entry)
    }
  }

  /** Hand a universe to an output's driver. Frames for outputs that are not ok are dropped. */
  send(outputId: string, universe: Uint8Array, blackout = false): void {
    const entry = this.entries.get(outputId)
    if (entry === undefined || !isOpen(entry.state) || entry.driver === null) return
    try {
      entry.driver.send(universe, blackout)
    } catch (err) {
      this.fault(entry, entry.generation, toError(err))
      return
    }
    if (entry.failures > 0 && this.opts.timers.now() - entry.okSince >= this.stableMs) {
      entry.failures = 0
      this.opts.log.info(`output ${entry.output.id} recovered`)
    }
  }

  health(): Record<string, OutputHealth> {
    const now = this.opts.timers.now()
    // Object.fromEntries defines own properties, so an output id such as "__proto__" stays an ordinary key.
    return Object.fromEntries(
      [...this.entries].map(([id, e]): [string, OutputHealth] => [
        id,
        {
          ok: e.state === 'ok',
          error: e.error,
          state: e.state,
          retryInMs: e.state === 'retrying' && e.retryAt !== null ? Math.max(0, Math.round(e.retryAt - now)) : null,
        },
      ]),
    )
  }

  /**
   * lighting.testOutput: retry a failed output now (no waiting for the backoff), then send `universe`
   * and report the result.
   */
  async test(outputId: string, universe: Uint8Array, signal?: AbortSignal): Promise<TestOutputResult> {
    const entry = this.entries.get(outputId)
    if (entry === undefined || this.disposed) return { ok: false, error: 'There is no such DMX output in the show.' }
    if (entry.state === 'off') return { ok: false, error: 'This output is switched off. Switch it on to test it.' }
    if (entry.state === 'retrying') {
      this.opts.timers.clearTimeout(entry.retryTimer)
      entry.retryTimer = undefined
      this.open(entry)
    }
    if (entry.opening) await entry.opening
    if (signal?.aborted) return { ok: false, error: 'Panic cancelled the output test.' }
    if (!isOpen(entry.state) || entry.driver === null) return { ok: false, error: entry.error ?? 'The output is not ready.' }
    const driver = entry.driver
    if (driver.probe) {
      let timer: unknown
      const timeout = new Promise<never>((_, reject) => {
        timer = this.opts.timers.setTimeout(() => reject(new Error(`The output did not take the test frame within ${this.openTimeoutMs} ms`)), this.openTimeoutMs)
      })
      try {
        const { proof, message } = await Promise.race([driver.probe(universe), timeout])
        return { ok: true, proof, message }
      } catch (err) {
        return { ok: false, error: errorMessage(err) }
      } finally {
        this.opts.timers.clearTimeout(timer)
      }
    }
    this.send(outputId, universe)
    const after = this.entries.get(outputId)
    if (after !== entry || entry.state !== 'ok') return { ok: false, error: entry.error ?? 'The output failed.' }
    return { ok: true, proof: 'sending', message: 'The frame was handed to the output. Nothing confirms that a receiver got it.' }
  }

  /** Close every driver (bounded) and stop all retries. Further calls do nothing. */
  async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      for (const entry of [...this.entries.values()]) this.remove(entry)
    }
    await Promise.allSettled([...this.closing])
  }

  // ---------- internals ----------

  private open(entry: Entry): void {
    const generation = ++entry.generation
    entry.state = 'opening'
    entry.retryAt = null
    const { log } = this.opts
    let timer: unknown
    let expired = false
    let openingFault: Error | null = null
    const timeout = new Promise<never>((_, reject) => {
      timer = this.opts.timers.setTimeout(
        () => {
          expired = true
          reject(new Error(`Opening the output took longer than ${this.openTimeoutMs} ms`))
        },
        this.openTimeoutMs,
      )
    })
    let attempt: Promise<DmxDriver>
    try {
      attempt = this.opts.factory(entry.output, {
        onFault: (err) => {
          if (entry.generation === generation && entry.state === 'opening') openingFault ??= err
          else this.fault(entry, generation, err)
        },
        onSendError: (err) => this.sendHealth(entry, generation, err),
        log: log.child(entry.output.id),
      })
    } catch (err) {
      attempt = Promise.reject(toError(err))
    }
    const opened = attempt.then((driver) => {
      if (expired || entry.removed || entry.generation !== generation) {
        this.closeDriver(entry.output.id, driver)
        return
      }
      if (openingFault !== null) {
        this.closeDriver(entry.output.id, driver)
        throw openingFault
      }
      this.opts.timers.clearTimeout(timer)
      entry.driver = driver
      entry.state = 'ok'
      entry.okSince = this.opts.timers.now()
      entry.error = null
    })
    entry.opening = Promise.race([opened, timeout])
      .catch((err: unknown) => {
        if (entry.removed || entry.generation !== generation) return
        this.scheduleRetry(entry, toError(err))
      })
      .finally(() => {
        this.opts.timers.clearTimeout(timer)
        if (entry.generation === generation) entry.opening = null
      })
  }

  private fault(entry: Entry, generation: number, err: Error): void {
    if (entry.removed || entry.generation !== generation || !isOpen(entry.state)) return
    const driver = entry.driver
    entry.driver = null
    if (driver) this.closeDriver(entry.output.id, driver)
    this.scheduleRetry(entry, err)
  }

  /** Soft send failures: keep the driver, report 'failing', back to 'ok' on the first good send. */
  private sendHealth(entry: Entry, generation: number, err: Error | null): void {
    if (entry.removed || entry.generation !== generation || !isOpen(entry.state)) return
    if (err === null) {
      entry.state = 'ok'
      entry.error = null
    } else {
      entry.state = 'failing'
      entry.error = errorMessage(err)
    }
  }

  private scheduleRetry(entry: Entry, err: Error): void {
    const delay = Math.min(this.maxBackoffMs, this.initialBackoffMs * 2 ** Math.min(entry.failures, 30))
    entry.failures++
    entry.state = 'retrying'
    entry.error = errorMessage(err)
    entry.retryAt = this.opts.timers.now() + delay
    this.opts.log.warn(`output ${entry.output.id} failed (${entry.error}); retry ${entry.failures} in ${delay} ms`)
    entry.retryTimer = this.opts.timers.setTimeout(() => {
      entry.retryTimer = undefined
      if (!entry.removed && entry.state === 'retrying') this.open(entry)
    }, delay)
  }

  private remove(entry: Entry): void {
    entry.removed = true
    entry.generation++
    this.opts.timers.clearTimeout(entry.retryTimer)
    entry.retryTimer = undefined
    this.entries.delete(entry.output.id)
    if (entry.driver) this.closeDriver(entry.output.id, entry.driver)
    entry.driver = null
  }

  private closeDriver(outputId: string, driver: DmxDriver): void {
    let timer: unknown
    const bounded = new Promise<void>((resolve) => {
      timer = this.opts.timers.setTimeout(() => {
        this.opts.log.warn(`closing output ${outputId} took longer than ${this.closeTimeoutMs} ms; abandoned`)
        resolve()
      }, this.closeTimeoutMs)
    })
    let closing: Promise<void>
    try {
      closing = driver.close()
    } catch (err) {
      closing = Promise.reject(toError(err))
    }
    const done = Promise.race([
      closing.catch((err: unknown) => this.opts.log.warn(`closing output ${outputId} failed: ${errorMessage(err)}`)),
      bounded,
    ]).finally(() => {
      this.opts.timers.clearTimeout(timer)
      this.closing.delete(done)
    })
    this.closing.add(done)
  }
}
