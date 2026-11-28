// One layer of an output window in the DOM: a <video> or <img> inside a positioned box.
// - Opacity (cue opacity x envelope) runs as a Web Animation on the compositor; no JS loop.
// - The video's sound goes through Web Audio (MediaElementAudioSourceNode -> envelope gain ->
//   volume gain), so it follows volumeDb and the same fades on the audio thread.
// - The box stays fully transparent until the first frame is presented (requestVideoFrameCallback
//   for video, decode() then two animation frames for images): a layer never flashes black.
// - Trim and loop-within-trim are watched per presented frame (requestVideoFrameCallback metadata).

import type { VideoCue } from '../../shared/schema'
import { dbToGain, durationMs, finalLevel, levelAt, regionEndMs, samplePoints, startOffsetSec, type Segment } from '../audio/envelope'
import { GainEnvelope } from '../audio/gainEnvelope'
import type { LayerFactory, LayerHooks, LayerView, PlayCommand } from './stack'

/** Loading a file or showing its first frame may take at most this long before the cue fails. */
export const FIRST_FRAME_TIMEOUT_MS = 10_000
/** How long a cue that left the standby list stays warm. */
const PRELOAD_GRACE_MS = 3_000

export interface DomLayerEnv {
  container: HTMLElement
  /** The window's AudioContext, or null when Web Audio is unavailable (the video then plays muted). */
  audio(): AudioContext | null
  pool: PreloadPool
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
}

function describeMediaError(err: MediaError | null): string {
  switch (err?.code) {
    case MediaError.MEDIA_ERR_ABORTED:
      return 'Media loading was aborted'
    case MediaError.MEDIA_ERR_NETWORK:
      return 'Media file could not be read'
    case MediaError.MEDIA_ERR_DECODE:
      return 'Media file could not be decoded'
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      return 'Media file not found or format not supported'
    default:
      return 'Media file could not be played'
  }
}

export function newVideoElement(url: string): HTMLVideoElement {
  const v = document.createElement('video')
  v.crossOrigin = 'anonymous' // required to route its sound through Web Audio
  v.preload = 'auto'
  v.playsInline = true
  v.disablePictureInPicture = true
  v.disableRemotePlayback = true
  v.controls = false
  v.src = url
  return v
}

export function releaseElement(el: HTMLMediaElement): void {
  el.pause()
  el.removeAttribute('src')
  el.load() // drops the decoder and buffers
}

/** Standby cues warmed ahead of GO: a loaded <video> (seeked to its in point) or a decoded image. */
export class PreloadPool {
  private videos = new Map<string, { url: string; el: HTMLVideoElement }>()
  private images = new Map<string, { url: string; img: HTMLImageElement }>()
  private keepV = new Set<string>()
  private keepI = new Set<string>()
  private sweep: number | null = null

  /** Keep exactly these cues warm. */
  set(items: ReadonlyArray<{ cueId: string; url: string; cue: VideoCue }>): void {
    const keepV = new Set<string>()
    const keepI = new Set<string>()
    for (const { cueId, url, cue } of items.slice(0, 16)) {
      if (cue.media?.kind === 'image') {
        keepI.add(cueId)
        if (this.images.get(cueId)?.url === url) continue
        const img = new Image()
        img.decoding = 'async'
        img.src = url
        img.decode().catch(() => undefined /* reported when the cue plays */)
        this.images.set(cueId, { url, img })
      } else {
        keepV.add(cueId)
        if (this.videos.get(cueId)?.url === url) continue
        const old = this.videos.get(cueId)
        if (old) releaseElement(old.el)
        const el = newVideoElement(url)
        el.currentTime = cue.inMs / 1000
        this.videos.set(cueId, { url, el })
      }
    }
    this.keepV = keepV
    this.keepI = keepI
    // GO sends the next step's preload just before the play of the cue it fires: release what left
    // the standby list after a grace period, so that play adopts its warm element first.
    if (this.sweep !== null) window.clearTimeout(this.sweep)
    this.sweep = window.setTimeout(() => {
      this.sweep = null
      this.release()
    }, PRELOAD_GRACE_MS)
  }

  private release(): void {
    for (const [id, v] of this.videos) {
      if (this.keepV.has(id)) continue
      releaseElement(v.el)
      this.videos.delete(id)
    }
    for (const [id, i] of this.images) {
      if (this.keepI.has(id)) continue
      i.img.removeAttribute('src')
      this.images.delete(id)
    }
  }

  takeVideo(cueId: string, url: string): HTMLVideoElement | null {
    const v = this.videos.get(cueId)
    if (!v || v.url !== url || v.el.error) return null
    this.videos.delete(cueId)
    return v.el
  }

  takeImage(cueId: string, url: string): HTMLImageElement | null {
    const i = this.images.get(cueId)
    if (!i || i.url !== url) return null
    this.images.delete(cueId)
    return i.img
  }

  clear(): void {
    if (this.sweep !== null) window.clearTimeout(this.sweep)
    this.sweep = null
    this.keepV = new Set()
    this.keepI = new Set()
    this.release()
  }
}

type VideoFrameMeta = { mediaTime: number; presentedFrames: number }

class DomLayer implements LayerView {
  private readonly box: HTMLDivElement
  private readonly cue: VideoCue
  private video: HTMLVideoElement | null = null
  private image: HTMLImageElement | null = null
  private anim: Animation | null = null
  private seg: Segment = { kind: 'hold', level: 0 }
  private staticLevel = 0
  private fadeToken = 0
  private disposed = false
  private presented = false
  private frozen = false
  private rvfc: number | null = null
  private readonly timers = new Set<number>()
  private source: MediaElementAudioSourceNode | null = null
  private gains: GainNode[] = []
  private sound: GainEnvelope | null = null
  private readonly listeners: Array<() => void> = []

  constructor(
    private readonly cmd: PlayCommand,
    private readonly hooks: LayerHooks,
    private readonly env: DomLayerEnv,
  ) {
    if (cmd.cue.type !== 'video') throw new Error('An output window only plays video cues')
    this.cue = cmd.cue
    this.box = document.createElement('div')
    this.box.className = `layer${this.cue.layer === 0 ? ' base' : ''} fit-${this.cue.fit}`
    this.box.dataset['instanceId'] = cmd.instanceId
    this.box.style.opacity = '0'
  }

  start(): void {
    const url = this.cmd.url as string
    const isImage = this.cue.media?.kind === 'image'
    this.after(FIRST_FRAME_TIMEOUT_MS, () => {
      if (!this.presented) this.fail(isImage ? 'Image could not be shown in time' : 'Video did not show a frame in time')
    })
    if (isImage) this.startImage(url)
    else this.startVideo(url)
  }

  private startImage(url: string): void {
    const img = this.env.pool.takeImage(this.cue.id, url) ?? Object.assign(new Image(), { decoding: 'async' as const, src: url })
    this.image = img
    img.decode().then(
      () => {
        if (this.disposed) return
        this.box.append(img)
        this.env.container.append(this.box)
        // Two frames: the first paints the decoded image, the second runs after it was presented.
        requestAnimationFrame(() => requestAnimationFrame(() => this.onPresented(null)))
      },
      () => this.fail('Image file not found or format not supported'),
    )
  }

  private startVideo(url: string): void {
    const v = this.env.pool.takeVideo(this.cue.id, url) ?? newVideoElement(url)
    this.video = v
    const cue = this.cue
    const untrimmedLoop = cue.loop && cue.inMs === 0 && cue.outMs === null
    v.loop = untrimmedLoop
    this.on(v, 'error', () => this.fail(describeMediaError(v.error)))
    this.on(v, 'ended', () => {
      if (!this.disposed) this.hooks.ended()
    })
    this.routeSound(v)
    this.box.append(v)
    this.env.container.append(this.box)

    const go = () => {
      if (this.disposed) return
      const mediaMs = Number.isFinite(v.duration) ? v.duration * 1000 : (cue.media?.durationMs ?? null)
      const offset = startOffsetSec({ inMs: cue.inMs, outMs: cue.outMs, loop: cue.loop, lateMs: this.cmd.lateByMs, mediaMs })
      if (Math.abs(v.currentTime - offset) > 0.03) v.currentTime = offset
      this.watchFrames()
      v.play().catch((err: unknown) => {
        if (!this.disposed) this.fail(`Video could not start: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    if (v.readyState >= HTMLMediaElement.HAVE_METADATA) go()
    else this.on(v, 'loadedmetadata', go, true)
  }

  /** Each presented frame: the first one makes the layer visible; later ones enforce the trim. */
  private watchFrames(): void {
    const v = this.video
    if (!v) return
    const cue = this.cue
    const onFrame = (_now: number, meta: VideoFrameMeta) => {
      this.rvfc = null
      if (this.disposed) return
      if (!this.presented) this.onPresented(Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : null)
      const mediaMs = Number.isFinite(v.duration) ? v.duration * 1000 : null
      const end = cue.outMs === null ? null : regionEndMs(cue.inMs, cue.outMs, mediaMs)
      if (end !== null && meta.mediaTime * 1000 >= end - 20) {
        if (cue.loop && end > cue.inMs) v.currentTime = cue.inMs / 1000
        else {
          v.pause() // stays on this frame
          this.hooks.ended()
          return
        }
      }
      this.rvfc = v.requestVideoFrameCallback(onFrame)
    }
    this.rvfc = v.requestVideoFrameCallback(onFrame)
  }

  private routeSound(v: HTMLVideoElement): void {
    const ctx = this.env.audio()
    const volume = dbToGain(this.cue.volumeDb)
    if (ctx === null) {
      v.muted = true
      return
    }
    try {
      this.source = ctx.createMediaElementSource(v)
      const envGain = ctx.createGain()
      const vol = ctx.createGain()
      vol.gain.value = volume
      this.source.connect(envGain).connect(vol).connect(ctx.destination)
      this.gains = [envGain, vol]
      this.sound = new GainEnvelope(envGain.gain, () => ctx.currentTime)
    } catch (err) {
      this.env.log('warn', `video sound for ${this.cmd.instanceId} cannot be routed; playing muted`, err)
      v.muted = true
    }
  }

  private onPresented(durationMs: number | null): void {
    if (this.disposed || this.presented) return
    this.presented = true
    this.box.dataset['presented'] = '1'
    this.hooks.presented(durationMs)
  }

  fade(seg: Segment, done: () => void): void {
    if (this.disposed) return
    const token = ++this.fadeToken
    this.stopAnimation()
    this.sound?.run(seg)
    this.seg = seg
    const d = durationMs(seg)
    const opacity = this.cue.opacity
    if (d <= 0) {
      this.staticLevel = finalLevel(seg)
      this.box.style.opacity = String(this.staticLevel * opacity)
      queueMicrotask(() => {
        if (token === this.fadeToken && !this.disposed) done()
      })
      return
    }
    const keyframes = samplePoints(seg).map((p) => ({ opacity: p.v * opacity, offset: p.t / d }))
    this.box.style.opacity = String((keyframes[0]?.opacity ?? 0).toFixed(4))
    const anim = this.box.animate(keyframes, { duration: d, easing: 'linear', fill: 'forwards' })
    this.anim = anim
    anim.onfinish = () => {
      if (this.anim !== anim || this.disposed) return
      this.staticLevel = finalLevel(seg)
      this.box.style.opacity = String(this.staticLevel * opacity)
      this.seg = { kind: 'hold', level: this.staticLevel }
      anim.cancel()
      this.anim = null
      if (token === this.fadeToken) done()
    }
  }

  level(): number {
    if (this.anim === null) return this.seg.kind === 'hold' ? this.seg.level : this.staticLevel
    const t = this.anim.currentTime
    const ms = typeof t === 'number' ? t : 0
    return levelAt(this.seg, ms)
  }

  hold(): void {
    if (this.disposed) return
    const level = this.level()
    this.fadeToken++
    this.stopAnimation()
    this.staticLevel = level
    this.seg = { kind: 'hold', level }
    this.box.style.opacity = String(level * this.cue.opacity)
    this.sound?.hold()
  }

  setFrozen(frozen: boolean): void {
    this.frozen = frozen
    this.box.dataset['frozen'] = frozen ? '1' : '0'
  }

  setOrder(z: number): void {
    this.box.style.zIndex = String(z)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.fadeToken++
    this.stopAnimation()
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    for (const off of this.listeners) off()
    this.listeners.length = 0
    if (this.video) {
      if (this.rvfc !== null) this.video.cancelVideoFrameCallback(this.rvfc)
      releaseElement(this.video)
    }
    if (this.image) this.image.removeAttribute('src')
    this.source?.disconnect()
    for (const g of this.gains) g.disconnect()
    this.source = null
    this.gains = []
    this.sound = null
    this.box.remove()
    this.video = null
    this.image = null
  }

  private stopAnimation(): void {
    if (this.anim) {
      this.anim.onfinish = null
      this.anim.cancel()
      this.anim = null
    }
  }

  private fail(message: string): void {
    if (this.disposed) return
    this.hooks.error(message)
  }

  private after(ms: number, fn: () => void): void {
    const t = window.setTimeout(() => {
      this.timers.delete(t)
      fn()
    }, ms)
    this.timers.add(t)
  }

  private on(target: EventTarget, type: string, fn: () => void, once = false): void {
    target.addEventListener(type, fn, { once })
    this.listeners.push(() => target.removeEventListener(type, fn))
  }

  get isFrozen(): boolean {
    return this.frozen
  }
}

export function createDomLayerFactory(env: DomLayerEnv): LayerFactory {
  return (cmd, hooks) => new DomLayer(cmd, hooks, env)
}
