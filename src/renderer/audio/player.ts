// The audio player (DESIGN.md 2): Web Audio, every fade scheduled on the audio thread.
//
// Per instance: source -> envelope gain (fades) -> volume gain (volumeDb) -> stereo panner
// [-> analyser, test hooks only] -> the AudioContext of its output device.
//
// Buffered vs streamed (bufferBudget.ts has the numbers). A file is decoded to an AudioBuffer when
// its decoded PCM fits the per-file byte budget and the total budget: GO then starts it
// sample-accurately within a few milliseconds and loops are seamless. Whether it fits is checked
// against the file itself (its real length, its download size, and the decoded size), never only
// against the probe stored in the show, which can be stale. Everything else is streamed through an
// <audio> element (MediaElementAudioSourceNode), so hours of music cost a few MB. Trim and loop of
// a streamed file are driven by region.ts against the element clock (a few ms of accuracy).
//
// Devices: one AudioContext per output device (devices.ts). An unknown, failing or unplugged
// device falls back to the system default and logs; it never fails a new cue. Cues playing on a
// device that disappears are reported as errors (they are no longer audible).

import type { MediaEvent } from '../../shared/engine'
import type { PreloadItem, RendererMediaCommand } from '../../shared/ipc'
import type { AudioCue, Curve } from '../../shared/schema'
import { BufferBudget, COMPRESSED_FILE_MAX_BYTES, fitsPerFile, TooBigToBuffer } from './bufferBudget'
import { DeviceContexts, listAudioOutputs, type ContextLike } from './devices'
import { dbToGain, fadeIn, fadeOut, lateOffsetMs, regionEndMs, startOffsetSec } from './envelope'
import { GainEnvelope } from './gainEnvelope'
import { probeMedia } from './probe'
import { StreamRegion } from './region'

const LOAD_TIMEOUT_MS = 15_000
const DECLICK_S = 0.005
const MAX_PRELOADS = 32
/** How long a cue that left the standby list stays warm (GO's play adopts it in the meantime). */
const PRELOAD_GRACE_MS = 3_000
/** URLs remembered as too big to decode (so they are streamed straight away next time). */
const MAX_STREAM_ONLY = 512

type PlayCommand = Extract<RendererMediaCommand, { kind: 'play' }>
type Log = (level: 'info' | 'warn' | 'error', message: string, err?: unknown) => void

type SinkContext = AudioContext & ContextLike & { sinkId?: unknown }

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

class Voice {
  state: 'starting' | 'playing' | 'done' = 'starting'
  /** A stop or fade-out arrived before the voice was playing. */
  cancelled = false
  ctx: SinkContext | null = null
  deviceKey = ''
  fallback = false
  env: GainEnvelope | null = null
  nodes: AudioNode[] = []
  buffer: AudioBufferSourceNode | null = null
  element: HTMLAudioElement | null = null
  region: StreamRegion | null = null
  analyser: AnalyserNode | null = null
  mode: 'buffer' | 'stream' | null = null
  timers = new Set<number>()
  listeners: Array<() => void> = []
  bufferUrl: string | null = null
  receivedAt = performance.timeOrigin + performance.now()
  startedAt: number | null = null
  /** Buffered: where in the file playback began (s) and when (context time), for position(). */
  startOffset = 0
  startCtxTime = 0
  loopRegion: [number, number] | null = null
  constructor(
    readonly id: string,
    readonly cmd: PlayCommand,
  ) {}
  get cue(): AudioCue {
    return this.cmd.cue as AudioCue
  }

  get lateMs(): number {
    return this.cmd.lateByMs + (performance.timeOrigin + performance.now() - this.receivedAt)
  }
}

interface BufferEntry {
  promise: Promise<AudioBuffer>
  holders: Set<string>
}

export class AudioPlayer {
  private readonly devices: DeviceContexts<SinkContext>
  private readonly budget = new BufferBudget()
  private readonly voices = new Map<string, Voice>()
  private readonly buffers = new Map<string, BufferEntry>()
  private readonly streamOnly = new Set<string>()
  private readonly streams = new Map<string, { url: string; el: HTMLAudioElement }>()
  private disposed = false
  private wantedHolders = new Set<string>()
  private wantedStreams = new Set<string>()
  private preloadSweep: number | null = null

  constructor(private readonly opts: AudioPlayerOptions) {
    this.devices = new DeviceContexts<SinkContext>({
      create: () => new AudioContext({ latencyHint: 'interactive' }),
      listOutputs: listAudioOutputs,
      log: opts.log,
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (h) => window.clearTimeout(h as number),
      onLost: (ctx, reason) => this.onContextLost(ctx, reason),
    })
    navigator.mediaDevices?.addEventListener('devicechange', this.onDeviceChange)
    // Warm the default device so the first GO does not pay for it.
    this.devices.get(null).catch((err: unknown) => this.opts.log('error', 'the default audio device would not start', err))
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

  /** A running context for the cue's device, else the default (logged); throws when nothing can play. */
  private async runningContext(deviceId: string | null): Promise<{ ctx: SinkContext; deviceKey: string; fallback: boolean }> {
    const r = await this.devices.get(deviceId)
    if (await this.devices.ensureRunning(r.ctx)) return r
    if (r.deviceKey !== '') {
      this.opts.log('warn', `audio output ${r.deviceKey} is not running; playing on the system default`)
      const d = await this.devices.get(null)
      if (await this.devices.ensureRunning(d.ctx)) return { ...d, fallback: true }
    }
    throw new Error('The audio output is not running')
  }

  private async start(voice: Voice, url: string): Promise<void> {
    const cue = voice.cue
    const { ctx, deviceKey, fallback } = await this.runningContext(cue.outputDeviceId)
    if (this.abandoned(voice)) return
    voice.ctx = ctx
    voice.deviceKey = deviceKey
    voice.fallback = fallback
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

    const tryBuffer = this.buffers.has(url) || (!this.streamOnly.has(url) && fitsPerFile(cue.media?.durationMs ?? null, ctx.sampleRate))
    if (tryBuffer) {
      try {
        await this.startBuffered(voice, ctx, env, url)
        return
      } catch (err) {
        if (!(err instanceof TooBigToBuffer)) throw err
        this.opts.log('info', `${cue.name}: ${err.message}; streaming it`)
        voice.bufferUrl = null
        if (this.abandoned(voice)) return
      }
    }
    await this.startStreamed(voice, ctx, env, url)
  }

  private async startBuffered(voice: Voice, ctx: SinkContext, env: GainNode, url: string): Promise<void> {
    voice.mode = 'buffer'
    voice.bufferUrl = url
    const buffer = await withTimeout(this.bufferFor(url, voice.id, ctx.sampleRate), LOAD_TIMEOUT_MS, 'Loading the audio file')
    if (this.abandoned(voice)) return
    // Never report `started` into a context that died while the file loaded.
    if (!(await this.devices.ensureRunning(ctx))) throw new Error('The audio output stopped')
    if (this.abandoned(voice)) return
    const cue = voice.cue
    const mediaMs = buffer.duration * 1000
    const end = regionEndMs(cue.inMs, cue.outMs, mediaMs) ?? mediaMs
    const lateMs = voice.lateMs
    const offset = startOffsetSec({ inMs: cue.inMs, outMs: cue.outMs, loop: cue.loop, lateMs, mediaMs })
    const looping = cue.loop && end > cue.inMs
    if (!looping && offset >= end / 1000) {
      this.finish(voice, { kind: 'ended', instanceId: voice.id })
      return
    }
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(env)
    voice.buffer = src
    if (looping) {
      src.loop = true
      src.loopStart = cue.inMs / 1000
      src.loopEnd = end / 1000
      voice.loopRegion = [cue.inMs / 1000, end / 1000]
    }
    src.onended = () => {
      if (voice.state === 'playing') this.finish(voice, { kind: 'ended', instanceId: voice.id })
    }
    const when = ctx.currentTime
    voice.startOffset = offset
    voice.startCtxTime = when
    if (looping) src.start(when, offset)
    else src.start(when, offset, Math.max(0, end / 1000 - offset))
    this.playing(voice, Math.round(mediaMs), lateMs)
  }

  private async startStreamed(voice: Voice, ctx: SinkContext, env: GainNode, url: string): Promise<void> {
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
    failed.catch(() => undefined) // handled through the races below or the error listener after start
    if (el.readyState < HTMLMediaElement.HAVE_METADATA) {
      await withTimeout(Promise.race([once(el, 'loadedmetadata', voice), failed]), LOAD_TIMEOUT_MS, 'Loading the audio file')
    }
    if (this.abandoned(voice)) return
    const mediaMs = Number.isFinite(el.duration) ? el.duration * 1000 : (cue.media?.durationMs ?? null)
    const end = regionEndMs(cue.inMs, cue.outMs, mediaMs)
    const seek = (lateMs: number): boolean => {
      const offset = startOffsetSec({ inMs: cue.inMs, outMs: cue.outMs, loop: cue.loop, lateMs, mediaMs })
      if (end !== null && (!cue.loop || end <= cue.inMs) && offset >= end / 1000) {
        this.finish(voice, { kind: 'ended', instanceId: voice.id })
        return false
      }
      if (Math.abs(el.currentTime - offset) > 0.02) el.currentTime = offset
      return true
    }
    const node = ctx.createMediaElementSource(el)
    node.connect(env)
    voice.nodes.unshift(node)
    if (!(await this.devices.ensureRunning(ctx))) throw new Error('The audio output stopped')
    if (this.abandoned(voice)) return
    const beforePlay = voice.lateMs
    if (!seek(beforePlay)) return
    await withTimeout(Promise.race([el.play(), failed]), LOAD_TIMEOUT_MS, 'Starting the audio file')
    if (this.abandoned(voice)) return
    // play() also waits for audio data. The envelope is still silent while catching up.
    const lateMs = voice.lateMs
    if (lateOffsetMs(lateMs) - lateOffsetMs(beforePlay) > 20 && !seek(lateMs)) return
    const onError = () => this.finish(voice, { kind: 'error', instanceId: voice.id, message: describeMediaError(el.error) })
    el.addEventListener('error', onError)
    voice.listeners.push(() => el.removeEventListener('error', onError))
    // Trim, loop (including restarting at the in point whenever the file runs out) and the end.
    voice.region = new StreamRegion(el, cue, {
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (h) => window.clearTimeout(h as number),
      onEnd: () => {
        if (voice.state === 'playing') this.finish(voice, { kind: 'ended', instanceId: voice.id })
      },
      onError: (msg) => this.finish(voice, { kind: 'error', instanceId: voice.id, message: msg }),
    })
    this.playing(voice, mediaMs === null ? null : Math.round(mediaMs), lateMs)
    voice.region.start()
  }

  /** The source is running: start the fade-in on the audio clock and report `started`. */
  private playing(voice: Voice, durationMs: number | null, lateMs: number): void {
    voice.state = 'playing'
    voice.startedAt = performance.timeOrigin + performance.now()
    const cmd = voice.cmd
    voice.env?.run(fadeIn(cmd.fadeInCurve, cmd.fadeInMs, lateOffsetMs(lateMs)))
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
    voice.region?.stop()
    voice.region = null
    for (const off of voice.listeners) off()
    voice.listeners = []
    const ctx = voice.ctx
    const t = ctx?.currentTime ?? 0
    // A few ms ramp to silence (from wherever the envelope is) so a cut does not click, then tear down.
    try {
      const env = voice.env
      if (env && ctx && ctx.state !== 'closed') env.run(fadeOut('linear', env.level(), DECLICK_S * 1000))
      if (ctx && ctx.state !== 'closed') voice.buffer?.stop(t + DECLICK_S)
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

  // ------------------------------------------------------------------ devices

  private readonly onDeviceChange = () => {
    this.devices.devicesChanged().catch((err: unknown) => this.opts.log('warn', 'handling an audio device change failed', err))
  }

  /** The device under `ctx` is gone: what played on it is no longer audible, so say so. */
  private onContextLost(ctx: SinkContext, reason: string): void {
    for (const v of [...this.voices.values()]) {
      if (v.ctx === ctx) this.finish(v, { kind: 'error', instanceId: v.id, message: `Audio output lost: ${reason}` })
    }
  }

  // ------------------------------------------------------------------ preload and buffers

  private preload(items: readonly PreloadItem[]): void {
    const holders = new Set<string>()
    const streams = new Set<string>()
    for (const item of items.slice(0, MAX_PRELOADS)) {
      if (item.cue.type !== 'audio') continue
      const cue = item.cue
      const holder = `preload:${item.cueId}`
      holders.add(`${item.url}\n${holder}`)
      this.devices.get(cue.outputDeviceId).then(
        (r) => {
          if (this.disposed || !fitsPerFile(cue.media?.durationMs ?? null, r.ctx.sampleRate) || this.streamOnly.has(item.url)) return
          this.bufferFor(item.url, holder, r.ctx.sampleRate).catch((err: unknown) => this.opts.log('info', `preloading ${cue.name}: ${message(err)}`))
        },
        (err: unknown) => this.opts.log('warn', 'warming an audio device failed', err),
      )
      // A warm element too, unless the file will be decoded instead.
      if (fitsPerFile(cue.media?.durationMs ?? null, 48_000) && !this.streamOnly.has(item.url)) continue
      streams.add(item.cueId)
      const warm = this.streams.get(item.cueId)
      if (warm?.url === item.url) continue
      if (warm) releaseElement(warm.el)
      const el = newAudioElement(item.url)
      el.currentTime = cue.inMs / 1000
      this.streams.set(item.cueId, { url: item.url, el })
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
    for (const [url, entry] of [...this.buffers]) {
      for (const h of [...entry.holders]) if (h.startsWith('preload:') && !this.wantedHolders.has(`${url}\n${h}`)) this.dropHolder(url, h)
    }
    for (const [cueId, warm] of this.streams) {
      if (!this.wantedStreams.has(cueId)) {
        releaseElement(warm.el)
        this.streams.delete(cueId)
      }
    }
  }

  /**
   * The decoded file, shared by every holder (live instances and preloads). Rejects with
   * TooBigToBuffer when the file must be streamed: its real length, download size or decoded size
   * is over budget.
   */
  private bufferFor(url: string, holder: string, sampleRate: number): Promise<AudioBuffer> {
    let entry = this.buffers.get(url)
    if (!entry) {
      const promise = this.loadBuffer(url, sampleRate)
      const created: BufferEntry = { promise, holders: new Set() }
      entry = created
      this.buffers.set(url, created)
      promise.then(
        () => {
          // Every holder left while it loaded: do not keep it.
          if (this.buffers.get(url) === created && created.holders.size === 0) this.forget(url)
        },
        (err: unknown) => {
          // A failed load is not cached: the next attempt retries (or streams straight away).
          if (this.buffers.get(url) === created) this.buffers.delete(url)
          if (err instanceof TooBigToBuffer) {
            if (this.streamOnly.size >= MAX_STREAM_ONLY) this.streamOnly.clear()
            this.streamOnly.add(url)
          }
        },
      )
    }
    entry.holders.add(holder)
    this.budget.touch(url)
    return entry.promise
  }

  private async loadBuffer(url: string, sampleRate: number): Promise<AudioBuffer> {
    // 1. The file's real length (the stored probe may be stale).
    const probed = await probeMedia(url, 'audio')
    if (probed.error === null && probed.durationMs !== null && !fitsPerFile(probed.durationMs, sampleRate)) {
      throw new TooBigToBuffer(`${Math.round(probed.durationMs / 1000)} s of audio would decode past the per-file budget`)
    }
    // 2. Its download size.
    const abort = new AbortController()
    const res = await fetch(url, { signal: abort.signal })
    if (!res.ok) throw new Error(res.status === 404 ? 'Media file not found' : `Media file could not be read (HTTP ${res.status})`)
    const length = Number(res.headers.get('content-length'))
    if (Number.isFinite(length) && length > COMPRESSED_FILE_MAX_BYTES) {
      abort.abort()
      throw new TooBigToBuffer(`the file is ${Math.round(length / 1_048_576)} MiB`)
    }
    const data = await res.arrayBuffer()
    const ctx = (await this.devices.get(null)).ctx
    let buffer: AudioBuffer
    try {
      buffer = await ctx.decodeAudioData(data)
    } catch (err) {
      throw new Error(`Audio file could not be decoded: ${message(err)}`, { cause: err })
    }
    // 3. The decoded size, against the per-file and total budgets.
    const bytes = buffer.length * buffer.numberOfChannels * 4
    const admitted = this.budget.admit(
      url,
      bytes,
      (k) => [...(this.buffers.get(k)?.holders ?? [])].every((h) => h.startsWith('preload:')),
      (k) => {
        this.opts.log('info', 'evicting a preloaded audio file to stay within the decoded-audio budget')
        this.buffers.delete(k)
      },
    )
    if (!admitted) throw new TooBigToBuffer(`${Math.round(bytes / 1_048_576)} MiB decoded does not fit the decoded-audio budget`)
    return buffer
  }

  private dropHolder(url: string, holder: string): void {
    const entry = this.buffers.get(url)
    if (!entry) return
    entry.holders.delete(holder)
    if (entry.holders.size === 0) this.forget(url)
  }

  private forget(url: string): void {
    this.buffers.delete(url)
    this.budget.release(url)
  }

  // ------------------------------------------------------------------ test hooks

  /** RMS per instance over the most recent `windowSamples` output samples (default: the whole 2048). */
  levels(windowSamples = 2048): Record<string, number> {
    const out: Record<string, number> = {}
    for (const v of this.voices.values()) {
      if (!v.analyser) continue
      const all = new Float32Array(v.analyser.fftSize)
      v.analyser.getFloatTimeDomainData(all)
      const data = all.subarray(Math.max(0, all.length - windowSamples))
      let sum = 0
      for (const s of data) sum += s * s
      out[v.id] = Math.sqrt(sum / data.length)
    }
    return out
  }

  /** Playback position in the file, seconds. */
  private position(v: Voice): number | null {
    if (v.element) return v.element.currentTime
    if (!v.buffer || !v.ctx) return null
    const p = v.startOffset + (v.ctx.currentTime - v.startCtxTime)
    if (!v.loopRegion || p < v.loopRegion[1]) return p
    const [a, b] = v.loopRegion
    return a + ((p - a) % (b - a))
  }

  voicesInfo() {
    return [...this.voices.values()].map((v) => ({
      instanceId: v.id,
      state: v.state,
      mode: v.mode,
      receivedAt: v.receivedAt,
      startedAt: v.startedAt,
      lateByMs: v.cmd.lateByMs,
      position: this.position(v),
      loops: v.region?.loops ?? null,
      deviceKey: v.deviceKey,
      fallback: v.fallback,
      sinkId: typeof v.ctx?.sinkId === 'string' ? v.ctx.sinkId : null,
    }))
  }

  contextsInfo(): Array<{ key: string; state: string; sinkId: string | null }> {
    return this.devices.opened().map(({ key, ctx }) => ({ key, state: ctx.state, sinkId: typeof ctx.sinkId === 'string' ? ctx.sinkId : null }))
  }

  bufferedUrls(): string[] {
    return [...this.buffers.keys()]
  }

  bufferedBytes(): number {
    return this.budget.usedBytes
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
    this.devices.dispose()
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
