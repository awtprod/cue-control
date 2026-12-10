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
// Playlists (playlistVoice.ts) use the same chain, device handling and envelope; each track is a
// streamed <audio> element with its own crossfade gain feeding the envelope gain.
//
// Devices: one AudioContext per output device (devices.ts). An unknown, failing or unplugged
// device falls back to the system default and logs; it never fails a new cue. Cues playing on a
// device that disappears are reported as errors (they are no longer audible).

import type { MediaEvent } from '../../shared/engine'
import type { PreloadItem, RendererMediaCommand } from '../../shared/ipc'
import type { PlaylistTrack } from '../../shared/playlist'
import type { AudioCue, Curve, PlaylistCue } from '../../shared/schema'
import { fitsPerFile, TooBigToBuffer } from './bufferBudget'
import { AudioBufferCache } from './bufferCache'
import { DeviceContexts, listAudioOutputs, type ContextLike } from './devices'
import { dbToGain, fadeIn, fadeOut, lateOffsetMs, regionEndMs, startOffsetSec } from './envelope'
import { GainEnvelope } from './gainEnvelope'
import { PlaylistVoice, type TrackHandle } from './playlistVoice'
import { probeMedia } from './probe'
import { StreamRegion } from './region'

const LOAD_TIMEOUT_MS = 15_000
const DECODE_SAMPLE_RATE = 48_000
const DECLICK_S = 0.005
const MAX_PRELOADS = 32
/** How long a cue that left the standby list stays warm (GO's play adopts it in the meantime). */
const PRELOAD_GRACE_MS = 3_000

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
  /** Playlist cues: the tracks and their crossfades (the envelope above is the cue's). */
  playlist: PlaylistVoice | null = null
  /** A fade-out has begun: a playlist ignores Skip from then on. */
  fadingOut = false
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

export class AudioPlayer {
  private readonly devices: DeviceContexts<SinkContext>
  private readonly voices = new Map<string, Voice>()
  /** Decoded files within the byte budget, files still loading included (bufferCache.ts). */
  private readonly buffers: AudioBufferCache<AudioBuffer>
  private readonly streams = new Map<string, { url: string; el: HTMLAudioElement }>()
  private disposed = false
  private wantedHolders = new Set<string>()
  private wantedStreams = new Set<string>()
  private readonly holderExpiry = new Map<string, number>()
  private readonly streamExpiry = new Map<string, number>()
  private preloadSweep: number | null = null

  constructor(private readonly opts: AudioPlayerOptions) {
    this.devices = new DeviceContexts<SinkContext>({
      create: () => new AudioContext({ latencyHint: 'interactive' }),
      retryInitialResume: true,
      listOutputs: listAudioOutputs,
      log: opts.log,
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (h) => window.clearTimeout(h as number),
      onLost: (ctx, reason) => this.onContextLost(ctx, reason),
    })
    const decoder = new OfflineAudioContext(1, 1, DECODE_SAMPLE_RATE)
    this.buffers = new AudioBufferCache<AudioBuffer>({
      probe: (url) => probeMedia(url, 'audio'),
      fetch: (url, signal) => fetch(url, { signal }),
      decode: (data) => decoder.decodeAudioData(data),
      log: opts.log,
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (h) => window.clearTimeout(h as number),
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
      case 'skip': {
        const v = this.voices.get(cmd.instanceId)
        if (v?.state === 'playing' && !v.fadingOut) v.playlist?.skip()
        return
      }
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
    if (cmd.cue.type === 'playlist') {
      const tracks = cmd.tracks ?? []
      if (tracks.length === 0) {
        this.opts.emit({ kind: 'error', instanceId: cmd.instanceId, message: 'The playlist has no tracks' })
        return
      }
      const voice = new Voice(cmd.instanceId, cmd)
      this.voices.set(voice.id, voice)
      this.startPlaylist(voice, cmd.cue, tracks).catch((err: unknown) => this.finish(voice, { kind: 'error', instanceId: voice.id, message: message(err) }))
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

  /** The per-voice chain every cue here uses: envelope gain -> volume -> panner [-> analyser] -> device. */
  private chain(voice: Voice, ctx: SinkContext, volumeDb: number, pan: number): GainNode {
    const env = ctx.createGain()
    const vol = ctx.createGain()
    vol.gain.value = dbToGain(volumeDb)
    const panner = ctx.createStereoPanner()
    panner.pan.value = Math.max(-1, Math.min(1, pan))
    env.connect(vol).connect(panner)
    let tail: AudioNode = panner
    if (this.opts.analysers) {
      voice.analyser = ctx.createAnalyser()
      voice.analyser.fftSize = 2048
      tail.connect(voice.analyser)
      tail = voice.analyser
    }
    tail.connect(ctx.destination)
    voice.nodes = [env, vol, panner, ...(voice.analyser ? [voice.analyser] : [])]
    voice.env = new GainEnvelope(env.gain, () => ctx.currentTime)
    return env
  }

  /**
   * A playlist: the cue's chain and envelope as for an audio cue, then the first track (streamed);
   * `started` once it sounds. Its length is unknown (it loops, or ends with its last track).
   */
  private async startPlaylist(voice: Voice, cue: PlaylistCue, tracks: readonly PlaylistTrack[]): Promise<void> {
    const { ctx, deviceKey, fallback } = await this.runningContext(cue.outputDeviceId)
    if (this.abandoned(voice)) return
    voice.ctx = ctx
    voice.deviceKey = deviceKey
    voice.fallback = fallback
    voice.mode = 'stream'
    const env = this.chain(voice, ctx, cue.volumeDb, 0)
    const playlist = new PlaylistVoice(
      { instanceId: voice.id, tracks, order: cue.order, loop: cue.loop, crossfadeMs: cue.crossfadeMs, rng: Math.random },
      {
        open: (track) => openTrack(ctx, env, track),
        nowS: () => ctx.currentTime,
        setTimeout: (fn, ms) => window.setTimeout(fn, ms),
        clearTimeout: (h) => window.clearTimeout(h as number),
        emit: (e) => {
          if (!this.abandoned(voice)) this.opts.emit(e)
        },
        log: (level, msg, err) => this.opts.log(level, `${cue.name}: ${msg}`, err),
      },
      (end) => this.finish(voice, end.kind === 'ended' ? { kind: 'ended', instanceId: voice.id } : { kind: 'error', instanceId: voice.id, message: end.message }),
    )
    voice.playlist = playlist
    if (!(await this.devices.ensureRunning(ctx))) throw new Error('The audio output stopped')
    if (this.abandoned(voice)) return
    await playlist.start()
    if (this.abandoned(voice)) return
    if (!(await this.devices.ensureRunning(ctx))) throw new Error('The audio output stopped')
    if (this.abandoned(voice)) return
    // No late offset: a playlist never seeks (its first track starts at 0:00), so time spent
    // listing the folder or opening the first file must not eat into the fade-in. It always runs in
    // full from silence.
    this.playing(voice, null, 0)
  }

  /** A running context for the cue's device, else the default (logged); throws when nothing can play. */
  private async runningContext(deviceId: string | null): Promise<{ ctx: SinkContext; deviceKey: string; fallback: boolean }> {
    const r = await this.devices.getRunning(deviceId)
    if (!r.running) throw new Error('The audio output is not running')
    return r
  }

  private async start(voice: Voice, url: string): Promise<void> {
    const cue = voice.cue
    const { ctx, deviceKey, fallback } = await this.runningContext(cue.outputDeviceId)
    if (this.abandoned(voice)) return
    voice.ctx = ctx
    voice.deviceKey = deviceKey
    voice.fallback = fallback
    const env = this.chain(voice, ctx, cue.volumeDb, cue.pan)

    const tryBuffer = this.buffers.has(url) || !this.buffers.mustStream(url)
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
    const buffer = await withTimeout(this.buffers.get(url, voice.id, DECODE_SAMPLE_RATE), LOAD_TIMEOUT_MS, 'Loading the audio file')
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
    const mediaMs = Number.isFinite(el.duration) ? el.duration * 1000 : null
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
    if (!(await this.devices.ensureRunning(ctx))) throw new Error('The audio output stopped')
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

  /** Ignore late startup work after the voice has been released. */
  private abandoned(voice: Voice): boolean {
    return this.disposed || voice.state === 'done'
  }

  // ------------------------------------------------------------------ fades and stops

  private fadeOut(id: string, ms: number, curve: Curve): void {
    const voice = this.voices.get(id)
    if (!voice || voice.state === 'done') return
    if (voice.state === 'starting') {
      this.finish(voice, { kind: 'stopped', instanceId: id })
      return
    }
    voice.fadingOut = true
    voice.playlist?.beginFadeOut()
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
    // After the declick below (the envelope ramps every track down together).
    voice.playlist?.dispose(30)
    voice.playlist = null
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
    if (voice.bufferUrl !== null) this.buffers.drop(voice.bufferUrl, voice.id)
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
        () => {
          if (this.disposed || !this.wantedHolders.has(`${item.url}\n${holder}`)) return
          if (this.buffers.mustStream(item.url)) return
          this.buffers.get(item.url, holder, DECODE_SAMPLE_RATE).catch((err: unknown) => this.opts.log('info', `preloading ${cue.name}: ${message(err)}`))
        },
        (err: unknown) => this.opts.log('warn', 'warming an audio device failed', err),
      )
      // A warm element too, unless the file will be decoded instead.
      if (fitsPerFile(cue.media?.durationMs ?? null, DECODE_SAMPLE_RATE) && !this.buffers.mustStream(item.url)) continue
      streams.add(item.cueId)
      const warm = this.streams.get(item.cueId)
      if (warm?.url === item.url) continue
      if (warm) releaseElement(warm.el)
      const el = newAudioElement(item.url)
      el.currentTime = cue.inMs / 1000
      this.streams.set(item.cueId, { url: item.url, el })
    }
    // GO sends the next step's preload just before the play of the cue it fires, so what drops out
    // of the standby list is released after a grace period: the play adopts it first.
    this.updateExpiry(this.wantedHolders, holders, this.holderExpiry)
    this.updateExpiry(this.wantedStreams, streams, this.streamExpiry)
    this.wantedHolders = holders
    this.wantedStreams = streams
    this.sweepPreloads()
  }

  private updateExpiry(previous: Set<string>, wanted: Set<string>, expiry: Map<string, number>): void {
    const deadline = performance.now() + PRELOAD_GRACE_MS
    for (const key of previous) if (!wanted.has(key)) expiry.set(key, deadline)
    for (const key of wanted) expiry.delete(key)
  }

  private sweepPreloads(): void {
    if (this.preloadSweep !== null) window.clearTimeout(this.preloadSweep)
    const now = performance.now()
    let next = Infinity
    this.buffers.dropHolders((url, h) => (this.holderExpiry.get(`${url}\n${h}`) ?? Infinity) <= now)
    for (const [cueId, time] of this.streamExpiry) {
      if (time > now) {
        next = Math.min(next, time)
        continue
      }
      const warm = this.streams.get(cueId)
      if (warm) releaseElement(warm.el)
      this.streams.delete(cueId)
      this.streamExpiry.delete(cueId)
    }
    for (const [key, time] of this.holderExpiry) {
      if (time <= now) this.holderExpiry.delete(key)
      else next = Math.min(next, time)
    }
    this.preloadSweep = next < Infinity ? window.setTimeout(() => this.sweepPreloads(), Math.max(1, next - now)) : null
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

  /** Playlist voices: their open tracks and crossfade gains (test hooks). */
  playlistsInfo() {
    return [...this.voices.values()].flatMap((v) => (v.playlist ? [{ instanceId: v.id, envelope: v.env?.level() ?? 0, ...v.playlist.info() }] : []))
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
    return this.buffers.urls()
  }

  bufferedBytes(): number {
    return this.buffers.usedBytes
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

/** One playlist track: a streamed element -> its crossfade gain -> the voice's envelope gain. */
function openTrack(ctx: SinkContext, env: AudioNode, track: PlaylistTrack): TrackHandle {
  const el = newAudioElement(track.url)
  const gain = ctx.createGain()
  gain.gain.value = 0
  const source = ctx.createMediaElementSource(el)
  source.connect(gain).connect(env)
  const offs: Array<() => void> = []
  const listen = (type: string, fn: () => void, once = false) => {
    el.addEventListener(type, fn, { once })
    offs.push(() => el.removeEventListener(type, fn))
  }
  let ready: Promise<void> | null = null
  let released = false
  return {
    gain: gain.gain,
    ready() {
      ready ??= withTimeout(
        new Promise<void>((resolve, reject) => {
          if (el.error) reject(new Error(describeMediaError(el.error)))
          else if (el.readyState >= HTMLMediaElement.HAVE_METADATA) resolve()
          else {
            listen('loadedmetadata', () => resolve(), true)
            listen('error', () => reject(new Error(describeMediaError(el.error))), true)
          }
        }),
        LOAD_TIMEOUT_MS,
        `Loading ${track.name}`,
      )
      return ready
    },
    play: () => withTimeout(el.play(), LOAD_TIMEOUT_MS, `Starting ${track.name}`),
    durationMs: () => (Number.isFinite(el.duration) && el.duration > 0 ? el.duration * 1000 : null),
    positionMs: () => el.currentTime * 1000,
    onEnded: (fn) => listen('ended', fn),
    onError: (fn) => listen('error', () => fn(describeMediaError(el.error))),
    release(deferMs) {
      if (released) return
      released = true
      for (const off of offs) off()
      offs.length = 0
      window.setTimeout(() => {
        releaseElement(el)
        source.disconnect()
        gain.disconnect()
      }, Math.max(0, deferMs))
    },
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
