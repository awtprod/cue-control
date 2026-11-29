// Where an output window sends a video's soundtrack. The same rule as audio cues (devices.ts): the
// show's audio output device, else the system default when that device will not run. The picture
// never waits long for sound and never claims a sound it does not have: when nothing runs in time
// the video plays without it and the operator is told (`problem`).

import type { ContextLike, DeviceContexts } from '../audio/devices'

/** How long each context may take to resume before the next one is tried. */
export const SOUND_RESUME_MS = 500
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
  const find = async (): Promise<SoundRoute<C>> => {
    const r = await deps.devices.getRunning(await deps.deviceId(), SOUND_RESUME_MS)
    if (r.running) return { ctx: r.ctx, problem: null }
    // Routed anyway: the context is still being resumed, and the sound is back the moment it runs.
    deps.log('warn', 'no audio output is running for video sound')
    return { ctx: r.ctx, problem: NO_SOUND_OUTPUT }
  }
  let timer: unknown = null
  const late = new Promise<SoundRoute<C>>((resolve) => {
    timer = deps.setTimeout(() => {
      deps.log('warn', `no audio output for video sound within ${SOUND_ROUTE_MS} ms; playing muted`)
      resolve({ ctx: null, problem: NO_SOUND_OUTPUT })
    }, SOUND_ROUTE_MS)
  })
  try {
    return await Promise.race([find(), late])
  } catch (err) {
    deps.log('warn', 'Web Audio is unavailable; videos play muted', err)
    return { ctx: null, problem: NO_SOUND_OUTPUT }
  } finally {
    deps.clearTimeout(timer)
  }
}
