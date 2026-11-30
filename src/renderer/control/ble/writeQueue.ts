// Per-light write queue: at least `minIntervalMs` between writes, newest-wins coalescing of
// equivalent commands (a fade or slider replaces the pending frame), a timeout on
// every write, and a hard bound on what can be pending. Pure TypeScript with an injected clock.

import type { CommandKind, NeewerCommand } from './neewer'

export interface QueueClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const browserClock: QueueClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (h) => window.clearTimeout(h as number),
}

export class WriteTimeoutError extends Error {
  constructor(ms: number) {
    super(`The light didn't accept the command within ${ms} ms. Move closer or check it is switched on.`)
    this.name = 'WriteTimeoutError'
  }
}

export interface WriteResult {
  kind: CommandKind
  bytes: Uint8Array
  /** null = written. */
  error: Error | null
  atMs: number
}

export interface LightWriteQueueOptions {
  clock: QueueClock
  minIntervalMs?: number
  writeTimeoutMs?: number
  /** Most frames pending at once (one per kind in practice); the oldest is dropped beyond it. */
  maxPending?: number
  onResult?: (result: WriteResult) => void
}

export const DEFAULT_MIN_INTERVAL_MS = 50
export const DEFAULT_WRITE_TIMEOUT_MS = 3_000
export const DEFAULT_MAX_PENDING = 8

// A full CCT or HSI frame selects the lamp's colour mode and replaces the whole look.
// White-only lamps use separate brightness and temperature frames, which each keep their own turn.
const queueKey = (kind: CommandKind) => kind === 'hsi' ? 'cct' : kind

export class LightWriteQueue {
  private pending: NeewerCommand[] = []
  private lastWriteAt: number | null = null
  private writing = false
  /** Set when a write timed out: it may still be pending in the GATT stack, so nothing more is written until cancelAll(). */
  private stalled = false
  private timer: unknown = null
  private generation = 0
  private readonly minIntervalMs: number
  private readonly writeTimeoutMs: number
  private readonly maxPending: number

  constructor(
    private readonly write: (bytes: Uint8Array) => Promise<void>,
    private readonly opts: LightWriteQueueOptions,
  ) {
    this.minIntervalMs = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
    this.writeTimeoutMs = opts.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS
    this.maxPending = Math.max(1, opts.maxPending ?? DEFAULT_MAX_PENDING)
  }

  get pendingCount(): number {
    return this.pending.length
  }

  /** True after a write timed out, until cancelAll() (the bridge reconnects and starts over). */
  get blocked(): boolean {
    return this.stalled
  }

  /**
   * Queue frames, replacing a waiting frame with the same key in place.
   * `dropWaiting`: frames still waiting are dropped first, so `commands` are the last ones written
   * (a power-off: a frame of the look it ends, written after it, could light the lamp again).
   */
  submit(commands: readonly NeewerCommand[], dropWaiting = false): void {
    if (dropWaiting) this.pending = []
    for (const c of commands) {
      const key = queueKey(c.kind)
      const i = this.pending.findIndex((p) => queueKey(p.kind) === key)
      if (i >= 0) this.pending[i] = c
      else {
        this.pending.push(c)
        if (this.pending.length > this.maxPending) this.pending.shift()
      }
    }
    this.pump()
  }

  /** Drop everything pending (the light disconnected or the link was re-established). A write in flight is abandoned. */
  cancelAll(): void {
    this.pending = []
    this.generation++
    this.writing = false
    this.stalled = false
    if (this.timer !== null) {
      this.opts.clock.clearTimeout(this.timer)
      this.timer = null
    }
  }

  private pump(): void {
    if (this.writing || this.stalled || this.timer !== null || this.pending.length === 0) return
    const { clock } = this.opts
    if (this.lastWriteAt !== null) {
      const wait = this.lastWriteAt + this.minIntervalMs - clock.now()
      if (wait > 0) {
        this.timer = clock.setTimeout(() => {
          this.timer = null
          this.pump()
        }, wait)
        return
      }
    }
    const item = this.pending.shift() as NeewerCommand
    const generation = this.generation
    this.lastWriteAt = clock.now()
    this.writing = true
    let settled = false
    const done = (error: Error | null) => {
      if (settled) return
      settled = true
      clock.clearTimeout(timeout)
      if (generation !== this.generation) return
      this.writing = false
      try {
        this.opts.onResult?.({ kind: item.kind, bytes: item.bytes, error, atMs: clock.now() })
      } finally {
        this.pump()
      }
    }
    const timeout = clock.setTimeout(() => {
      // Do not start another GATT write while this one may still be pending.
      if (generation === this.generation) this.stalled = true
      done(new WriteTimeoutError(this.writeTimeoutMs))
    }, this.writeTimeoutMs)
    let p: Promise<void>
    try {
      p = this.write(item.bytes)
    } catch (err) {
      p = Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
    void p.then(
      () => done(null),
      (err: unknown) => done(err instanceof Error ? err : new Error(String(err))),
    )
  }
}
