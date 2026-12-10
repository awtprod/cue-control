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
//   for its Retry-After. A device that cannot set its volume (`supports_volume: false`) gets no
//   steps: its cue starts at whatever volume it has and pauses at the end of the fade time.
// - Every new command cancels the ramp in progress first, so a fade-in never fights a fade-out.
// - One account plays one thing. A starting cue that takes over the playing one switches the
//   context on the same device without a pause and fades from the current volume to its own.
// - After a fade-out (or a stop) the device is paused and its volume put back to the cue's level,
//   so the next time someone presses play in Spotify it is not silent.

import { applyCurve } from '../../shared/curves'
import type { SpotifyCommand } from '../../shared/engine'
import type { Curve, SpotifyCue } from '../../shared/schema'
import { parseSpotifyLink, type SpotifyDevice } from '../../shared/spotify'
import { SpotifyError, type ApiRequest } from './api'

/** Volume steps go out no more often than this (at most 4 requests a second). */
export const VOLUME_STEP_MS = 250
/** A non-volume command that is rate-limited waits for Retry-After at most this long, once. */
export const MAX_RETRY_WAIT_MS = 5_000
/** After this many failed volume steps in a row the cue gets a warning. */
const STEP_FAILURES_WARN = 3

export interface SpotifyApiLike {
  call<T = unknown>(req: ApiRequest): Promise<T | null>
}

export interface SpotifyPlayerDeps {
  api: SpotifyApiLike
  /** A problem with a cue instance's playback (DESIGN.md 4.9): goes to the engine's spotifyProblem. */
  report(instanceId: string, message: string, severity: 'error' | 'warning'): void
  /** The devices Spotify listed while a cue resolved its device (keeps Setup's list fresh). */
  devices?(devices: SpotifyDevice[]): void
  now(): number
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

/** What Spotify is playing for a cue (or for the Inspector's test, `instanceId` null). */
interface Playing {
  instanceId: string | null
  cue: SpotifyCue
  deviceId: string
  deviceName: string
  supportsVolume: boolean
  /** The volume last set (or reported by the device); null when unknown. */
  volume: number | null
}

/** The instance the Inspector's test plays as. */
const TEST = Symbol('test')
type Owner = string | typeof TEST | null

export class SpotifyPlayer {
  private current: Playing | null = null
  /** Whose commands count: the instance the last start was for. Older instances' commands are stale. */
  private owner: Owner = null
  private op: AbortController | null = null
  private chain: Promise<void> = Promise.resolve()
  private nextStepAt = Number.NEGATIVE_INFINITY
  private blockedUntil = Number.NEGATIVE_INFINITY
  private stepFailures = 0
  private disposed = false

  constructor(private readonly deps: SpotifyPlayerDeps) {}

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

  /** True while something a cue or the test started may be playing. */
  get playing(): boolean {
    return this.current !== null
  }

  /** Quitting: cancel what runs and pause what plays (then stop taking commands). */
  async shutdown(): Promise<void> {
    if (this.disposed) return
    this.owner = null
    this.disposed = true
    this.enqueue(() => this.pauseCurrent(undefined), true)
    await this.chain
  }

  /** Stop taking commands; a ramp in progress ends. Nothing more is sent. */
  dispose(): void {
    this.disposed = true
    this.op?.abort()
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

  /**
   * A command that is not a volume step. A 429 with a short Retry-After waits and tries once more;
   * a long one fails at once (a cue must not hang for minutes).
   */
  private async command<T>(req: ApiRequest, signal: AbortSignal | null = null): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      const wait = this.blockedUntil - this.deps.now()
      if (wait > 0) {
        if (wait > MAX_RETRY_WAIT_MS || attempt > 1) throw new SpotifyError('rate-limited', `Spotify is limiting requests (try again in ${Math.ceil(wait / 1000)} s).`, 429, wait)
        await this.deps.sleep(wait, signal ?? new AbortController().signal)
      }
      try {
        return await this.deps.api.call<T>(req)
      } catch (err) {
        if (err instanceof SpotifyError && err.code === 'rate-limited') {
          this.blockedUntil = this.deps.now() + (err.retryAfterMs ?? 1_000)
          if (attempt === 0 && (err.retryAfterMs ?? 1_000) <= MAX_RETRY_WAIT_MS) continue
        }
        throw err
      }
    }
  }

  /** One volume step, paced: never sooner than VOLUME_STEP_MS after the last, nor inside a 429's Retry-After. */
  private async setVolume(p: Playing, value: number, signal: AbortSignal | null): Promise<boolean> {
    const wait = Math.max(this.nextStepAt, this.blockedUntil) - this.deps.now()
    if (wait > 0) {
      if (signal === null) return false
      await this.deps.sleep(wait, signal)
      if (signal.aborted) return false
    }
    this.nextStepAt = this.deps.now() + VOLUME_STEP_MS
    try {
      await this.deps.api.call({ method: 'PUT', path: '/me/player/volume', query: { volume_percent: value, device_id: p.deviceId } })
      p.volume = value
      this.stepFailures = 0
      return true
    } catch (err) {
      if (err instanceof SpotifyError && err.code === 'rate-limited') {
        this.blockedUntil = this.deps.now() + (err.retryAfterMs ?? 1_000)
        this.deps.log.warn(`spotify: volume steps rate-limited for ${err.retryAfterMs ?? 1_000} ms`)
        return false
      }
      if (++this.stepFailures === STEP_FAILURES_WARN && p.instanceId !== null) {
        this.deps.report(p.instanceId, `Spotify volume steps are failing (${(err as Error).message}); the fade may not be smooth.`, 'warning')
      }
      this.deps.log.warn(`spotify: volume step failed: ${(err as Error).message}`)
      return false
    }
  }

  /**
   * Step the volume from `from` to `to` over `ms` along `curve`. True when it ran to the end, false
   * when a newer command cancelled it. Without volume control it only waits the fade time.
   */
  private async ramp(p: Playing, from: number, to: number, ms: number, curve: Curve, signal: AbortSignal): Promise<boolean> {
    if (!p.supportsVolume) {
      if (ms > 0) await this.deps.sleep(ms, signal)
      return !signal.aborted
    }
    const t0 = this.deps.now()
    for (;;) {
      if (signal.aborted) return false
      const elapsed = this.deps.now() - t0
      const end = elapsed >= ms
      const value = Math.round(from + (to - from) * (end ? 1 : applyCurve(curve, elapsed / ms)))
      if (value !== p.volume) await this.setVolume(p, value, signal)
      if (signal.aborted) return false
      if (end) return true
      // Next step: when the pace allows, but not past the end of the fade.
      const nextAt = Math.max(this.nextStepAt, this.blockedUntil, this.deps.now() + 1)
      await this.deps.sleep(Math.min(nextAt, t0 + ms) - this.deps.now(), signal)
    }
  }

  private async resolveDevice(cue: SpotifyCue, signal: AbortSignal): Promise<SpotifyDevice & { id: string }> {
    const answer = await this.command<{ devices?: RawDevice[] }>({ method: 'GET', path: '/me/player/devices' }, signal)
    const devices = (answer?.devices ?? []).map(toDevice)
    this.deps.devices?.(devices)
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
    const prev = this.current
    // What plays now is handed over (no pause) when this cue takes it over, or it is the test.
    const handover = prev !== null && (prev.instanceId === null || takesOver.includes(prev.instanceId))
    if (signal.aborted) return { ok: false, error: 'Cancelled by a newer command.' }
    const link = parseSpotifyLink(cue.playlist)
    try {
      if (link === null) {
        throw new SpotifyError('bad-request', cue.playlist === '' ? 'No playlist: paste a Spotify playlist or album link.' : 'This is not a Spotify playlist or album link.')
      }
      const device = await this.resolveDevice(cue, signal)
      if (signal.aborted) return { ok: false, error: 'Cancelled by a newer command.' }
      const q = { device_id: device.id }
      if (!device.isActive) await this.command({ method: 'PUT', path: '/me/player', body: { device_ids: [device.id], play: false } }, signal)
      await this.command({ method: 'PUT', path: '/me/player/shuffle', query: { state: cue.shuffle, ...q } }, signal)
      await this.command({ method: 'PUT', path: '/me/player/repeat', query: { state: 'context', ...q } }, signal)
      const p: Playing = { instanceId, cue, deviceId: device.id, deviceName: device.name, supportsVolume: device.supportsVolume, volume: device.volumePercent }
      // Taking over on the same device keeps the volume where it is and fades from there.
      const keepVolume = handover && prev.deviceId === device.id
      if (keepVolume && prev.volume !== null) p.volume = prev.volume
      const target = cue.volumePercent
      if (device.supportsVolume && !keepVolume) {
        const startAt = fadeInMs > 0 ? 0 : target
        if (!(await this.setVolume(p, startAt, signal)) && fadeInMs > 0 && !signal.aborted) {
          // Starting loud instead of fading in is worse than not starting: say so and do not start.
          throw new SpotifyError('server', 'Spotify did not take the starting volume, so the cue did not start.')
        }
      }
      if (signal.aborted) return { ok: false, error: 'Cancelled by a newer command.' }
      let body: unknown = { context_uri: link.uri, ...(cue.startFrom === 'beginning' && !cue.shuffle ? { offset: { position: 0 }, position_ms: 0 } : {}) }
      if (cue.startFrom === 'resume') {
        const state = await this.command<{ context?: { uri?: unknown } | null }>({ method: 'GET', path: '/me/player' }, signal)
        if (state?.context?.uri === link.uri) body = undefined // carry on where it was
      }
      await this.command({ method: 'PUT', path: '/me/player/play', query: q, ...(body === undefined ? {} : { body }) }, signal)
      this.current = p
      if (handover && prev.deviceId !== device.id && prev.supportsVolume) {
        // The old device was left mid-fade: put its volume back (best effort; it may be gone).
        await this.command({ method: 'PUT', path: '/me/player/volume', query: { volume_percent: prev.cue.volumePercent, device_id: prev.deviceId } }).catch(() => undefined)
      }
      if (!device.supportsVolume && instanceId !== null) {
        this.deps.report(instanceId, `Spotify device “${device.name}” does not allow volume control: no fades, it plays at its own volume and pauses at the end of the fade-out.`, 'warning')
      }
      this.deps.log.info(`spotify: playing ${link.uri} on "${device.name}"${handover ? ' (took over)' : ''}`)
      const message = `Playing on “${device.name}”.`
      if (device.supportsVolume) {
        if (fadeInMs > 0 || p.volume !== target) await this.ramp(p, p.volume ?? 0, target, fadeInMs, curve, signal)
      }
      return { ok: true, message }
    } catch (err) {
      const message = err instanceof SpotifyError ? err.message : `Spotify: ${(err as Error).message}`
      if (instanceId !== null) this.deps.report(instanceId, message, 'error')
      this.deps.log.warn(`spotify: start failed: ${message}`)
      // The cue it was taking over has already ended: do not leave that music playing on its own.
      if (handover && this.current === prev && prev !== null) await this.pause(prev)
      return { ok: false, error: message }
    }
  }

  private async fadeOut(instanceId: string, ms: number, curve: Curve, signal: AbortSignal): Promise<void> {
    const p = this.current
    if (p === null || p.instanceId !== instanceId) return
    const done = await this.ramp(p, p.volume ?? p.cue.volumePercent, 0, ms, curve, signal)
    if (!done) return // a newer command took over: it decides what plays
    await this.pause(p)
  }

  /** Pause what plays now. `instanceId`: only if it is that instance's (null: the test's); undefined: whatever plays. */
  private async pauseCurrent(instanceId: string | null | undefined): Promise<void> {
    const p = this.current
    if (p === null || (instanceId !== undefined && p.instanceId !== instanceId)) return
    await this.pause(p)
  }

  /** Pause the device, then put its volume back to the cue's level. */
  private async pause(p: Playing): Promise<void> {
    if (this.current === p) this.current = null
    try {
      await this.command({ method: 'PUT', path: '/me/player/pause', query: { device_id: p.deviceId } })
    } catch (err) {
      // Pausing what is already paused is refused with a 403; that is not a problem.
      if (!(err instanceof SpotifyError && err.code === 'forbidden')) {
        const message = `Spotify did not pause: ${(err as Error).message}`
        if (p.instanceId !== null) this.deps.report(p.instanceId, message, 'error')
        this.deps.log.warn(`spotify: ${message}`)
      }
    }
    if (!p.supportsVolume) return
    try {
      await this.command({ method: 'PUT', path: '/me/player/volume', query: { volume_percent: p.cue.volumePercent, device_id: p.deviceId } })
    } catch (err) {
      this.deps.log.warn(`spotify: could not put the volume back to ${p.cue.volumePercent}: ${(err as Error).message}`)
    }
  }
}
