// Read the duration (and picture size) of a media file with the browser's own decoders, so a file
// is described by the same code that will play it. Bounded; every element is released afterwards.

import type { MediaKind } from '../../shared/schema'

export const PROBE_ELEMENT_TIMEOUT_MS = 6_000

export interface Probed {
  durationMs: number | null
  width: number | null
  height: number | null
  error: string | null
}

const dim = (n: number) => (Number.isInteger(n) && n > 0 && n <= 100_000 ? n : null)

export function probeMedia(url: string, kind: MediaKind): Promise<Probed> {
  return kind === 'image' ? probeImage(url) : probeTimed(url, kind)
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

function probeTimed(url: string, kind: 'audio' | 'video'): Promise<Probed> {
  const el = document.createElement(kind === 'video' ? 'video' : 'audio')
  el.preload = 'metadata'
  el.muted = true
  return new Promise<Probed>((resolve) => {
    let done = false
    const finish = (r: Probed) => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      el.removeEventListener('loadedmetadata', onMeta)
      el.removeEventListener('error', onError)
      el.removeAttribute('src')
      el.load()
      resolve(r)
    }
    const onMeta = () => {
      const d = el.duration
      const v = el instanceof HTMLVideoElement ? el : null
      finish({
        durationMs: Number.isFinite(d) && d >= 0 ? Math.round(d * 1000) : null,
        width: v ? dim(v.videoWidth) : null,
        height: v ? dim(v.videoHeight) : null,
        error: null,
      })
    }
    const onError = () => finish({ durationMs: null, width: null, height: null, error: `not a playable ${kind} file` })
    const timer = window.setTimeout(() => finish({ durationMs: null, width: null, height: null, error: 'timed out' }), PROBE_ELEMENT_TIMEOUT_MS)
    el.addEventListener('loadedmetadata', onMeta)
    el.addEventListener('error', onError)
    el.src = url
  })
}
