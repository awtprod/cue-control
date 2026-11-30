import { afterEach, expect, it, vi } from 'vitest'
import { PreloadPool } from '../../../src/renderer/output/domLayer'
import { createVideoCue } from '../../../src/shared/defaults'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('releases old images and videos on time while standby keeps changing', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  vi.stubGlobal('window', { setTimeout, clearTimeout })
  const images: Array<{ src: string }> = []
  const videos: Array<{ src: string }> = []
  class WarmImage {
    src = ''
    constructor() { images.push(this) }
    removeAttribute() { this.src = '' }
    decode() { return Promise.resolve() }
  }
  vi.stubGlobal('Image', WarmImage)
  vi.stubGlobal('document', {
    createElement: () => {
      const video = {
        src: '',
        error: null,
        pause: () => undefined,
        load: () => undefined,
        removeAttribute() { this.src = '' },
      }
      videos.push(video)
      return video
    },
  })
  const pool = new PreloadPool()
  const pair = (step: number) => (['image', 'video'] as const).map((kind) => {
    const cueId = `${kind}-${step}`
    return {
      cueId,
      url: cueId,
      cue: createVideoCue('output', { media: { path: cueId, kind, durationMs: null, width: null, height: null } }),
    }
  })

  pool.set(pair(1))
  vi.advanceTimersByTime(1_000)
  pool.set(pair(2))
  vi.advanceTimersByTime(2_000)
  pool.set(pair(3))
  expect(images[0]?.src).toBe('image-1')
  expect(videos[0]?.src).toBe('video-1')
  vi.advanceTimersByTime(1_000)
  expect(images[0]?.src).toBe('')
  expect(videos[0]?.src).toBe('')
  expect(pool.takeImage('image-3', 'image-3')).toBe(images[2])
  expect(pool.takeVideo('video-3', 'video-3')).toBe(videos[2])
  pool.clear()
})
