// Where an output window sends a video's soundtrack. The same rule as audio cues (devices.ts): the
// show's audio output device, else the system default when that device will not run or is not open
// in time. The picture never waits long for sound and never claims a sound it does not have: when
// nothing runs in time the video plays without it and the operator is told (`problem`).

import { deviceKey, type ContextLike, type DeviceContexts } from '../audio/devices'

/** How long each context may take to resume before the next one is tried. */
export const SOUND_RESUME_MS = 500
/**
 * How long a video waits for the show's device before the system default plays its sound instead.
 * A device being opened for the first time waits for its own first resume (devices.ts,
 * RESUME_TIMEOUT_MS), which alone is as long as the whole route budget below: without this, the
 * first video on a device that never starts was muted although the default was running.
 */
export const SOUND_OPEN_MS = 2 * SOUND_RESUME_MS
/**
 * The longest a video waits for its sound route. Well under FIRST_FRAME_TIMEOUT_MS
 * (src/shared/mediaTiming.ts), which runs from `play`: a slow audio device must not fail the picture.
 */
export const SOUND_ROUTE_MS = 2_000

export const NO_SOUND_OUTPUT = 'No working audio output: the video is playing without sound'

export interface SoundRoute<C> {
  /** The context to route the soundtrack through; null when there is none (the video is muted). */
  ctx: C | null
  /** What to tell the operator when the soundtrack is not audible; null when it has a running output. */
  problem: string | null
}

export interface SoundRouteDeps<C extends ContextLike> {
  devices: Pick<DeviceContexts<C>, 'getRunning'>
  /** The show's audio output device now (null = system default). */
  deviceId(): Promise<string | null>
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export async function soundRoute<C extends ContextLike>(deps: SoundRouteDeps<C>): Promise<SoundRoute<C>> {
  const timers = new Set<unknown>()
  let settled = false
  /** Resolves after `ms`; never once the route is decided. */
  const after = (ms: number) =>
    new Promise<void>((resolve) => {
      if (settled) return
      const timer = deps.setTimeout(() => {
        timers.delete(timer)
        resolve()
      }, ms)
      timers.add(timer)
    })
  const never = new Promise<SoundRoute<C>>(() => undefined)
  const deviceId = Promise.resolve().then(() => deps.deviceId())
  const find = async (): Promise<SoundRoute<C>> => {
    const r = await deps.devices.getRunning(await deviceId, SOUND_RESUME_MS)
    if (r.running) return { ctx: r.ctx, problem: null }
    // Routed anyway: the context is still being resumed, and the sound is back the moment it runs.
    if (!settled) deps.log('warn', 'no audio output is running for video sound')
    return { ctx: r.ctx, problem: NO_SOUND_OUTPUT }
  }
  /** The show's device is taking too long (still opening): the system default, when it runs. Never an answer otherwise. */
  const onDefault = async (): Promise<SoundRoute<C>> => {
    if (deviceKey(await deviceId) === '') return never
    await after(SOUND_OPEN_MS)
    try {
      const d = await deps.devices.getRunning(null, SOUND_ROUTE_MS - SOUND_OPEN_MS)
      if (settled || !d.running) return never
      deps.log('warn', `the show's audio output was not ready within ${SOUND_OPEN_MS} ms; this video's sound plays on the system default`)
      return { ctx: d.ctx, problem: null }
    } catch {
      return never // `find` or the route budget decides
    }
  }
  const late = after(SOUND_ROUTE_MS).then((): SoundRoute<C> => {
    deps.log('warn', `no audio output for video sound within ${SOUND_ROUTE_MS} ms; playing muted`)
    return { ctx: null, problem: NO_SOUND_OUTPUT }
  })
  try {
    return await Promise.race([find(), onDefault(), late])
  } catch (err) {
    deps.log('warn', 'Web Audio is unavailable; videos play muted', err)
    return { ctx: null, problem: NO_SOUND_OUTPUT }
  } finally {
    settled = true
    for (const timer of timers) deps.clearTimeout(timer)
    timers.clear()
  }
}
