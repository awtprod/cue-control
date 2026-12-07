// One AudioContext per output device, kept alive (DESIGN.md 2). Used by the audio window for every
// audio cue and by output windows for video soundtracks. DOM-free behind ContextLike, so the
// device logic is unit tested with fake contexts and a fake clock.
//
// - A device is opened with setSinkId. If that fails (unknown id, unplugged), cues aimed at it play
//   on the system default and the log says so, every time, until the device is listed again.
// - A context that becomes `suspended` or `interrupted` (OS audio interruptions, a sleeping
//   interface) is resumed, with backoff, for as long as it lives.
// - On `devicechange` the output list is read again: a context whose device disappeared is closed
//   and reported lost (the player fails what was playing on it, so nothing claims to play into a
//   dead device); a device that came back is opened again on its next cue.
// - A context that closes or errors on its own is reported lost. The next cue can reopen its device.

export interface ContextLike {
  readonly state: string
  readonly sinkId?: unknown
  setSinkId?: (id: string) => Promise<void>
  resume(): Promise<void>
  close(): Promise<void>
  addEventListener(type: 'statechange' | 'error', fn: () => void): void
  removeEventListener(type: 'statechange' | 'error', fn: () => void): void
}

export interface DeviceDeps<C extends ContextLike> {
  create(): C
  /** Retry a newly opened context in the background if its first resume leaves it suspended. */
  retryInitialResume?: boolean
  /** The ids of the audio outputs present now, or null when they cannot be listed. */
  listOutputs(): Promise<string[] | null>
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** A context died (its device went away, or it closed/errored by itself). */
  onLost(ctx: C, reason: string): void
}

export interface Resolved<C> {
  ctx: C
  /** '' for the system default. */
  deviceKey: string
  /** True when the requested device was unavailable and the default is used instead. */
  fallback: boolean
}

export const SINK_TIMEOUT_MS = 5_000
export const RESUME_TIMEOUT_MS = 2_000
const RESUME_BACKOFF_MS = [250, 500, 1_000, 2_000]

export function deviceKey(id: string | null | undefined): string {
  return id === null || id === undefined || id === '' || id === 'default' ? '' : id
}

interface Open<C> {
  key: string
  promise: Promise<C>
  ctx: C | null
  closing: boolean
  confirmedPresent: boolean
  resumeTimer: unknown
  resumeAttempts: number
  off: () => void
}

export class DeviceContexts<C extends ContextLike> {
  private readonly open = new Map<string, Open<C>>()
  /** Devices that could not be opened or went away: cues for them use the default until they are listed again. */
  private readonly unavailable = new Set<string>()
  private outputsGeneration = 0
  private disposed = false

  constructor(private readonly deps: DeviceDeps<C>) {}

  /** The context for `deviceId`, opening it if needed; the default context when the device is unavailable. */
  async get(deviceId: string | null): Promise<Resolved<C>> {
    const key = deviceKey(deviceId)
    if (key !== '' && this.unavailable.has(key)) {
      this.deps.log('warn', `audio output device ${key} is not available; playing on the system default`)
      return { ctx: await this.ctxFor(''), deviceKey: '', fallback: true }
    }
    try {
      return { ctx: await this.ctxFor(key), deviceKey: key, fallback: false }
    } catch (err) {
      if (key === '') throw err
      this.deps.log('warn', `audio output device ${key} could not be opened; playing on the system default`, err)
      return { ctx: await this.ctxFor(''), deviceKey: '', fallback: true }
    }
  }

  /**
   * A context that is running: the one for `deviceId`, else (logged) the system default's. Used by
   * audio cues; video soundtracks follow the same rule with their own timing (output/soundRoute.ts).
   * `running: false` when neither runs: `ctx` is then the requested device's, which is still being
   * resumed in the background. Each resume waits at most `resumeTimeoutMs`.
   */
  async getRunning(deviceId: string | null, resumeTimeoutMs = RESUME_TIMEOUT_MS): Promise<Resolved<C> & { running: boolean }> {
    const r = await this.get(deviceId)
    if (await this.ensureRunning(r.ctx, resumeTimeoutMs)) return { ...r, running: true }
    if (r.deviceKey !== '') {
      this.deps.log('warn', `audio output ${r.deviceKey} is not running; playing on the system default`)
      const d = await this.get(null)
      if (await this.ensureRunning(d.ctx, resumeTimeoutMs)) return { ...d, fallback: true, running: true }
    }
    return { ...r, running: false }
  }

  /** Make sure `ctx` is running (bounded). False when it cannot run (closed, or would not resume). */
  async ensureRunning(ctx: C, timeoutMs = RESUME_TIMEOUT_MS): Promise<boolean> {
    if (ctx.state === 'running') return true
    if (ctx.state === 'closed') return false
    try {
      await this.bounded(ctx.resume(), timeoutMs, 'Resuming audio')
    } catch (err) {
      this.deps.log('warn', 'an AudioContext would not resume', err)
    }
    return ctx.state === 'running'
  }

  /** Re-read the device list: close contexts whose device left, forget devices that came back. */
  async devicesChanged(): Promise<void> {
    if (this.disposed) return
    const generation = ++this.outputsGeneration
    const present = await this.deps.listOutputs().catch((err: unknown) => {
      this.deps.log('warn', 'could not list audio outputs', err)
      return null
    })
    if (this.disposed || generation !== this.outputsGeneration) return
    if (present === null) {
      this.unavailable.clear() // cannot tell: let the next cue try its device again
      return
    }
    const list = new Set(present)
    for (const key of [...this.unavailable]) {
      if (list.has(key)) {
        this.unavailable.delete(key)
        this.deps.log('info', `audio output device ${key} is back`)
      }
    }
    for (const o of [...this.open.values()]) {
      if (o.key === '') continue
      if (list.has(o.key)) o.confirmedPresent = true
      else if (o.ctx !== null) this.lose(o, 'the audio output device was disconnected', true)
    }
  }

  /** Contexts currently open (for diagnostics and test hooks). */
  opened(): Array<{ key: string; ctx: C }> {
    return [...this.open.values()].flatMap((o) => (o.ctx === null ? [] : [{ key: o.key, ctx: o.ctx }]))
  }

  isUnavailable(deviceId: string | null): boolean {
    return this.unavailable.has(deviceKey(deviceId))
  }

  dispose(): void {
    this.disposed = true
    for (const o of [...this.open.values()]) this.close(o)
    this.open.clear()
  }

  // ------------------------------------------------------------------

  private ctxFor(key: string): Promise<C> {
    if (this.disposed) return Promise.reject(new Error('Audio is shutting down'))
    const existing = this.open.get(key)
    if (existing) return existing.promise
    const o: Open<C> = { key, promise: Promise.resolve(null as unknown as C), ctx: null, closing: false, confirmedPresent: false, resumeTimer: null, resumeAttempts: 0, off: () => undefined }
    o.promise = this.openContext(o)
    this.open.set(key, o)
    o.promise.catch(() => {
      if (this.open.get(key) !== o) return
      this.open.delete(key)
      // A refresh confirmed this device while selection was pending. Let the next cue retry.
      if (key !== '' && !o.confirmedPresent) this.unavailable.add(key)
    })
    return o.promise
  }

  private async openContext(o: Open<C>): Promise<C> {
    const ctx = this.deps.create()
    o.ctx = ctx
    const onState = () => this.onState(o)
    const onError = () => {
      if (!o.closing) this.lose(o, 'the audio output reported an error')
    }
    ctx.addEventListener('statechange', onState)
    ctx.addEventListener('error', onError)
    o.off = () => {
      ctx.removeEventListener('statechange', onState)
      ctx.removeEventListener('error', onError)
    }
    try {
      if (o.key !== '') {
        if (typeof ctx.setSinkId !== 'function') throw new Error('this platform cannot choose an audio output device')
        await this.bounded(ctx.setSinkId(o.key), SINK_TIMEOUT_MS, 'Selecting the audio device')
      }
      await this.ensureRunning(ctx)
      if (o.closing || this.disposed || this.open.get(o.key) !== o || ctx.state === 'closed') {
        throw new Error('The audio output changed while it was opening')
      }
      if (ctx.state !== 'running') {
        this.deps.log('warn', `the AudioContext for ${o.key || 'the default device'} is not running yet`)
        if (this.deps.retryInitialResume) this.onState(o)
      }
      return ctx
    } catch (err) {
      o.ctx = null
      this.close({ ...o, ctx })
      throw err
    }
  }

  private onState(o: Open<C>): void {
    const ctx = o.ctx
    if (ctx === null || o.closing || this.disposed) return
    if (ctx.state === 'closed') {
      this.lose(o, 'the audio output closed')
      return
    }
    if (ctx.state === 'running') {
      o.resumeAttempts = 0
      return
    }
    // suspended or interrupted: resume, with backoff, until it runs again or the context goes.
    if (o.resumeTimer !== null) return
    const delay = RESUME_BACKOFF_MS[Math.min(o.resumeAttempts, RESUME_BACKOFF_MS.length - 1)] as number
    o.resumeAttempts++
    o.resumeTimer = this.deps.setTimeout(() => {
      if (o.closing || this.disposed || o.ctx === null) return
      void this.ensureRunning(ctx).then(() => {
        o.resumeTimer = null
        this.onState(o)
      })
    }, delay)
  }

  private lose(o: Open<C>, reason: string, disconnected = false): void {
    if (o.closing) return
    const ctx = o.ctx
    if (this.open.get(o.key) === o) this.open.delete(o.key)
    if (disconnected) this.unavailable.add(o.key)
    this.deps.log('warn', `${reason} (${o.key || 'system default'}); ${disconnected ? 'its cues play on the system default until it is back' : 'will reopen it for the next cue'}`)
    this.close(o)
    if (ctx !== null) this.deps.onLost(ctx, reason)
  }

  private close(o: Open<C>): void {
    o.closing = true
    if (o.resumeTimer !== null) this.deps.clearTimeout(o.resumeTimer)
    o.resumeTimer = null
    o.off()
    const ctx = o.ctx
    if (ctx !== null && ctx.state !== 'closed') ctx.close().catch((err: unknown) => this.deps.log('warn', 'closing an AudioContext failed', err))
  }

  private bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = this.deps.setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
      p.then(
        (v) => {
          this.deps.clearTimeout(t)
          resolve(v)
        },
        (e: unknown) => {
          this.deps.clearTimeout(t)
          reject(e instanceof Error ? e : new Error(String(e)))
        },
      )
    })
  }
}

/** Audio output ids present now; null when the page cannot see them (no ids exposed). */
export async function listAudioOutputs(): Promise<string[] | null> {
  if (!navigator.mediaDevices?.enumerateDevices) return null
  const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput')
  if (outs.some((d) => d.deviceId === '')) return null
  return outs.map((d) => d.deviceId)
}
