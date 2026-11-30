// Where an output window sends a video's soundtrack. The rule of audio cues (devices.ts,
// getRunning): the show's audio output device, else the system default when that device will not
// run or is not open in time. The timing is its own, because the picture waits for the answer: the
// device gets one short resume, and the default then has whatever is left of one budget for the
// whole route, since a default that is slow to resume is not one that failed. The picture never
// waits past that budget and never claims a sound it does not have: when nothing runs in time the
// video plays without it and the operator is told (`problem`).

import { deviceKey, type ContextLike, type DeviceContexts } from '../audio/devices'

/** How long the show's device, once open, may take to resume before the system default is tried. */
export const SOUND_RESUME_MS = 500
/**
 * How long a video waits for the show's device before the system default plays its sound instead.
 * A device being opened for the first time waits for its own first resume (devices.ts,
 * RESUME_TIMEOUT_MS), which alone is as long as the whole route budget below: without this, the
 * first video on a device that never starts was muted although the default was running.
 */
export const SOUND_OPEN_MS = 2 * SOUND_RESUME_MS
/**
 * The longest a video waits for its sound route, from the moment it asks. Well under
 * FIRST_FRAME_TIMEOUT_MS (src/shared/mediaTiming.ts), which runs from `play`: a slow audio device
 * must not fail the picture. A video with no output that answers waits all of it, every time: a
 * default that will run late in the budget cannot be told from one that never will.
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
  devices: Pick<DeviceContexts<C>, 'get' | 'ensureRunning'>
  /** The show's audio output device now (null = system default). */
  deviceId(): Promise<string | null>
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
  /** A millisecond clock; only differences are used. */
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export function soundRoute<C extends ContextLike>(deps: SoundRouteDeps<C>): Promise<SoundRoute<C>> {
  const start = deps.now()
  /** What is left of the route budget: no resume is waited for past it. */
  const left = () => Math.max(0, SOUND_ROUTE_MS - (deps.now() - start))
  const timers = new Set<unknown>()
  const never = new Promise<SoundRoute<C>>(() => undefined)
  /** The context the show plays on, once it is open: where the sound stays when nothing runs. */
  let shown: C | null = null
  let decided = false
  /** The answer, from whichever branch gets here first. The others get nothing, and log nothing. */
  const decide = (route: SoundRoute<C>, message?: string, err?: unknown): Promise<SoundRoute<C>> => {
    if (decided) return never
    decided = true
    for (const timer of timers) deps.clearTimeout(timer)
    timers.clear()
    // A timed-out resume can still succeed while the default is opening.
    if (shown?.state === 'running') return Promise.resolve({ ctx: shown, problem: null })
    if (message !== undefined) deps.log('warn', message, err)
    return Promise.resolve(route)
  }
  /** Resolves after `ms`; never once the route is decided. */
  const after = (ms: number) =>
    new Promise<void>((resolve) => {
      if (decided) return
      const timer = deps.setTimeout(() => {
        timers.delete(timer)
        resolve()
      }, ms)
      timers.add(timer)
    })
  const deviceId = Promise.resolve().then(() => deps.deviceId())
  /** Routed anyway when there is a context: it is still being resumed, and the sound is back the moment it runs. */
  const nothing = () =>
    decide(
      { ctx: shown, problem: NO_SOUND_OUTPUT },
      shown === null ? `no audio output for video sound within ${SOUND_ROUTE_MS} ms; playing muted` : 'no audio output is running for video sound',
    )
  let asked: Promise<{ ctx: C; running: boolean }> | null = null
  /** The system default, asked to resume once per route whichever branches want it, for what is left of the budget. */
  const systemDefault = () =>
    (asked ??= (async () => {
      const { ctx } = await deps.devices.get(null)
      return { ctx, running: !decided && (await deps.devices.ensureRunning(ctx, left())) }
    })())
  const find = async (): Promise<SoundRoute<C>> => {
    const r = await deps.devices.get(await deviceId)
    if (decided) return never
    shown = r.ctx
    // The show's own device comes first, for one short resume. (None when the show plays on the default.)
    if (r.deviceKey !== '') {
      if (await deps.devices.ensureRunning(r.ctx, Math.min(SOUND_RESUME_MS, left()))) return decide({ ctx: r.ctx, problem: null })
      if (decided) return never
    }
    const d = await systemDefault()
    if (!d.running) return nothing()
    return decide({ ctx: d.ctx, problem: null }, r.deviceKey === '' ? undefined : `audio output ${r.deviceKey} is not running; playing on the system default`)
  }
  /** The show's device is taking too long (still opening): the system default, when it runs. Never an answer otherwise. */
  const standIn = async (): Promise<SoundRoute<C>> => {
    try {
      if (deviceKey(await deviceId) === '') return never
      await after(SOUND_OPEN_MS)
      const d = await systemDefault()
      if (!d.running) return never
      return decide({ ctx: d.ctx, problem: null }, `the show's audio output was not ready within ${SOUND_OPEN_MS} ms; this video's sound plays on the system default`)
    } catch {
      return never // `find` or the route budget decides
    }
  }
  return Promise.race([
    find().catch((err: unknown) => decide({ ctx: null, problem: NO_SOUND_OUTPUT }, 'Web Audio is unavailable; videos play muted', err)),
    standIn(),
    after(SOUND_ROUTE_MS).then(nothing),
  ])
}
