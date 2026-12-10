// Plays Spotify cues (DESIGN.md 4.9) by remote-controlling the operator's Spotify app through the
// Web API. No Electron here: index.ts wires it to the engine and the signed-in session.
//
// The engine says what should happen (start, fade out, stop, panic) and keeps its own clock; this
// controller does it over HTTP, in order, one command at a time, and never blocks or throws into
// the engine. Whatever goes wrong is reported for the cue (`report`), which the engine shows like
// a media error (an error while a cue is live ends it, so the show carries on).
//
// - Fades are stepped: Spotify only takes a whole-number volume per request. Steps go out at most
//   every VOLUME_STEP_MS (4 a second), only when the value changes, and a 429 pauses volume steps
//   for its Retry-After. A fade never runs past its end: steps a Retry-After would hold past it
//   are skipped, and a fade-out goes straight to the pause. A device that cannot set its volume
//   (`supports_volume: false`) gets no steps: its cue starts at whatever volume it has and pauses
//   at the end of the fade time.
// - Every new command cancels the command in progress first, so a fade-in never fights a fade-out.
// - One account plays one thing, and it always belongs to the newest instance: a start adopts
//   whatever plays the moment it begins, so if that start is cancelled (a release or a Stop before
//   its music began), the command that cancelled it ends the music that is really playing. Whatever
//   ends the last Spotify instance silences the device.
// - A starting cue that takes over the playing one switches the context on the same device without
//   a pause and fades from the current volume to its own.
// - A pause is always tried, whatever a 429 said. After it (and on every way out of a start that
//   changed a device's volume) the device's volume is put back to the cue's level, so the next
//   time someone presses play in Spotify it is not silent.
// - Shuffle and repeat are best effort: tried before play and again after it, then a warning.

import { applyCurve } from '../../shared/curves'
import type { SpotifyCommand } from '../../shared/engine'
import type { Curve, SpotifyCue } from '../../shared/schema'
import { parseSpotifyLink, type SpotifyDevice } from '../../shared/spotify'
import { RateGate, SpotifyError, type ApiRequest } from './api'

/** Volume steps go out no more often than this (at most 4 requests a second). */
export const VOLUME_STEP_MS = 250
/** A non-volume command that is rate-limited waits for Retry-After at most this long, once. */
export const MAX_RETRY_WAIT_MS = 5_000
/** After this many failed volume steps in a row the cue gets a warning. */
const STEP_FAILURES_WARN = 3
/** Errors after which no further command of the start can work: they end the cue. */
const FATAL: ReadonlySet<string> = new Set(['premium', 'auth', 'not-connected', 'network'])

/** A newer command (or quitting) cancelled this one. Not an error of the cue. */
class Cancelled extends Error {
  constructor() {
    super('Cancelled by a newer command.')
  }
}

export interface SpotifyApiLike {
  /** `signal`: a newer command is waiting; a retry wait (5xx) ends and is skipped. */
  call<T = unknown>(req: ApiRequest, signal?: AbortSignal): Promise<T | null>
}

export interface SpotifyPlayerDeps {
  api: SpotifyApiLike
  /** A problem with a cue instance's playback (DESIGN.md 4.9): goes to the engine's spotifyProblem. */
  report(instanceId: string, message: string, severity: 'error' | 'warning'): void
  /** The devices Spotify listed while a cue resolved its device (keeps Setup's list fresh). */
  devices?(devices: SpotifyDevice[]): void
  now(): number
  /** Spotify's rate limit, shared with everything else that calls Spotify (DESIGN.md 4.9). */
  rate?: RateGate
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
  log: { info(m: string): void; warn(m: string): void }
}

/** `setTimeout` sleep that ends early on abort. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

interface RawDevice {
  id?: unknown
  name?: unknown
  type?: unknown
  is_active?: unknown
  is_restricted?: unknown
  supports_volume?: unknown
  volume_percent?: unknown
}

export function toDevice(d: RawDevice): SpotifyDevice {
  return {
    id: typeof d.id === 'string' && d.id !== '' ? d.id : null,
    name: typeof d.name === 'string' ? d.name : 'Unnamed device',
    type: typeof d.type === 'string' ? d.type : '',
    isActive: d.is_active === true,
    isRestricted: d.is_restricted === true,
    // Spotify always sends it; a device that does not say is treated as not taking volume.
    supportsVolume: d.supports_volume === true,
    volumePercent: typeof d.volume_percent === 'number' ? d.volume_percent : null,
  }
}

/**
 * What Spotify is playing for a cue (or for the Inspector's test, `instanceId` null). `instanceId`
 * is whose it is now: a start adopts it from the instance that started it.
 */
interface Playing {
  instanceId: string | null
  cue: SpotifyCue
  deviceId: string
  deviceName: string
  supportsVolume: boolean
  /** The volume to put back after the pause: the cue's level, or the device's own (pre-cue) one once adopted. */
  restoreTo: number
}

/** The instance the Inspector's test plays as. */
const TEST = Symbol('test')
type Owner = string | typeof TEST | null

export class SpotifyPlayer {
  private current: Playing | null = null
  /** Whose commands count: the instance the last start was for. Older instances' commands are stale. */
  private owner: Owner = null
  private op: AbortController | null = null
  /** Aborted by dispose(): ends any wait, so quitting never waits on a Retry-After. */
  private readonly quit = new AbortController()
  private chain: Promise<void> = Promise.resolve()
  private nextStepAt = Number.NEGATIVE_INFINITY
  private readonly rate: RateGate
  /** The volume last set on (or reported by) each device. */
  private readonly volumes = new Map<string, number>()
  /** Each device's own volume, as Spotify last reported it while no cue was playing on it. */
  private readonly own = new Map<string, number>()
  private stepFailures = 0
  private starting = 0
  private disposed = false

  constructor(private readonly deps: SpotifyPlayerDeps) {
    this.rate = deps.rate ?? new RateGate(() => deps.now())
  }

  /** The engine's commands, in order. Returns at once; the work runs in the background, in order. */
  handle(cmd: SpotifyCommand): void {
    if (this.disposed) return
    switch (cmd.kind) {
      case 'start':
        this.owner = cmd.instanceId
        this.enqueue((signal) => this.start(cmd.instanceId, cmd.cue, cmd.fadeInMs, cmd.fadeInCurve, cmd.takesOver, signal).then(() => undefined))
        return
      case 'fade-out':
        if (this.owner !== cmd.instanceId) return // taken over or failed already: nothing of it plays
        this.enqueue((signal) => this.fadeOut(cmd.instanceId, cmd.fadeOutMs, cmd.curve, signal))
        return
      case 'stop':
        if (this.owner !== cmd.instanceId) return
        this.owner = null
        this.enqueue(() => this.pauseCurrent(cmd.instanceId))
        return
      case 'stop-all':
        // Panic pauses whatever a cue (or the Inspector's test) is playing.
        if (this.owner === null && this.current === null) return
        this.owner = null
        this.enqueue(() => this.pauseCurrent(undefined))
        return
    }
  }

  /** The Inspector's "Test on device": play the cue now at its volume, without firing it. */
  test(cue: SpotifyCue): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    if (this.disposed) return Promise.resolve({ ok: false, error: 'Cue Control is quitting.' })
    this.owner = TEST
    return new Promise((resolve) => {
      this.enqueue(async (signal) => {
        const r = await this.start(null, cue, 0, 'linear', [], signal)
        resolve(r)
      })
    })
  }

  /** Stop the Inspector's test, if it is what plays. */
  testStop(): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    if (this.owner !== TEST || this.disposed) return Promise.resolve({ ok: true, message: 'Nothing to stop.' })
    this.owner = null
    return new Promise((resolve) => {
      this.enqueue(async () => {
        await this.pauseCurrent(null)
        resolve({ ok: true, message: 'Paused.' })
      })
    })
  }

  /** True while the Inspector's test owns playback. */
  get testing(): boolean {
    return this.owner === TEST
  }

  /** True while something a cue or the test started may be playing, or is being started. */
  get playing(): boolean {
    return this.current !== null || this.starting > 0
  }

  /** Quitting: cancel what runs and pause what plays (then stop taking commands). */
  async shutdown(): Promise<void> {
    if (this.disposed) return
    this.owner = null
    this.disposed = true
    this.enqueue(() => this.pauseCurrent(undefined), true)
    await this.chain
  }

  /** Stop taking commands; whatever runs ends at its next wait. Nothing more is sent. */
  dispose(): void {
    this.disposed = true
    this.op?.abort()
    this.quit.abort()
  }

  /** Resolves when everything queued so far has run (tests). */
  idle(): Promise<void> {
    return this.chain
  }

  // ------------------------------------------------------------------ plumbing

  /** Cancel what runs (its ramp ends at its next step), then run `fn` after it. */
  private enqueue(fn: (signal: AbortSignal) => Promise<void>, evenWhenDisposed = false): void {
    this.op?.abort()
    const ctrl = new AbortController()
    this.op = ctrl
    this.chain = this.chain
      .then(() => (this.disposed && !evenWhenDisposed ? undefined : fn(ctrl.signal)))
      .catch((err: unknown) => this.deps.log.warn(`spotify: ${err instanceof Error ? err.message : String(err)}`))
  }

  /** Clock time until which Spotify asked us to wait (a 429's Retry-After). */
  private get blockedUntil(): number {
    return this.deps.now() + this.rate.remaining()
  }

  private noteRateLimit(err: SpotifyError): void {
    this.rate.block(err.retryAfterMs ?? 1_000)
  }

  /**
   * A command that is not a volume step. A 429 with a short Retry-After waits and tries once more;
   * a long one fails at once (a cue must not hang for minutes). `always`: try once even while a
   * Retry-After runs (pauses: silencing the device matters more than another 429). Throws
   * Cancelled when `signal` (or quitting) cancels a wait.
   */
  private async command<T>(req: ApiRequest, signal: AbortSignal | null = null, always = false): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted || this.quit.signal.aborted) throw new Cancelled()
      const wait = this.rate.remaining()
      if (wait > 0 && !(always && attempt === 0)) {
        if (wait > MAX_RETRY_WAIT_MS || attempt > 1) throw new SpotifyError('rate-limited', `Spotify is limiting requests (try again in ${Math.ceil(wait / 1000)} s).`, 429, wait)
        await this.deps.sleep(wait, signal ?? this.quit.signal)
        if (signal?.aborted || this.quit.signal.aborted) throw new Cancelled()
      }
      try {
        return await this.deps.api.call<T>(req, signal ?? this.quit.signal)
      } catch (err) {
        if (err instanceof SpotifyError && err.code === 'rate-limited') {
          this.noteRateLimit(err)
          if (attempt === 0 && (err.retryAfterMs ?? 1_000) <= MAX_RETRY_WAIT_MS) continue
        }
        throw err
      }
    }
  }

  /**
   * One volume step, paced: never sooner than VOLUME_STEP_MS after the last, nor inside a 429's
   * Retry-After. Skipped (false) when it could not go out by `notAfter`, so a fade never overruns.
   */
  private async setVolume(deviceId: string, value: number, signal: AbortSignal, notAfter: number, instanceId: string | null): Promise<boolean> {
    const at = Math.max(this.nextStepAt, this.blockedUntil)
    if (at > notAfter) return false
    const wait = at - this.deps.now()
    if (wait > 0) await this.deps.sleep(wait, signal)
    // A newer command is waiting: this step must not go out after it was cancelled.
    if (signal.aborted) return false
    this.nextStepAt = this.deps.now() + VOLUME_STEP_MS
    try {
      await this.deps.api.call({ method: 'PUT', path: '/me/player/volume', query: { volume_percent: value, device_id: deviceId } }, signal)
      this.volumes.set(deviceId, value)
      this.stepFailures = 0
      return true
    } catch (err) {
      if (err instanceof SpotifyError && err.code === 'rate-limited') {
        this.noteRateLimit(err)
        this.deps.log.warn(`spotify: volume steps rate-limited for ${err.retryAfterMs ?? 1_000} ms`)
        return false
      }
      if (++this.stepFailures === STEP_FAILURES_WARN && instanceId !== null) {
        this.deps.report(instanceId, `Spotify volume steps are failing (${(err as Error).message}); the fade may not be smooth.`, 'warning')
      }
      this.deps.log.warn(`spotify: volume step failed: ${(err as Error).message}`)
      return false
    }
  }

  /**
   * Step the volume from `from` to `to` over `ms` along `curve`. True when the fade time ran out,
   * false when a newer command cancelled it. Steps that cannot go out in time are skipped; only
   * with `land` does the last step wait (for a Retry-After) to reach `to`. Without volume control
   * it only waits the fade time.
   */
  private async ramp(p: Playing, from: number, to: number, ms: number, curve: Curve, signal: AbortSignal, land: boolean): Promise<boolean> {
    if (!p.supportsVolume) {
      if (ms > 0) await this.deps.sleep(ms, signal)
      return !signal.aborted
    }
    const t0 = this.deps.now()
    const end = t0 + ms
    for (;;) {
      if (signal.aborted) return false
      const now = this.deps.now()
      const last = now >= end
      const value = Math.round(from + (to - from) * (last ? 1 : applyCurve(curve, (now - t0) / ms)))
      if (value !== this.volumes.get(p.deviceId)) {
        const notAfter = last ? (land ? Number.POSITIVE_INFINITY : now + VOLUME_STEP_MS) : end
        await this.setVolume(p.deviceId, value, signal, notAfter, p.instanceId)
      }
      if (signal.aborted) return false
      if (last) return true
      // Next step: when the pace allows, but not past the end of the fade.
      const nextAt = Math.max(this.nextStepAt, this.blockedUntil, this.deps.now() + 1)
      await this.deps.sleep(Math.min(nextAt, end) - this.deps.now(), signal)
    }
  }

  /** The level to leave a device at when a cue gives it up early: its own volume if known, else `cue`'s. */
  private levelFor(deviceId: string, cue: SpotifyCue): number {
    return this.own.get(deviceId) ?? cue.volumePercent
  }

  /** Before playback moves to another device: stop what plays, so it is not heard there at that device's level. */
  private async pauseBeforeMove(signal: AbortSignal): Promise<void> {
    try {
      await this.command({ method: 'PUT', path: '/me/player/pause' }, signal)
    } catch (err) {
      if (err instanceof Cancelled) throw err
      // Nothing playing (403, or 404 with no active device) is the usual answer and fine.
      if (!(err instanceof SpotifyError && (err.code === 'forbidden' || err.code === 'no-device' || err.code === 'not-found'))) {
        this.deps.log.warn(`spotify: pause before moving playback: ${(err as Error).message}`)
      }
    }
  }

  /** Put a device's volume back (best effort, tried even during a Retry-After). */
  private async restoreVolume(deviceId: string, value: number): Promise<void> {
    try {
      await this.command({ method: 'PUT', path: '/me/player/volume', query: { volume_percent: value, device_id: deviceId } }, null, true)
      this.volumes.set(deviceId, value)
    } catch (err) {
      this.deps.log.warn(`spotify: could not put the volume back to ${value}: ${(err as Error).message}`)
    }
  }

  /** Shuffle or repeat: true when Spotify took it. Fatal errors (and cancelling) are thrown. */
  private async setting(req: ApiRequest, signal: AbortSignal): Promise<boolean> {
    try {
      await this.command(req, signal)
      return true
    } catch (err) {
      if (err instanceof Cancelled || (err instanceof SpotifyError && FATAL.has(err.code))) throw err
      this.deps.log.warn(`spotify: ${req.path} not taken: ${(err as Error).message}`)
      return false
    }
  }

  private async resolveDevice(cue: SpotifyCue, signal: AbortSignal): Promise<SpotifyDevice & { id: string }> {
    const answer = await this.command<{ devices?: RawDevice[] }>({ method: 'GET', path: '/me/player/devices' }, signal)
    const devices = (answer?.devices ?? []).map(toDevice)
    this.deps.devices?.(devices)
    for (const d of devices) {
      if (d.id === null || !d.supportsVolume || d.volumePercent === null) continue
      this.volumes.set(d.id, d.volumePercent)
      if (this.current?.deviceId !== d.id) this.own.set(d.id, d.volumePercent)
    }
    let device: SpotifyDevice | undefined
    if (cue.deviceName === null) {
      device = devices.find((d) => d.isActive)
      if (device === undefined) {
        throw new SpotifyError('no-device', 'No active Spotify device: open Spotify on the device and play something once, or choose a device for the cue.')
      }
    } else {
      const want = cue.deviceName
      device = devices.find((d) => d.name === want) ?? devices.find((d) => d.name.toLowerCase() === want.toLowerCase())
      if (device === undefined) {
        throw new SpotifyError('no-device', `Spotify device “${want}” is not available: open Spotify on it, signed in to the same account.`)
      }
    }
    if (device.isRestricted) throw new SpotifyError('forbidden', `Spotify device “${device.name}” does not accept remote control.`)
    if (device.id === null) throw new SpotifyError('no-device', `Spotify did not give an id for device “${device.name}”.`)
    return { ...device, id: device.id }
  }

  // ------------------------------------------------------------------ the commands

  private async start(
    instanceId: string | null,
    cue: SpotifyCue,
    fadeInMs: number,
    curve: Curve,
    takesOver: string[],
    signal: AbortSignal,
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    this.starting++
    const prev = this.current
    const prevDevice = prev?.deviceId ?? null
    // What plays now is handed over (no pause) when this cue takes it over, or it is the test.
    const handover = prev !== null && (prev.instanceId === null || takesOver.includes(prev.instanceId))
    // Whatever plays now is this instance's from here on: if this start is cancelled before its own
    // music begins, the command that cancelled it (a release, a Stop, a newer start) ends that.
    if (prev !== null) {
      prev.instanceId = instanceId
      // Ended by whatever ends this instance now: the device goes back to its own level.
      prev.restoreTo = this.levelFor(prev.deviceId, cue)
    }
    /** Devices whose volume this start changed before its music began. */
    const touched = new Set<string>()
    /** The device the music was moved off, with the level to put back there (once). */
    let movedOff: { deviceId: string; volume: number } | null = null
    const restoreMovedOff = async () => {
      const m = movedOff
      movedOff = null
      if (m !== null) await this.restoreVolume(m.deviceId, m.volume)
    }
    let played = false
    const link = parseSpotifyLink(cue.playlist)
    try {
      if (link === null) {
        throw new SpotifyError('bad-request', cue.playlist === '' ? 'No playlist: paste a Spotify playlist or album link.' : 'This is not a Spotify playlist or album link.')
      }
      const device = await this.resolveDevice(cue, signal)
      const q = { device_id: device.id }
      // Taking over on the same device keeps the volume where it is and fades from there.
      const keepVolume = handover && prevDevice === device.id
      const target = cue.volumePercent
      const startAt = fadeInMs > 0 ? 0 : target
      const setStart = async (): Promise<boolean> => {
        if (signal.aborted) throw new Cancelled()
        touched.add(device.id)
        const ok = await this.setVolume(device.id, startAt, signal, this.deps.now() + MAX_RETRY_WAIT_MS, instanceId)
        if (signal.aborted) throw new Cancelled()
        return ok
      }
      let startSet = false
      if (!device.isActive) {
        // A transfer keeps playback going: whatever plays now would be heard on this device at
        // its current volume until the cue's play. Turn it down to the start level first; if
        // Spotify will not set the volume of a device that is not active, stop playback instead.
        if (device.supportsVolume && !keepVolume) startSet = await setStart()
        if (!startSet) await this.pauseBeforeMove(signal)
        await this.command({ method: 'PUT', path: '/me/player', body: { device_ids: [device.id], play: false } }, signal)
      }
      if (prev !== null && prev.deviceId !== device.id) {
        // What plays is on this device now (Spotify plays one thing): the old one gets its level back.
        if (prev.supportsVolume) movedOff = { deviceId: prev.deviceId, volume: this.levelFor(prev.deviceId, cue) }
        prev.deviceId = device.id
        prev.supportsVolume = device.supportsVolume
        prev.restoreTo = this.levelFor(device.id, cue)
      }
      const settings: ApiRequest[] = [
        { method: 'PUT', path: '/me/player/shuffle', query: { state: cue.shuffle, ...q } },
        { method: 'PUT', path: '/me/player/repeat', query: { state: 'context', ...q } },
      ]
      // Before play, so shuffle is in effect for the first track; what is not taken is tried again after.
      const retry: ApiRequest[] = []
      for (const req of settings) if (!(await this.setting(req, signal))) retry.push(req)
      const p: Playing = { instanceId, cue, deviceId: device.id, deviceName: device.name, supportsVolume: device.supportsVolume, restoreTo: target }
      if (device.supportsVolume && !keepVolume && !startSet && !(await setStart()) && fadeInMs > 0) {
        // Starting loud instead of fading in is worse than not starting: say so and do not start.
        throw new SpotifyError('server', 'Spotify did not take the starting volume, so the cue did not start.')
      }
      let body: unknown = { context_uri: link.uri, ...(cue.startFrom === 'beginning' && !cue.shuffle ? { offset: { position: 0 }, position_ms: 0 } : {}) }
      if (cue.startFrom === 'resume') {
        const state = await this.command<{ context?: { uri?: unknown } | null }>({ method: 'GET', path: '/me/player' }, signal)
        if (state?.context?.uri === link.uri) body = undefined // carry on where it was
      }
      await this.command({ method: 'PUT', path: '/me/player/play', query: q, ...(body === undefined ? {} : { body }) }, signal)
      played = true
      this.current = p
      // The music has left the old device: put its level back now, not after the fade-in.
      await restoreMovedOff()
      for (const req of retry) {
        if (signal.aborted) break
        const ok = await this.setting(req, signal).catch(() => false)
        if (!ok && !signal.aborted && instanceId !== null) {
          this.deps.report(instanceId, `Spotify did not take ${req.path === '/me/player/shuffle' ? 'shuffle' : 'repeat'}; the playlist plays anyway.`, 'warning')
        }
      }
      if (!device.supportsVolume && instanceId !== null) {
        this.deps.report(instanceId, `Spotify device “${device.name}” does not allow volume control: no fades, it plays at its own volume and pauses at the end of the fade-out.`, 'warning')
      }
      this.deps.log.info(`spotify: playing ${link.uri} on "${device.name}"${handover ? ' (took over)' : ''}`)
      const message = `Playing on “${device.name}”.`
      const now = this.volumes.get(device.id)
      if (device.supportsVolume && (fadeInMs > 0 || now !== target)) await this.ramp(p, now ?? 0, target, fadeInMs, curve, signal, true)
      return { ok: true, message }
    } catch (err) {
      const cancelled = err instanceof Cancelled
      const message = err instanceof SpotifyError ? err.message : cancelled ? err.message : `Spotify: ${(err as Error).message}`
      if (!cancelled) {
        if (instanceId !== null) this.deps.report(instanceId, message, 'error')
        this.deps.log.warn(`spotify: start failed: ${message}`)
        // This cue ends now. What it adopted (the cue it took over, or one whose fade-out it cut
        // short) must not play on with no live cue to end it, unless a newer start already owns
        // it (this one was cancelled while its request was in flight): that start carries it on.
        const superseded = signal.aborted && this.owner !== null && this.owner !== (instanceId ?? TEST)
        if (prev !== null && this.current === prev && !superseded) await this.pause(prev)
      }
      // Leave no device this start turned down at that volume, unless what plays there is someone's.
      if (!played) {
        for (const d of touched) if (this.current?.deviceId !== d) await this.restoreVolume(d, this.levelFor(d, cue))
      }
      return { ok: false, error: message }
    } finally {
      await restoreMovedOff()
      this.starting--
    }
  }

  private async fadeOut(instanceId: string, ms: number, curve: Curve, signal: AbortSignal): Promise<void> {
    const p = this.current
    if (p === null || p.instanceId !== instanceId) return
    const done = await this.ramp(p, this.volumes.get(p.deviceId) ?? p.cue.volumePercent, 0, ms, curve, signal, false)
    // Cut short: the newer command ends what plays (a stop, a panic) or adopts it (a start).
    if (!done) return
    await this.pause(p)
  }

  /** Pause what plays now. `instanceId`: only if it is that instance's (null: the test's); undefined: whatever plays. */
  private async pauseCurrent(instanceId: string | null | undefined): Promise<void> {
    const p = this.current
    if (p === null || (instanceId !== undefined && p.instanceId !== instanceId)) return
    await this.pause(p)
  }

  /**
   * Pause the device (tried even during a Retry-After), then put its volume back (`restoreTo`).
   * Until Spotify confirms the pause, the music stays tracked as playing (`current`), so Panic,
   * stop-all or quitting try again; and the volume is not put back, which would make a cue that
   * has just faded out loud again.
   */
  private async pause(p: Playing): Promise<boolean> {
    let paused = true
    let restore = p.supportsVolume
    try {
      await this.command({ method: 'PUT', path: '/me/player/pause', query: { device_id: p.deviceId } }, null, true)
    } catch (err) {
      if (err instanceof SpotifyError && err.code === 'forbidden') {
        // Pausing what is already paused is refused with a 403: it is paused.
      } else if (err instanceof SpotifyError && err.code === 'no-device') {
        restore = false // nothing plays anywhere (the device has gone): nothing to pause or turn back up
      } else {
        paused = false
        const message = `Spotify did not pause: ${(err as Error).message}`
        if (p.instanceId !== null) this.deps.report(p.instanceId, message, 'error')
        this.deps.log.warn(`spotify: ${message}`)
      }
    }
    if (!paused) {
      // Still playing: keep it tracked (a newer start may have taken its place meanwhile: leave that).
      if (this.current === null) this.current = p
      return false
    }
    if (this.current === p) this.current = null
    if (restore) await this.restoreVolume(p.deviceId, p.restoreTo)
    return true
  }
}
