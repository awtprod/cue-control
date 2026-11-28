// The audio player (DESIGN.md 2): Web Audio, every fade scheduled on the audio thread.
//
// Per instance: source -> envelope gain (fades) -> volume gain (volumeDb) -> stereo panner
// [-> analyser, test hooks only] -> the AudioContext of its output device.
//
// Buffered vs streamed. Files whose probed length is at most BUFFER_MAX_MS are fetched and decoded
// to an AudioBuffer: GO starts them sample-accurately within a few milliseconds and loops are
// seamless. Longer files, and files whose length was never probed, are streamed through an
// <audio> element (MediaElementAudioSourceNode), so hours of music cost a few MB, not GB of PCM
// (one minute of 48 kHz stereo float PCM is ~23 MB). Trim/loop of a streamed file is enforced by
// a bounded timer against the element clock (a few ms of accuracy, seamless enough for long beds).
//
// Devices: one AudioContext per output device (setSinkId). An unknown or failing device falls back
// to the system default and logs; it never fails the cue.

import type { MediaEvent } from '../../shared/engine'
import type { PreloadItem, RendererMediaCommand } from '../../shared/ipc'
import type { AudioCue, Curve } from '../../shared/schema'
import { dbToGain, fadeIn, fadeOut, lateOffsetMs, regionEndMs, startOffsetSec } from './envelope'
import { GainEnvelope } from './gainEnvelope'

export const BUFFER_MAX_MS = 60_000
const LOAD_TIMEOUT_MS = 15_000
const SINK_TIMEOUT_MS = 5_000
const DECLICK_S = 0.005
const MAX_PRELOADS = 32
/** How long a cue that left the standby list stays warm (GO's play adopts it in the meantime). */
const PRELOAD_GRACE_MS = 3_000

type PlayCommand = Extract<RendererMediaCommand, { kind: 'play' }>
type Log = (level: 'info' | 'warn' | 'error', message: string, err?: unknown) => void

interface SinkContext extends AudioContext {
  setSinkId?: (id: string) => Promise<void>
  sinkId?: string
}

export interface AudioPlayerOptions {
  emit(e: MediaEvent): void
  log: Log
  /** Insert an AnalyserNode per instance so tests can measure the real output level. */
  analysers: boolean
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    p.then(
      (v) => (window.clearTimeout(t), resolve(v)),
      (e: unknown) => (window.clearTimeout(t), reject(e instanceof Error ? e : new Error(String(e)))),
    )
  })
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function shouldBuffer(cue: AudioCue): boolean {
  const ms = cue.media?.durationMs ?? null
  return ms !== null && ms <= BUFFER_MAX_MS
}

function deviceKey(id: string | null): string {
  return id === null || id === '' || id === 'default' ? '' : id
}

class Voice {
  state: 'starting' | 'playing' | 'done' = 'starting'
  /** A stop or fade-out arrived before the voice was playing. */
  cancelled = false
  ctx: SinkContext | null = null
  env: GainEnvelope | null = null
  nodes: AudioNode[] = []
  buffer: AudioBufferSourceNode | null = null
  element: HTMLAudioElement | null = null
  analyser: AnalyserNode | null = null
  mode: 'buffer' | 'stream' | null = null
  timers = new Set<number>()
  listeners: Array<() => void> = []
  bufferUrl: string | null = null
  receivedAt = performance.timeOrigin + performance.now()
  startedAt: number | null = null
  constructor(
    readonly id: string,
    readonly cmd: PlayCommand,
  ) {}
  get cue(): AudioCue {
    return this.cmd.cue as AudioCue
  }
}

interface BufferEntry {
  promise: Promise<AudioBuffer>
  holders: Set<string>
}

export class AudioPlayer {
  private readonly contexts = new Map<string, Promise<AudioContext>>()
  private readonly failedSinks = new Set<string>()
  private readonly voices = new Map<string, Voice>()
  private readonly buffers = new Map<string, BufferEntry>()
  private readonly streams = new Map<string, { url: string; el: HTMLAudioElement }>()
  private disposed = false
  private wantedHolders = new Set<string>()
  private wantedStreams = new Set<string>()
  private preloadSweep: number | null = null

  constructor(private readonly opts: AudioPlayerOptions) {
    navigator.mediaDevices?.addEventListener('devicechange', this.onDeviceChange)
    // Warm the default device so the first GO does not pay for it.
    this.contextFor(null).catch((err: unknown) => this.opts.log('error', 'the default audio device would not start', err))
  }

  handle(cmd: RendererMediaCommand): void {
    if (this.disposed) return
    switch (cmd.kind) {
      case 'play':
        this.play(cmd)
        return
      case 'fade-out':
        this.fadeOut(cmd.instanceId, cmd.fadeOutMs, cmd.curve)
        return
      case 'stop':
        this.stop(cmd.instanceId)
        return
      case 'stop-all':
        for (const v of [...this.voices.values()]) this.release(v)
        return
      case 'preload':
        this.preload(cmd.items)
        return
    }
  }

  // ------------------------------------------------------------------ play

  private play(cmd: PlayCommand): void {
    if (this.voices.has(cmd.instanceId)) {
      this.opts.log('warn', `play for ${cmd.instanceId} which is already playing; ignored`)
      return
    }
    if (cmd.cue.type !== 'audio' || cmd.url === null) {
      this.opts.emit({ kind: 'error', instanceId: cmd.instanceId, message: cmd.url === null ? 'Media file cannot be played' : 'Not an audio cue' })
      return
    }
    const voice = new Voice(cmd.instanceId, cmd)
    this.voices.set(voice.id, voice)
    this.start(voice, cmd.url).catch((err: unknown) => this.finish(voice, { kind: 'error', instanceId: voice.id, message: message(err) }))
  }

  private async start(voice: Voice, url: string): Promise<void> {
    const cue = voice.cue
    const ctx = await this.contextFor(cue.outputDeviceId)
    if (this.abandoned(voice)) return
    voice.ctx = ctx
    const env = ctx.createGain()
    const vol = ctx.createGain()
    vol.gain.value = dbToGain(cue.volumeDb)
    const pan = ctx.createStereoPanner()
    pan.pan.value = Math.max(-1, Math.min(1, cue.pan))
    env.connect(vol).connect(pan)
    let tail: AudioNode = pan
    if (this.opts.analysers) {
      voice.analyser = ctx.createAnalyser()
      voice.analyser.fftSize = 2048
      tail.connect(voice.analyser)
      tail = voice.analyser
    }
    tail.connect(ctx.destination)
    voice.nodes = [env, vol, pan, ...(voice.analyser ? [voice.analyser] : [])]
    voice.env = new GainEnvelope(env.gain, () => ctx.currentTime)

    const cached = this.buffers.has(url)
    if (cached || shouldBuffer(cue)) await this.startBuffered(voice, ctx, env, url)
    else await this.startStreamed(voice, ctx, env, url)
  }

  private async startBuffered(voice: Voice, ctx: AudioContext, env: GainNode, url: string): Promise<void> {
    voice.mode = 'buffer'
    voice.bufferUrl = url
    const buffer = await withTimeout(this.bufferFor(url, voice.id), LOAD_TIMEOUT_MS, 'Loading the audio file')
    if (this.abandoned(voice)) return
    const cue = voice.cue
    const mediaMs = buffer.duration * 1000
    const end = regionEndMs(cue.inMs, cue.outMs, mediaMs) ?? mediaMs
    const offset = startOffsetSec({ inMs: cue.inMs, outMs: cue.outMs, loop: cue.loop, lateMs: voice.cmd.lateByMs, mediaMs })
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(env)
    voice.buffer = src
    const looping = cue.loop && end > cue.inMs
    if (looping) {
      src.loop = true
      src.loopStart = cue.inMs / 1000
      src.loopEnd = end / 1000
    }
    src.onended = () => {
      if (voice.state === 'playing') this.finish(voice, { kind: 'ended', instanceId: voice.id })
    }
    const when = ctx.currentTime
    if (looping) src.start(when, offset)
    else src.start(when, offset, Math.max(0, end / 1000 - offset))
    this.playing(voice, Math.round(mediaMs))
  }

  private async startStreamed(voice: Voice, ctx: AudioContext, env: GainNode, url: string): Promise<void> {
    voice.mode = 'stream'
    const cue = voice.cue
    const warm = this.streams.get(cue.id)
    let el: HTMLAudioElement
    if (warm && warm.url === url && !warm.el.error) {
      this.streams.delete(cue.id)
      el = warm.el
    } else {
      el = newAudioElement(url)
    }
    voice.element = el
    const failed = new Promise<never>((_, reject) => {
      const onError = () => reject(new Error(describeMediaError(el.error)))
      el.addEventListener('error', onError)
      voice.listeners.push(() => el.removeEventListener('error', onError))
    })
    failed.catch(() => undefined) // handled through the race below or the error listener after start
    if (el.readyState < HTMLMediaElement.HAVE_METADATA) {
      await withTimeout(Promise.race([once(el, 'loadedmetadata', voice), failed]), LOAD_TIMEOUT_MS, 'Loading the audio file')
    }
    if (this.abandoned(voice)) return
    const mediaMs = Number.isFinite(el.duration) ? el.duration * 1000 : (cue.media?.durationMs ?? null)
    const offset = startOffsetSec({ inMs: cue.inMs, outMs: cue.outMs, loop: cue.loop, lateMs: voice.cmd.lateByMs, mediaMs })
    if (Math.abs(el.currentTime - offset) > 0.02) el.currentTime = offset
    el.loop = cue.loop && cue.inMs === 0 && cue.outMs === null
    const node = ctx.createMediaElementSource(el)
    node.connect(env)
    voice.nodes.unshift(node)
    await withTimeout(Promise.race([el.play(), failed]), LOAD_TIMEOUT_MS, 'Starting the audio file')
    if (this.abandoned(voice)) return
    const onError = () => this.finish(voice, { kind: 'error', instanceId: voice.id, message: describeMediaError(el.error) })
    const onEnded = () => {
      if (voice.state === 'playing') this.finish(voice, { kind: 'ended', instanceId: voice.id })
    }
    el.addEventListener('error', onError)
    el.addEventListener('ended', onEnded)
    voice.listeners.push(
      () => el.removeEventListener('error', onError),
      () => el.removeEventListener('ended', onEnded),
    )
    this.playing(voice, mediaMs === null ? null : Math.round(mediaMs))
    this.watchRegion(voice, el)
  }

  /** Stop or loop a streamed file at its out point (and loop a trimmed region). */
  private watchRegion(voice: Voice, el: HTMLAudioElement): void {
    const cue = voice.cue
    if (cue.outMs === null && !(cue.loop && cue.inMs > 0)) return
    const check = () => {
      if (voice.state !== 'playing') return
      const mediaMs = Number.isFinite(el.duration) ? el.duration * 1000 : null
      const end = regionEndMs(cue.inMs, cue.outMs, mediaMs)
      if (end === null) return // loop of [in, end of file]: the 'ended' event restarts it below
      const left = end - el.currentTime * 1000
      if (left <= 12) {
        if (cue.loop) el.currentTime = cue.inMs / 1000
        else {
          this.finish(voice, { kind: 'ended', instanceId: voice.id })
          return
        }
      }
      this.later(voice, Math.max(4, Math.min(250, left - 8)), check)
    }
    check()
    if (cue.loop && cue.outMs === null && cue.inMs > 0) {
      // Region runs to the end of the file: restart at the in point when it ends.
      el.loop = false
      const restart = () => {
        if (voice.state !== 'playing') return
        el.currentTime = cue.inMs / 1000
        el.play().catch((err: unknown) => this.finish(voice, { kind: 'error', instanceId: voice.id, message: message(err) }))
      }
      el.addEventListener('ended', restart)
      voice.listeners.push(() => el.removeEventListener('ended', restart))
    }
  }

  /** The source is running: start the fade-in on the audio clock and report `started`. */
  private playing(voice: Voice, durationMs: number | null): void {
    voice.state = 'playing'
    voice.startedAt = performance.timeOrigin + performance.now()
    const cmd = voice.cmd
    voice.env?.run(fadeIn(cmd.fadeInCurve, cmd.fadeInMs, lateOffsetMs(cmd.lateByMs)))
    this.opts.emit({ kind: 'started', instanceId: voice.id, durationMs })
  }

  /** True (and the voice is cleaned up) when it was stopped while still starting. */
  private abandoned(voice: Voice): boolean {
    if (this.disposed || voice.state === 'done') return true
    if (!voice.cancelled) return false
    this.finish(voice, { kind: 'stopped', instanceId: voice.id })
    return true
  }

  // ------------------------------------------------------------------ fades and stops

  private fadeOut(id: string, ms: number, curve: Curve): void {
    const voice = this.voices.get(id)
    if (!voice || voice.state === 'done') return
    if (voice.state === 'starting') {
      voice.cancelled = true // silent so far: it never starts
      return
    }
    const env = voice.env
    const seg = fadeOut(curve, env?.level() ?? 0, ms)
    if (env === null || seg.kind === 'hold') {
      this.finish(voice, { kind: 'stopped', instanceId: id })
      return
    }
    env.run(seg) // from the current level, also when a fade-out is already running
    for (const t of voice.timers) window.clearTimeout(t)
    voice.timers.clear()
    const ctx = voice.ctx
    const endIn = ctx ? Math.max(0, (env.endsAt() - ctx.currentTime) * 1000) : ms
    this.later(voice, endIn + 15, () => this.finish(voice, { kind: 'stopped', instanceId: id }))
  }

  private stop(id: string): void {
    const voice = this.voices.get(id)
    if (!voice || voice.state === 'done') return
    if (voice.state === 'starting') {
      voice.cancelled = true
      return
    }
    this.finish(voice, { kind: 'stopped', instanceId: id })
  }

  /** Report the terminal event once and release everything the voice holds. */
  private finish(voice: Voice, event: MediaEvent): void {
    if (voice.state === 'done') return
    this.release(voice)
    this.opts.emit(event)
  }

  private release(voice: Voice): void {
    if (voice.state === 'done') return
    voice.state = 'done'
    this.voices.delete(voice.id)
    for (const t of voice.timers) window.clearTimeout(t)
    voice.timers.clear()
    for (const off of voice.listeners) off()
    voice.listeners = []
    const ctx = voice.ctx
    const t = ctx?.currentTime ?? 0
    // A few ms ramp to silence (from wherever the envelope is) so a cut does not click, then tear down.
    try {
      const env = voice.env
      if (env) env.run(fadeOut('linear', env.level(), DECLICK_S * 1000))
      voice.buffer?.stop(t + DECLICK_S)
    } catch (err) {
      this.opts.log('warn', `declick for ${voice.id} failed`, err)
    }
    const nodes = voice.nodes
    const src = voice.buffer
    const el = voice.element
    window.setTimeout(() => {
      if (src) {
        src.onended = null
        src.disconnect()
        src.buffer = null
      }
      if (el) releaseElement(el)
      for (const n of nodes) n.disconnect()
    }, 30)
    voice.nodes = []
    voice.buffer = null
    voice.element = null
    voice.analyser = null
    voice.env = null
    if (voice.bufferUrl !== null) this.dropHolder(voice.bufferUrl, voice.id)
  }

  private later(voice: Voice, ms: number, fn: () => void): void {
    const t = window.setTimeout(() => {
      voice.timers.delete(t)
      fn()
    }, ms)
    voice.timers.add(t)
  }

  // ------------------------------------------------------------------ preload and buffers

  private preload(items: readonly PreloadItem[]): void {
    const holders = new Set<string>()
    const streams = new Set<string>()
    for (const item of items.slice(0, MAX_PRELOADS)) {
      if (item.cue.type !== 'audio') continue
      const cue = item.cue
      this.contextFor(cue.outputDeviceId).catch((err: unknown) => this.opts.log('warn', 'warming an audio device failed', err))
      if (shouldBuffer(cue)) {
        const holder = `preload:${item.cueId}`
        holders.add(`${item.url}\n${holder}`)
        this.bufferFor(item.url, holder).catch((err: unknown) => this.opts.log('warn', `preloading ${cue.name} failed (it will be reported when it plays)`, err))
      } else {
        streams.add(item.cueId)
        const warm = this.streams.get(item.cueId)
        if (warm?.url === item.url) continue
        if (warm) releaseElement(warm.el)
        const el = newAudioElement(item.url)
        el.currentTime = cue.inMs / 1000
        this.streams.set(item.cueId, { url: item.url, el })
      }
    }
    this.wantedHolders = holders
    this.wantedStreams = streams
    // GO sends the next step's preload just before the play of the cue it fires, so what drops out
    // of the standby list is released after a grace period: the play adopts it first.
    if (this.preloadSweep !== null) window.clearTimeout(this.preloadSweep)
    this.preloadSweep = window.setTimeout(() => {
      this.preloadSweep = null
      this.sweepPreloads()
    }, PRELOAD_GRACE_MS)
  }

  private sweepPreloads(): void {
    for (const [url, entry] of this.buffers) {
      for (const h of [...entry.holders]) if (h.startsWith('preload:') && !this.wantedHolders.has(`${url}\n${h}`)) this.dropHolder(url, h)
    }
    for (const [cueId, warm] of this.streams) {
      if (!this.wantedStreams.has(cueId)) {
        releaseElement(warm.el)
        this.streams.delete(cueId)
      }
    }
  }

  private bufferFor(url: string, holder: string): Promise<AudioBuffer> {
    let entry = this.buffers.get(url)
    if (!entry) {
      const promise = (async () => {
        const res = await fetch(url)
        if (!res.ok) throw new Error(res.status === 404 ? 'Media file not found' : `Media file could not be read (HTTP ${res.status})`)
        const data = await res.arrayBuffer()
        const ctx = await this.contextFor(null)
        try {
          return await ctx.decodeAudioData(data)
        } catch (err) {
          throw new Error(`Audio file could not be decoded: ${message(err)}`, { cause: err })
        }
      })()
      const created: BufferEntry = { promise, holders: new Set() }
      entry = created
      this.buffers.set(url, created)
      // A failed load is not cached: the next attempt retries.
      promise.catch(() => {
        if (this.buffers.get(url) === created) this.buffers.delete(url)
      })
    }
    entry.holders.add(holder)
    return entry.promise
  }

  private dropHolder(url: string, holder: string): void {
    const entry = this.buffers.get(url)
    if (!entry) return
    entry.holders.delete(holder)
    if (entry.holders.size === 0) this.buffers.delete(url)
  }

  // ------------------------------------------------------------------ devices

  private contextFor(deviceId: string | null): Promise<AudioContext> {
    const key = deviceKey(deviceId)
    const existing = this.contexts.get(key)
    if (existing) return existing
    const p = this.openContext(key)
    this.contexts.set(key, p)
    return p
  }

  private async openContext(key: string): Promise<AudioContext> {
    if (key === '') {
      const ctx = new AudioContext({ latencyHint: 'interactive' })
      if (ctx.state !== 'running') {
        await withTimeout(ctx.resume(), 2_000, 'Starting audio').catch((err: unknown) => this.opts.log('warn', 'the default AudioContext is not running yet', err))
      }
      return ctx
    }
    const ctx = new AudioContext({ latencyHint: 'interactive' }) as SinkContext
    try {
      if (typeof ctx.setSinkId !== 'function') throw new Error('this platform cannot choose an audio output device')
      await withTimeout(ctx.setSinkId(key), SINK_TIMEOUT_MS, 'Selecting the audio device')
      if (ctx.state !== 'running') await withTimeout(ctx.resume(), 2_000, 'Starting audio')
      return ctx
    } catch (err) {
      this.opts.log('warn', `audio output device ${key} is not available; using the system default`, err)
      this.failedSinks.add(key)
      ctx.close().catch((e: unknown) => this.opts.log('warn', 'closing a failed AudioContext failed', e))
      const fallback = this.contextFor(null)
      this.contexts.set(key, fallback)
      return fallback
    }
  }

  private readonly onDeviceChange = () => {
    // A device that failed may have been plugged in: try it again next time.
    for (const key of this.failedSinks) this.contexts.delete(key)
    this.failedSinks.clear()
  }

  // ------------------------------------------------------------------ test hooks

  levels(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const v of this.voices.values()) {
      if (!v.analyser) continue
      const data = new Float32Array(v.analyser.fftSize)
      v.analyser.getFloatTimeDomainData(data)
      let sum = 0
      for (const s of data) sum += s * s
      out[v.id] = Math.sqrt(sum / data.length)
    }
    return out
  }

  voicesInfo(): Array<{ instanceId: string; state: string; mode: string | null; receivedAt: number; startedAt: number | null; sinkId: string | null }> {
    return [...this.voices.values()].map((v) => ({
      instanceId: v.id,
      state: v.state,
      mode: v.mode,
      receivedAt: v.receivedAt,
      startedAt: v.startedAt,
      sinkId: v.ctx?.sinkId ?? null,
    }))
  }

  async contextsInfo(): Promise<Array<{ key: string; state: string; sinkId: string | null }>> {
    const out: Array<{ key: string; state: string; sinkId: string | null }> = []
    for (const [key, p] of this.contexts) {
      const ctx: SinkContext = await p
      out.push({ key, state: ctx.state, sinkId: typeof ctx.sinkId === 'string' ? ctx.sinkId : null })
    }
    return out
  }

  bufferedUrls(): string[] {
    return [...this.buffers.keys()]
  }

  dispose(): void {
    if (this.disposed) return
    for (const v of [...this.voices.values()]) this.release(v)
    this.disposed = true
    if (this.preloadSweep !== null) window.clearTimeout(this.preloadSweep)
    this.preloadSweep = null
    navigator.mediaDevices?.removeEventListener('devicechange', this.onDeviceChange)
    for (const w of this.streams.values()) releaseElement(w.el)
    this.streams.clear()
    this.buffers.clear()
    const contexts = [...new Set(this.contexts.values())]
    this.contexts.clear()
    for (const p of contexts) {
      p.then((c) => c.close()).catch((err: unknown) => this.opts.log('warn', 'closing an AudioContext failed', err))
    }
  }
}

function newAudioElement(url: string): HTMLAudioElement {
  const el = new Audio()
  el.crossOrigin = 'anonymous' // required to route it through Web Audio
  el.preload = 'auto'
  el.src = url
  return el
}

function releaseElement(el: HTMLMediaElement): void {
  el.pause()
  el.removeAttribute('src')
  el.load()
}

function once(el: EventTarget, type: string, voice: Voice): Promise<void> {
  return new Promise<void>((resolve) => {
    const fn = () => resolve()
    el.addEventListener(type, fn, { once: true })
    voice.listeners.push(() => el.removeEventListener(type, fn))
  })
}

function describeMediaError(err: MediaError | null): string {
  switch (err?.code) {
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
