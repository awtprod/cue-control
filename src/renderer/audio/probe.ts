// Read the duration (and picture size) of a media file with the browser's own decoders, so a file
// is described by the same code that will play it. Bounded; every element is released afterwards.
//
// Some containers do not carry their length in the header (Ogg, some MP3 and WebM files): the
// element then reports `Infinity` or `NaN` at `loadedmetadata`, and the length is only known once
// the end of the file has been read. For those we use the standard technique: seek far past the
// end, wait for `durationchange` (or the seek to finish) and read `duration` then. A length that
// still cannot be read is reported as null, never guessed.

import type { MediaKind } from '../../shared/schema'

/** One probe in this window. Shorter than one attempt on main's side (PROBE_ATTEMPT_MS, 8 s). */
export const PROBE_ELEMENT_TIMEOUT_MS = 7_000
/** Seek target that every browser clamps to the end of the media. */
const FAR_PAST_THE_END_S = 1e101

export interface Probed {
  durationMs: number | null
  width: number | null
  height: number | null
  error: string | null
}

/** The slice of HTMLMediaElement a probe uses (a fake in unit tests). */
export interface ProbeElement {
  preload: string
  muted: boolean
  src: string
  readonly duration: number
  currentTime: number
  readonly videoWidth?: number
  readonly videoHeight?: number
  addEventListener(type: string, fn: () => void): void
  removeEventListener(type: string, fn: () => void): void
  removeAttribute(name: string): void
  load(): void
}

export interface ProbeDeps {
  createElement(kind: 'audio' | 'video'): ProbeElement
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  timeoutMs: number
}

const browserDeps = (): ProbeDeps => ({
  createElement: (kind) => document.createElement(kind),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (h) => window.clearTimeout(h as number),
  timeoutMs: PROBE_ELEMENT_TIMEOUT_MS,
})

const dim = (n: number | undefined) => (n !== undefined && Number.isInteger(n) && n > 0 && n <= 100_000 ? n : null)
const usable = (d: number) => Number.isFinite(d) && d > 0

export function probeMedia(url: string, kind: MediaKind): Promise<Probed> {
  return kind === 'image' ? probeImage(url) : probeTimed(url, kind, browserDeps())
}

function probeImage(url: string): Promise<Probed> {
  const img = new Image()
  img.decoding = 'async'
  let timer = 0
  const timeout = new Promise<Probed>((resolve) => {
    timer = window.setTimeout(() => resolve({ durationMs: null, width: null, height: null, error: 'timed out' }), PROBE_ELEMENT_TIMEOUT_MS)
  })
  img.src = url
  const decoded = img.decode().then(
    (): Probed => ({ durationMs: null, width: dim(img.naturalWidth), height: dim(img.naturalHeight), error: null }),
    (): Probed => ({ durationMs: null, width: null, height: null, error: 'not a readable image' }),
  )
  return Promise.race([decoded, timeout]).finally(() => {
    window.clearTimeout(timer)
    img.removeAttribute('src')
  })
}

export function probeTimed(url: string, kind: 'audio' | 'video', deps: ProbeDeps): Promise<Probed> {
  const el = deps.createElement(kind)
  el.preload = 'metadata'
  el.muted = true
  return new Promise<Probed>((resolve) => {
    let done = false
    let seeking = false
    let width: number | null = null
    let height: number | null = null
    const listeners: Array<[string, () => void]> = []
    const on = (type: string, fn: () => void) => {
      el.addEventListener(type, fn)
      listeners.push([type, fn])
    }
    const finish = (r: Probed) => {
      if (done) return
      done = true
      deps.clearTimeout(timer)
      for (const [type, fn] of listeners) el.removeEventListener(type, fn)
      el.removeAttribute('src')
      el.load()
      resolve(r)
    }
    const found = () => finish({ durationMs: Math.round(el.duration * 1000), width, height, error: null })
    on('loadedmetadata', () => {
      width = dim(el.videoWidth)
      height = dim(el.videoHeight)
      if (usable(el.duration)) {
        found()
        return
      }
      // Length not in the header: read it from the end of the file.
      seeking = true
      el.currentTime = FAR_PAST_THE_END_S
    })
    on('durationchange', () => {
      if (seeking && usable(el.duration)) found()
    })
    on('seeked', () => {
      if (!seeking) return
      if (usable(el.duration)) found()
      else finish({ durationMs: null, width, height, error: 'the file does not say how long it is' })
    })
    on('error', () => finish({ durationMs: null, width: null, height: null, error: `not a playable ${kind} file` }))
    const timer = deps.setTimeout(
      () => finish({ durationMs: null, width, height, error: seeking ? 'timed out reading the length from the end of the file' : 'timed out' }),
      deps.timeoutMs,
    )
    el.src = url
  })
}
