// The cue engine (DESIGN.md section 4). Pure TypeScript: no Electron, no timers, no I/O.
// Time comes from the injected clock (for commands) and from tick(nowMs) / lightFrame(nowMs).
// Every transition is processed at its exact due time, in time order, so results do not depend on
// the tick rate.

import { fadeInLevel, fadeOutLevel } from '../../shared/curves'
import { HANDOFF_SAFETY_MS, lateOffsetMs } from '../../shared/mediaTiming'
import type { EngineError, EngineStatus, FixtureState, InstanceState, InstanceStatus, MediaCommand, MediaEvent, MidiCommand, SpotifyCommand, TrackInfo } from '../../shared/engine'
import { holdsNote, midiBytes, midiNoteKey, midiPortOf, midiSlot } from '../../shared/midi'
import { own } from '../../shared/own'
import type { Cue, Curve, MidiCue, Scene, Show, SpotifyCue, VideoCue } from '../../shared/schema'
import { mixLayers, mixRaw, type MixLayer, type RawMix } from './mixer'
import type { Engine, EngineOptions } from './types'

/** Whole-instance key for audio/video parts. */
const WHOLE = '*'
const MAX_ERRORS = 20
/**
 * Finished MIDI and Spotify instances remembered for late failure reports (a one-shot finishes
 * before its send is confirmed; a Spotify cue's pause comes after its fade-out). Live ones are
 * always remembered, on top of these.
 */
const MAX_RECENT_MIDI = 256
/** Safety valve for the event loop. A real show never gets near this in one call. */
const MAX_STEPS_PER_CALL = 100_000
/**
 * How long the engine waits for the output window to finish a layer-0 handoff before cutting. One
 * constant shared with the output windows (their first-frame timeout is derived from it).
 */
export { HANDOFF_SAFETY_MS }

/**
 * Layer-0 video only (4.5): the instance no longer follows its own envelope.
 * hold:    frozen at `level` while the newer cue `under` fades in on top.
 * handoff: `under` reached full; waiting for the output window's `stopped`.
 * fade:    leaving on its own from `from`.
 * gone:    no longer shown.
 */
type Part =
  | { mode: 'hold'; level: number; under: string }
  | { mode: 'handoff'; level: number; under: string; deadline: number }
  | { mode: 'fade'; from: number; startAt: number; ms: number; curve: Curve }
  | { mode: 'gone' }

interface FadeOut {
  startAt: number
  /** The instance's level when this fade-out began. */
  from: number
  /** Light only: the weight of the instance's floors (4.5) when this fade-out began. */
  floorFrom: number
  ms: number
  curve: Curve
}

interface Instance {
  id: string
  seq: number
  /** One GO or one fire(), shared by every follower it chains. */
  launchId: number
  cue: Readonly<Cue>
  sceneId: string
  triggerAt: number
  /** When it left prewait. null while in prewait. */
  startAt: number | null
  /** Effective (possibly scaled) fade-in. */
  fadeInMs: number
  /** Effective (possibly scaled) fade-out used for the natural end. */
  naturalFadeOutMs: number
  naturalFadeOutAt: number | null
  endAt: number | null
  fullReached: boolean
  /** The instance's own fade-out. */
  fadeOut: FadeOut | null
  /** Video only, keyed WHOLE: set while the instance is being replaced on layer 0. */
  parts: Map<string, Part>
  /** Light only: fixtures this instance still drives. A takeover removes them (4.5). */
  owned: Set<string>
  /**
   * Light only: per-fixture frozen floors under this instance while it fades in over what it took
   * over (4.5). Dropped when the fade-in completes; fades with the instance if it leaves earlier.
   */
  floors: Map<string, RawMix>
  followerCueId: string | null
  suppressFollowers: boolean
  playSent: boolean
  /** The `lateByMs` its `play` carried (how far behind its start the engine was). */
  lateByMs: number
  /**
   * Video whose end comes from its media (4.3): the output window has not reported its first
   * frame yet, so its natural fade-out and end are not scheduled. Cleared by `started`.
   */
  awaitsFirstFrame: boolean
  /** A fade-out or stop has been sent to the player, so it will stop by itself. */
  exitSent: boolean
  /** MIDI only: the output port, resolved when the cue starts (its own, else the show's). */
  midiPort: string | null
  /** MIDI only: the held note (port, channel, note) while the cue holds it; its off goes out when the cue ends. */
  noteKey: string | null
  /** Playlist only: the track the player last reported playing. */
  track: TrackInfo | null
}

interface DoneOptions {
  /** Tell the player to cut (only if it was playing and has not been told to exit already). */
  sendStop: boolean
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

type MediaCue = Extract<Cue, { type: 'audio' | 'video' }>
/** Cues a player window plays: media files and playlists. */
type PlayedCue = Extract<Cue, { type: 'audio' | 'video' | 'playlist' }>

function isMedia(cue: Readonly<Cue>): cue is Readonly<MediaCue> {
  return cue.type === 'audio' || cue.type === 'video'
}

function isPlayed(cue: Readonly<Cue>): cue is Readonly<PlayedCue> {
  return isMedia(cue) || cue.type === 'playlist'
}

/** Cues something outside the engine plays and is told to fade or stop: the media players (isPlayed), Spotify. */
function isPlayedOutside(cue: Readonly<Cue>): boolean {
  return isPlayed(cue) || cue.type === 'spotify'
}

/** The media replacement slot (4.5): audio files and playlists share the audio slot; video has its own. */
function mediaSlot(cue: Readonly<Cue>): 'audio' | 'video' | null {
  return cue.type === 'audio' || cue.type === 'playlist' ? 'audio' : cue.type === 'video' ? 'video' : null
}

/** Cues whose problems are reported from outside after the fact (midiProblem, spotifyProblem). */
type ReportedType = 'midi' | 'spotify'

/**
 * Live time from start to end of the fade-out, or null when the cue has no natural end (4.3).
 * `reportedDurationMs` is the player's duration, used when the media was never probed.
 */
export function naturalLiveMs(cue: Readonly<Cue>, reportedDurationMs: number | null = null): number | null {
  if (cue.timing.durationMs !== null) return cue.timing.durationMs
  // Spotify plays its playlist (on repeat) until something ends the cue (4.9).
  if (cue.type === 'light' || cue.type === 'spotify') return null
  // A MIDI cue that holds a note lives until something ends it; any other MIDI cue is one message.
  if (cue.type === 'midi') return holdsNote(cue) ? null : 0
  // A playlist loops until released, or (not looping) ends with its last track: the player's `ended`.
  if (cue.type === 'playlist') return null
  const media = cue.media
  if (media === null || media.kind === 'image') return null
  if (cue.type === 'video' && cue.holdLastFrame) return null
  if (cue.loop) return null
  const mediaMs = media.durationMs ?? reportedDurationMs
  let end = cue.outMs ?? mediaMs
  if (end === null) return null
  if (mediaMs !== null) end = Math.min(end, mediaMs)
  return Math.max(0, end - cue.inMs)
}

/**
 * A video with no duration of its own lasts as long as its media (4.3), and that is counted from
 * its first frame on screen, not from the cue's start: the time the output window takes to load
 * and decode is not part of the picture. A cue with `durationMs` is an operator deadline on the
 * show clock and is never moved.
 */
function endsWithItsPicture(cue: Readonly<Cue>): cue is Readonly<VideoCue> {
  return cue.type === 'video' && cue.timing.durationMs === null
}

function isStepStart(scene: Scene, index: number): boolean {
  const cue = scene.cues[index]
  return cue !== undefined && (index === 0 || cue.start.trigger === 'go')
}

function keysOf(i: Instance): string[] {
  return i.cue.type === 'light' ? [...i.owned] : [WHOLE]
}

/** Live instances under one key. A key with nothing live is removed, so the maps hold only what is live. */
type Index<K> = Map<K, Set<Instance>>

function indexAdd<K>(index: Index<K>, key: K, i: Instance): void {
  const set = index.get(key)
  if (set) set.add(i)
  else index.set(key, new Set([i]))
}

function indexDrop<K>(index: Index<K>, key: K, i: Instance): void {
  const set = index.get(key)
  if (set?.delete(i) && set.size === 0) index.delete(key)
}

/** Stacking order of started light instances: start time, then firing order (4.6). */
function byStacking(a: Instance, b: Instance): number {
  return (a.startAt as number) - (b.startAt as number) || a.seq - b.seq
}

/**
 * What runUntil has to do up to `target`: an entry for every transition due by then, soonest first,
 * then oldest instance; taken from `head`. An instance that changes gets a new entry and its old
 * one is left behind: an entry counts only if its instance is live and still due at that time.
 */
interface DueQueue {
  target: number
  list: Array<{ i: Instance; at: number }>
  head: number
}

export function createEngine(initialShow: Show, options: EngineOptions): Engine {
  return new CueEngine(initialShow, options)
}

class CueEngine implements Engine {
  private show: Show
  private readonly opts: EngineOptions
  private readonly instances = new Map<string, Instance>()
  private playhead: { sceneId: string; cueId: string | null } | null = null
  private lightMaster = 1
  private blackout = false
  private errors: EngineError[] = []
  private cursor = Number.NEGATIVE_INFINITY
  /** The time runUntil is advancing to; used to tell players how late a start is. */
  private runTarget = Number.NEGATIVE_INFINITY
  private seq = 0
  private launchSeq = 0
  private lastGoAt: number | null = null
  private changedFlag = false
  private outbox: MediaCommand[] = []
  private midiOutbox: MidiCommand[] = []
  private spotifyOutbox: SpotifyCommand[] = []
  private panicPending = false
  private flushing = false
  /**
   * Live instances by what a starting cue looks them up by, so that a start costs what it meets and
   * not one pass over everything live. Each set is in firing order.
   */
  private readonly byCue: Index<string> = new Map()
  /** Release `scene-change`, by scene; release `cue-start`, by the cue waited for. Until they fade out. */
  private readonly sceneChange: Index<string> = new Map()
  private readonly cueStart: Index<string> = new Map()
  /** Started media with release `replaced` that has not begun its fade-out, by launch. */
  private readonly replacedMedia: { audio: Index<number>; video: Index<number> } = { audio: new Map(), video: new Map() }
  /** Started lights by fixture they still drive; `replaceable` is those of them that give way to a newer cue. */
  private readonly owners: Index<string> = new Map()
  private readonly replaceable: Index<string> = new Map()
  /** Started MIDI cues with release `replaced`, by slot (output port and channel, 4.5). */
  private readonly replaceableMidi: Index<string> = new Map()
  /** Held MIDI notes by (port, channel, note): the note's off goes out when the last of them ends. */
  private readonly heldNotes: Index<string> = new Map()
  /** Started Spotify instances (4.9): a starting one takes all of them over. */
  private readonly liveSpotify = new Set<Instance>()
  /**
   * MIDI and Spotify instances that have started, newest last, so a failure reported after they
   * finished still names its cue.
   */
  private readonly recentMidi = new Map<string, Pick<EngineError, 'cueId' | 'sceneId' | 'name'> & { type: ReportedType }>()
  /** Set while runUntil is working through what is due. */
  private queue: DueQueue | null = null

  constructor(show: Show, opts: EngineOptions) {
    this.show = show
    this.opts = opts
    this.playhead = this.firstStepOfShow()
    this.queuePreload()
  }

  // ---------------------------------------------------------------- public API

  setShow(show: Show, opts: { adopt?: boolean } = {}): void {
    this.command(() => {
      const prev = this.show
      // A document that was opened (or a new one) starts at its first step, even when it carries
      // the id of the show it replaces: Save As copies keep the id.
      const sameShow = opts.adopt !== true && show.id === prev.id
      this.show = show
      const before = JSON.stringify(this.playhead)
      const ph = this.playhead
      if (!sameShow || ph === null) {
        this.playhead = this.firstStepOfShow()
      } else if (ph.cueId !== null) {
        this.playhead = this.revalidatePlayhead(prev, ph.sceneId, ph.cueId)
      } else if (!this.show.scenes.some((s) => s.id === ph.sceneId)) {
        this.playhead = this.firstStepOfShow()
      }
      if (JSON.stringify(this.playhead) !== before) this.queuePreload()
      this.changed()
    })
  }

  tick(nowMs: number): void {
    this.runUntil(nowMs)
    this.flush()
  }

  go(): void {
    this.command((t) => {
      const debounce = this.show.settings.goDebounceMs
      if (this.lastGoAt !== null && t - this.lastGoAt < debounce) {
        this.log('info', 'GO ignored: inside the debounce window')
        return
      }
      this.lastGoAt = t
      for (const a of this.snapshot()) {
        if (a.cue.release.on === 'next-go' && this.instances.has(a.id)) this.releaseInstance(a, t)
      }
      const ph = this.playhead
      if (ph === null || ph.cueId === null) return
      let found = this.findCue(ph.cueId)
      if (!found) return
      if (!found.cue.enabled) {
        // A disabled standby cue (live edit or setPlayhead) is skipped: GO runs the next enabled step.
        const next = this.nextStepAfter(found.sceneIndex, found.cueIndex)
        found = next?.cueId ? this.findCue(next.cueId) : null
        if (!found) {
          this.playhead = next
          this.queuePreload()
          this.changed()
          return
        }
      }
      this.trigger(found.cue, found.scene.id, t, ++this.launchSeq)
      this.playhead = this.nextStepAfter(found.sceneIndex, found.cueIndex)
      this.queuePreload()
      this.changed()
    })
  }

  fire(cueId: string): void {
    this.command((t) => {
      const found = this.findCue(cueId)
      if (!found) {
        this.log('warn', `fire: no cue ${cueId}`)
        return
      }
      this.trigger(found.cue, found.scene.id, t, ++this.launchSeq)
    })
  }

  setPlayhead(cueId: string | null): void {
    this.command(() => {
      if (cueId === null) {
        this.playhead = null
      } else {
        const found = this.findCue(cueId)
        if (!found) {
          this.log('warn', `setPlayhead: no cue ${cueId}`)
          return
        }
        this.playhead = { sceneId: found.scene.id, cueId }
      }
      this.queuePreload()
      this.changed()
    })
  }

  release(instanceId: string, manualFade = false): void {
    this.command((t) => {
      const a = this.instances.get(instanceId)
      if (a) this.releaseInstance(a, t, manualFade)
    })
  }

  stop(instanceId: string): void {
    this.command((t) => {
      const a = this.instances.get(instanceId)
      if (!a) return
      if (a.startAt === null) a.suppressFollowers = true // a cancelled pre-wait does not chain
      this.done(a, t, { sendStop: true })
    })
  }

  stopAll(): void {
    this.command((t) => {
      // No Spotify cue is live, yet music may still play (a pause that failed): the controller
      // pauses what it still tracks, and does nothing when nothing is (4.9). Live ones fade below.
      if (this.liveSpotify.size === 0) this.spotifyOutbox.push({ kind: 'stop-all' })
      const ms = this.show.settings.panicFadeMs
      const all = this.snapshot()
      for (const a of all) a.suppressFollowers = true
      for (const a of all) if (a.startAt === null) this.done(a, t, { sendStop: false })
      // MIDI has no fades: a held note is turned off now, not at the end of the panic fade.
      for (const a of all) if (a.cue.type === 'midi' && this.instances.has(a.id)) this.done(a, t, { sendStop: true })
      const live = all.filter((a) => this.instances.has(a.id))
      // Pass 1: every hold (and pending handoff) becomes the panic fade from where it is, so no
      // later step in this pass can turn a held fixture into a cut.
      for (const a of live) {
        let touched = false
        for (const [k, p] of a.parts) {
          if (p.mode === 'gone') continue
          if (p.mode === 'fade' && p.startAt + p.ms <= t + ms) continue
          a.parts.set(k, { mode: 'fade', from: this.levelOf(a, k, t), startAt: t, ms, curve: a.cue.timing.fadeOutCurve })
          touched = true
        }
        if (touched) {
          if (a.cue.type === 'video') this.sendFadeOut(a, ms, a.cue.timing.fadeOutCurve, true)
          this.changed()
        }
      }
      // Pass 2: the instances' own envelopes.
      for (const a of live) {
        if (!this.instances.has(a.id)) continue
        if (this.hasBaseKeys(a)) {
          if (!(a.fadeOut !== null && a.fadeOut.startAt + a.fadeOut.ms <= t + ms)) {
            this.setFadeOut(a, t, ms, a.cue.timing.fadeOutCurve)
            this.sendFadeOut(a, ms, a.cue.timing.fadeOutCurve, true)
            this.releaseHoldersUnder(a, null, t)
            this.changed()
          }
        }
        this.settle(a, t)
      }
    })
  }

  panic(): void {
    this.command(() => {
      for (const a of this.instances.values()) a.suppressFollowers = true
      // Every held note is turned off, oldest first, before anything else goes.
      for (const a of this.snapshot()) this.releaseNote(a)
      this.instances.clear()
      for (const index of [this.byCue, this.sceneChange, this.cueStart, this.replacedMedia.audio, this.replacedMedia.video, this.owners, this.replaceable, this.replaceableMidi, this.heldNotes]) index.clear()
      this.liveSpotify.clear()
      this.outbox.push({ kind: 'stop-all' })
      this.spotifyOutbox.push({ kind: 'stop-all' })
      this.panicPending = true
      this.changed()
    })
  }

  setLightMaster(level: number): void {
    this.command(() => {
      const v = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : this.lightMaster
      if (v !== this.lightMaster) {
        this.lightMaster = v
        this.changed()
      }
    })
  }

  setBlackout(on: boolean): void {
    this.command(() => {
      if (on !== this.blackout) {
        this.blackout = on
        this.changed()
      }
    })
  }

  /** Advances the engine to `nowMs` (like tick), then mixes. A time behind the engine reads at the engine's time. */
  lightFrame(nowMs: number): Map<string, FixtureState> {
    this.tick(nowMs)
    const t = Number.isFinite(this.cursor) ? Math.max(this.cursor, nowMs) : nowMs
    const out = new Map<string, FixtureState>()
    for (const fixture of this.show.lighting.fixtures) {
      const layers = this.stacked(t, null, this.owners.get(fixture.id))
      out.set(fixture.id, mixLayers(this.fixtureStack(layers, fixture.id, t), this.lightMaster, this.blackout))
    }
    return out
  }

  status(): EngineStatus {
    const t = Number.isFinite(this.cursor) ? this.cursor : this.opts.clock()
    const instances: InstanceStatus[] = [...this.instances.values()]
      .sort((a, b) => a.seq - b.seq)
      .map((i) => this.instanceStatus(i, t))
    return {
      playhead: this.playhead ? { ...this.playhead } : null,
      instances,
      lightMaster: this.lightMaster,
      blackout: this.blackout,
      errors: this.errors.map((e) => ({ ...e })),
    }
  }

  handleMediaEvent(e: MediaEvent): void {
    this.command((t) => {
      const a = this.instances.get(e.instanceId)
      if (!a) return // stale: the instance already finished
      if (a.cue.type === 'midi' || a.cue.type === 'spotify') return // no player window ever plays these
      switch (e.kind) {
        case 'started':
          if (endsWithItsPicture(a.cue)) this.scheduleFromFirstFrame(a, t, e.durationMs, e.positionMs ?? null)
          else this.adoptReportedDuration(a, e.durationMs)
          return
        case 'ended':
          if (a.cue.type === 'video' && a.cue.holdLastFrame) return
          // A layer-0 video being handed over leaves only through `stopped`, the safety stop or a fade-out.
          if (a.parts.has(WHOLE)) return
          if (isMedia(a.cue) && a.cue.media?.kind === 'image') return
          this.done(a, t, { sendStop: false })
          return
        case 'stopped':
          a.exitSent = true
          this.done(a, t, { sendStop: false })
          return
        case 'error':
          this.fail(a, e.message, t)
          return
        case 'warning':
          this.report(a, e.message, t, true)
          this.log('warn', `cue "${a.cue.name}" (${a.cue.id}): ${e.message}`)
          this.changed()
          return
        case 'track':
          if (a.cue.type !== 'playlist') return
          a.track = { name: e.name, number: e.index + 1, count: e.count }
          this.changed()
          return
      }
    })
  }

  skip(instanceId: string): void {
    this.command(() => {
      const a = this.instances.get(instanceId)
      // Only a playlist that is playing and not leaving: a skip during its fade-out is ignored.
      if (!a || a.cue.type !== 'playlist' || a.startAt === null || a.fadeOut !== null || !a.playSent || a.exitSent) return
      this.outbox.push({ kind: 'skip', instanceId })
    })
  }

  midiProblem(instanceId: string, message: string, severity: 'error' | 'warning'): void {
    this.reportedProblem('midi', instanceId, message, severity)
  }

  spotifyProblem(instanceId: string, message: string, severity: 'error' | 'warning'): void {
    this.reportedProblem('spotify', instanceId, message, severity)
  }

  private reportedProblem(type: ReportedType, instanceId: string, message: string, severity: 'error' | 'warning'): void {
    this.command((t) => {
      const a = this.instances.get(instanceId)
      if (a !== undefined) {
        if (a.cue.type !== type) return
        if (severity === 'error') this.fail(a, message, t)
        else {
          this.report(a, message, t, true)
          this.log('warn', `cue "${a.cue.name}" (${a.cue.id}): ${message}`)
          this.changed()
        }
        return
      }
      const recent = this.recentMidi.get(instanceId)
      if (recent === undefined || recent.type !== type || this.errors.some((e) => e.instanceId === instanceId && e.message === message)) return
      const info = { cueId: recent.cueId, sceneId: recent.sceneId, name: recent.name }
      this.errors.push({ instanceId, ...info, message, atMs: t, ...(severity === 'warning' ? { warning: true } : {}) })
      if (this.errors.length > MAX_ERRORS) this.errors = this.errors.slice(-MAX_ERRORS)
      this.log('warn', `cue "${info.name}" (${info.cueId}): ${message}`)
      this.changed()
    })
  }

  activeCues(): readonly Cue[] {
    return [...this.instances.values()].map((i) => i.cue as Cue)
  }

  // ---------------------------------------------------------------- command plumbing

  private now(): number {
    const c = this.opts.clock()
    return Number.isFinite(this.cursor) ? Math.max(c, this.cursor) : c
  }

  /** Bring the engine up to the clock, run the mutation, process anything now due, then deliver output. */
  private command(fn: (t: number) => void): void {
    const t = this.now()
    this.runUntil(t)
    this.runTarget = t
    fn(t)
    this.runUntil(t)
    this.flush()
  }

  private flush(): void {
    if (this.flushing) return
    this.flushing = true
    try {
      for (let guard = 0; guard < 1_000; guard++) {
        if (this.outbox.length === 0 && this.midiOutbox.length === 0 && this.spotifyOutbox.length === 0 && !this.changedFlag && !this.panicPending) break
        const cmds = this.outbox
        this.outbox = []
        for (const cmd of cmds) this.safeCall('onMediaCommand', () => this.opts.onMediaCommand?.(cmd))
        const midi = this.midiOutbox
        this.midiOutbox = []
        for (const cmd of midi) this.safeCall('onMidiCommand', () => this.opts.onMidiCommand?.(cmd))
        const spotify = this.spotifyOutbox
        this.spotifyOutbox = []
        for (const cmd of spotify) this.safeCall('onSpotifyCommand', () => this.opts.onSpotifyCommand?.(cmd))
        if (this.panicPending) {
          this.panicPending = false
          this.safeCall('onPanic', () => this.opts.onPanic?.())
        }
        if (this.changedFlag) {
          this.changedFlag = false
          this.safeCall('onChange', () => this.opts.onChange?.())
        }
      }
    } finally {
      this.flushing = false
    }
  }

  private safeCall(name: string, fn: () => void): void {
    try {
      fn()
    } catch (err) {
      this.log('error', `${name} listener threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
    }
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    this.opts.log?.(level, message)
  }

  private changed(): void {
    this.changedFlag = true
  }

  /** The live instances, oldest first (instances are only ever added with the next `seq`, so the map is in that order). */
  private snapshot(): Instance[] {
    return [...this.instances.values()]
  }

  // ---------------------------------------------------------------- show lookups

  private findCue(cueId: string, show: Show = this.show): { cue: Cue; scene: Scene; sceneIndex: number; cueIndex: number } | null {
    const scenes = show.scenes
    for (let s = 0; s < scenes.length; s++) {
      const scene = scenes[s] as Scene
      const c = scene.cues.findIndex((q) => q.id === cueId)
      if (c >= 0) return { cue: scene.cues[c] as Cue, scene, sceneIndex: s, cueIndex: c }
    }
    return null
  }

  private firstStepOf(scene: Scene): string | null {
    for (let i = 0; i < scene.cues.length; i++) {
      const cue = scene.cues[i] as Cue
      if (isStepStart(scene, i) && cue.enabled) return cue.id
    }
    return null
  }

  private firstStepOfShow(): { sceneId: string; cueId: string | null } | null {
    for (const scene of this.show.scenes) {
      const cueId = this.firstStepOf(scene)
      if (cueId !== null) return { sceneId: scene.id, cueId }
    }
    const first = this.show.scenes[0]
    return first ? { sceneId: first.id, cueId: null } : null
  }

  /** The next enabled step in the same scene after `cueIndex`, or null. */
  private nextStepInScene(scene: Scene, cueIndex: number): string | null {
    for (let i = cueIndex + 1; i < scene.cues.length; i++) {
      const cue = scene.cues[i] as Cue
      if (cue.enabled && cue.start.trigger === 'go') return cue.id
    }
    return null
  }

  private nextStepAfter(sceneIndex: number, cueIndex: number): { sceneId: string; cueId: string | null } | null {
    const scene = this.show.scenes[sceneIndex]
    if (!scene) return this.firstStepOfShow()
    const inScene = this.nextStepInScene(scene, cueIndex)
    if (inScene !== null) return { sceneId: scene.id, cueId: inScene }
    if (this.show.settings.autoAdvanceScenes) {
      for (let s = sceneIndex + 1; s < this.show.scenes.length; s++) {
        const next = this.show.scenes[s] as Scene
        const cueId = this.firstStepOf(next)
        if (cueId !== null) return { sceneId: next.id, cueId }
      }
    }
    return { sceneId: scene.id, cueId: null }
  }

  /**
   * After a live edit: keep the standby cue if it still exists and is enabled (following it to
   * another scene if it moved). If it was disabled, stand by on the next enabled step of its scene;
   * if it was deleted, on the next surviving step after where it was. Otherwise park at the end of
   * that scene. Only when the scene itself is gone does standby go back to the start of the show.
   */
  private revalidatePlayhead(prev: Show, sceneId: string, cueId: string): { sceneId: string; cueId: string | null } | null {
    const found = this.findCue(cueId)
    if (found && found.cue.enabled) return { sceneId: found.scene.id, cueId }
    if (found) {
      const next = this.nextStepInScene(found.scene, found.cueIndex)
      return { sceneId: found.scene.id, cueId: next }
    }
    const scene = this.show.scenes.find((s) => s.id === sceneId)
    if (!scene) return this.firstStepOfShow()
    const oldScene = prev.scenes.find((s) => s.id === sceneId)
    const oldIndex = oldScene ? oldScene.cues.findIndex((c) => c.id === cueId) : -1
    if (oldScene && oldIndex >= 0) {
      for (let i = oldIndex + 1; i < oldScene.cues.length; i++) {
        const survivor = scene.cues.findIndex((c) => c.id === (oldScene.cues[i] as Cue).id)
        if (survivor >= 0 && isStepStart(scene, survivor) && (scene.cues[survivor] as Cue).enabled) {
          return { sceneId, cueId: (scene.cues[survivor] as Cue).id }
        }
      }
    }
    return { sceneId, cueId: null }
  }

  private queuePreload(): void {
    const ph = this.playhead
    const cueIds: string[] = []
    if (ph !== null && ph.cueId !== null) {
      const found = this.findCue(ph.cueId)
      if (found) {
        const cues = found.scene.cues
        for (let i = found.cueIndex; i < cues.length; i++) {
          const cue = cues[i] as Cue
          if (i > found.cueIndex && cue.start.trigger === 'go') break
          if (cue.enabled && isMedia(cue) && cue.media !== null) cueIds.push(cue.id)
        }
      }
    }
    this.outbox.push({ kind: 'preload', cueIds })
  }

  // ---------------------------------------------------------------- triggering and chaining

  /**
   * Trigger `first` and everything that starts with it: its with-previous followers, and whatever
   * follows a disabled cue. One loop, however long the group is (a show may hold any number of
   * cues): the whole group is installed by the one GO or fire() that launched it.
   */
  private trigger(first: Cue, sceneId: string, t: number, launchId: number): void {
    const scene = this.show.scenes.find((s) => s.id === sceneId)
    let index = scene ? scene.cues.findIndex((q) => q.id === first.id) : -1
    for (let cue: Cue | null = first; cue !== null; ) {
      // Firing a cue that already has a live instance restarts it. Audio and video: the old instance
      // is cut. Light: the new instance takes the old one's fixtures over when it starts, dipless
      // (4.5); a pending pre-wait is simply cancelled. A restart is not the cue finishing, so the old
      // instance never chains its after-previous follower.
      for (const a of [...(this.byCue.get(cue.id) ?? [])]) {
        if (!this.instances.has(a.id)) continue
        a.suppressFollowers = true
        // A started Spotify cue plays on until the new instance starts and takes it over (no pause gap).
        if ((a.cue.type !== 'light' && a.cue.type !== 'spotify') || a.startAt === null) this.done(a, t, { sendStop: true })
      }
      const next: Cue | undefined = scene && index >= 0 ? scene.cues[index + 1] : undefined
      const follower: Cue | null = next !== undefined && next.start.trigger !== 'go' ? next : null
      let startsNow: boolean
      if (!cue.enabled) {
        // Disabled: treated as started and finished instantly, so both kinds of follower trigger now.
        startsNow = follower !== null
      } else {
        const inst: Instance = {
          id: `inst-${++this.seq}`,
          seq: this.seq,
          launchId,
          cue: deepFreeze(structuredClone(cue)),
          sceneId,
          triggerAt: t,
          startAt: null,
          fadeInMs: 0,
          naturalFadeOutMs: 0,
          naturalFadeOutAt: null,
          endAt: null,
          fullReached: false,
          fadeOut: null,
          parts: new Map(),
          owned: new Set(cue.type === 'light' ? Object.keys(cue.look) : []),
          floors: new Map(),
          followerCueId: follower?.start.trigger === 'after-previous' ? follower.id : null,
          suppressFollowers: false,
          playSent: false,
          lateByMs: 0,
          awaitsFirstFrame: false,
          exitSent: false,
          midiPort: null,
          noteKey: null,
          track: null,
        }
        this.instances.set(inst.id, inst)
        indexAdd(this.byCue, cue.id, inst)
        if (cue.release.on === 'scene-change') indexAdd(this.sceneChange, sceneId, inst)
        else if (cue.release.on === 'cue-start') indexAdd(this.cueStart, cue.release.cueId, inst)
        this.touched(inst)
        this.changed()
        startsNow = follower?.start.trigger === 'with-previous'
      }
      cue = startsNow ? follower : null
      index++
    }
  }

  // ---------------------------------------------------------------- the event loop

  private runUntil(target: number): void {
    if (!Number.isFinite(target)) return
    this.runTarget = Number.isFinite(this.cursor) ? Math.max(this.cursor, target) : target
    // What is due is listed once and taken in order: the soonest transition first, the oldest
    // instance first on a tie. Whatever a step changes or installs is listed again as it happens.
    const outer = this.queue
    const q = (this.queue = this.dueBy(target))
    try {
      for (let steps = 0; ; ) {
        const next = q.list[q.head]
        if (next === undefined) break
        const best = next.i
        if (!this.instances.has(best.id) || this.nextDue(best) !== next.at) {
          q.head++
          this.touched(best) // it left, or moved since it was listed
          continue
        }
        if (steps >= MAX_STEPS_PER_CALL) {
          this.log('error', `event loop exceeded ${MAX_STEPS_PER_CALL} steps; deferring the rest to the next tick`)
          break
        }
        q.head++
        steps++
        const t = Number.isFinite(this.cursor) ? Math.max(this.cursor, next.at) : next.at
        this.cursor = t
        this.advance(best, t)
        this.touched(best)
      }
    } finally {
      // Only a listener calling back into the engine from inside a step gets here with an outer list.
      this.queue = outer
      if (outer !== null) {
        outer.list = this.dueBy(outer.target).list
        outer.head = 0
      }
    }
    if (!Number.isFinite(this.cursor) || target > this.cursor) this.cursor = target
  }

  private dueBy(target: number): DueQueue {
    const list: DueQueue['list'] = []
    for (const i of this.instances.values()) {
      const at = this.nextDue(i)
      if (at <= target) list.push({ i, at })
    }
    list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.i.seq - b.i.seq))
    return { target, list, head: 0 }
  }

  /**
   * `a` was installed, or changed in a way that can move its next transition: if runUntil is at
   * work and that transition is due by its target, list it. Every such change calls this.
   */
  private touched(a: Instance): void {
    const q = this.queue
    if (q === null || !this.instances.has(a.id)) return
    const at = this.nextDue(a)
    if (!(at <= q.target)) return
    let lo = q.head
    let hi = q.list.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const e = q.list[mid] as DueQueue['list'][number]
      if (e.at < at || (e.at === at && e.i.seq < a.seq)) lo = mid + 1
      else hi = mid
    }
    const there = q.list[lo]
    if (there === undefined || there.i !== a || there.at !== at) q.list.splice(lo, 0, { i: a, at })
  }

  /** Whether the instance's own envelope still drives anything. */
  private hasBaseKeys(i: Instance): boolean {
    return i.cue.type === 'light' ? i.owned.size > 0 : !i.parts.has(WHOLE)
  }

  /** Media natural end applies unless a layer-0 handoff has taken the instance over. */
  private mediaEndAt(i: Instance): number | null {
    return i.cue.type !== 'light' && !i.parts.has(WHOLE) ? i.endAt : null
  }

  private nextDue(i: Instance): number {
    if (i.startAt === null) return i.triggerAt + i.cue.timing.preWaitMs
    let due = Number.POSITIVE_INFINITY
    for (const p of i.parts.values()) {
      if (p.mode === 'fade') due = Math.min(due, p.startAt + p.ms)
      else if (p.mode === 'handoff') due = Math.min(due, p.deadline)
    }
    const mediaEnd = this.mediaEndAt(i)
    if (mediaEnd !== null) due = Math.min(due, mediaEnd)
    if (!this.hasBaseKeys(i)) return due
    if (!i.fullReached && i.fadeOut === null) due = Math.min(due, i.startAt + i.fadeInMs)
    if (i.fadeOut !== null) due = Math.min(due, i.fadeOut.startAt + i.fadeOut.ms)
    else if (i.naturalFadeOutAt !== null) due = Math.min(due, i.naturalFadeOutAt)
    if (i.endAt !== null) due = Math.min(due, i.endAt)
    return due
  }

  private advance(i: Instance, t: number): void {
    if (i.startAt === null) {
      this.start(i, t)
      return
    }
    for (const [k, p] of i.parts) {
      if (p.mode === 'fade' && p.startAt + p.ms <= t) {
        i.parts.set(k, { mode: 'gone' })
        this.changed()
      } else if (p.mode === 'handoff' && p.deadline <= t) {
        // The output window never confirmed the handoff: cut.
        this.log('warn', `no handoff from the player for ${i.id}; cutting it`)
        if (i.playSent && !i.exitSent) {
          this.outbox.push({ kind: 'stop', instanceId: i.id })
          i.exitSent = true
        }
        i.parts.set(k, { mode: 'gone' })
        this.changed()
      }
    }
    const mediaEnd = this.mediaEndAt(i)
    if (mediaEnd !== null && t >= mediaEnd) {
      this.done(i, t, { sendStop: true })
      return
    }
    if (this.hasBaseKeys(i)) {
      if (!i.fullReached && i.fadeOut === null && t >= i.startAt + i.fadeInMs) this.reachFull(i, t)
      if (!this.instances.has(i.id)) return
      const fadeEnded = i.fadeOut !== null && t >= i.fadeOut.startAt + i.fadeOut.ms
      const ended = i.endAt !== null && t >= i.endAt
      if (fadeEnded || ended) {
        this.done(i, t, { sendStop: true })
        return
      } else if (i.fadeOut === null && i.naturalFadeOutAt !== null && t >= i.naturalFadeOutAt) {
        this.beginFadeOut(i, t, i.naturalFadeOutMs, i.cue.timing.fadeOutCurve)
      }
    }
    this.settle(i, t)
  }

  /** Finish the instance once nothing of it contributes any more. */
  private settle(i: Instance, t: number): void {
    if (!this.instances.has(i.id) || i.startAt === null) return
    const anyLeft = i.cue.type === 'light' ? i.owned.size > 0 : i.parts.get(WHOLE)?.mode !== 'gone'
    if (!anyLeft) this.done(i, t, { sendStop: true })
  }

  private start(i: Instance, t: number): void {
    i.startAt = t
    const cue = i.cue
    if (cue.type === 'midi') {
      this.startMidi(i, cue, t)
      return
    }
    if (cue.type === 'spotify') {
      this.startSpotify(i, cue, t)
      return
    }
    if (isMedia(cue) && cue.media === null) {
      this.fail(i, 'No media file', t)
      return
    }
    if (cue.type === 'playlist' && cue.folder === null) {
      this.fail(i, 'No folder chosen', t)
      return
    }
    // A video that ends with its media is scheduled when its first frame is reported.
    i.awaitsFirstFrame = endsWithItsPicture(cue)
    this.plan(i, naturalLiveMs(cue), !i.awaitsFirstFrame)
    this.changed()

    this.applyStartReleases(i, t)
    if (!this.instances.has(i.id)) return
    const givesWay = i.cue.release.on === 'replaced' && i.fadeOut === null
    if (i.cue.type === 'light') {
      for (const f of i.owned) {
        indexAdd(this.owners, f, i)
        if (givesWay) indexAdd(this.replaceable, f, i)
      }
      this.takeOverLights(i, t)
    } else if (givesWay) {
      const slot = mediaSlot(i.cue)
      if (slot !== null) indexAdd(this.replacedMedia[slot], i.launchId, i)
    }

    if (isPlayed(cue)) {
      // Only a video is ever held under another instance (replace()).
      const replaces =
        cue.type !== 'video'
          ? []
          : [...this.instances.values()]
              .filter((h) => {
                const p = h.parts.get(WHOLE)
                return h !== i && p !== undefined && (p.mode === 'hold' || p.mode === 'handoff') && p.under === i.id
              })
              .map((h) => h.id)
      i.lateByMs = Math.max(0, this.runTarget - t)
      this.outbox.push({
        kind: 'play',
        instanceId: i.id,
        cue: cue as PlayedCue,
        fadeInMs: i.fadeInMs,
        fadeInCurve: cue.timing.fadeInCurve,
        lateByMs: i.lateByMs,
        replaces,
      })
      i.playSent = true
    }
    if (i.fadeInMs <= 0) this.reachFull(i, t)
    this.settle(i, t) // an empty look has nothing to show
  }

  /**
   * A MIDI cue starts (4.7): it ends whatever it replaces in its slot first (so an old note's off
   * goes out before the new message), then sends its message. A note with `offAtEnd` stays live
   * until something ends it; anything else is one message and finishes at once, unless it has a
   * duration of its own. MIDI has no fades.
   */
  private startMidi(i: Instance, cue: Readonly<MidiCue>, t: number): void {
    const port = midiPortOf(cue, this.show.settings)
    if (port === null) {
      this.fail(i, 'No MIDI output chosen', t)
      return
    }
    i.midiPort = port
    // The oldest finished one goes; a cue still live keeps its entry however long it is held.
    this.remember(i, 'midi')
    this.plan(i, naturalLiveMs(cue), true)
    this.changed()
    this.applyStartReleases(i, t)
    if (!this.instances.has(i.id)) return
    const bytes = midiBytes(cue.message)
    if (bytes !== null) this.midiOutbox.push({ kind: 'send', instanceId: i.id, port, bytes })
    if (holdsNote(cue) && cue.message.kind === 'note') {
      i.noteKey = midiNoteKey(port, cue.message)
      indexAdd(this.heldNotes, i.noteKey, i)
    }
    if (cue.release.on === 'replaced') indexAdd(this.replaceableMidi, midiSlot(port, cue.message.channel), i)
    this.reachFull(i, t)
    if (i.endAt !== null && i.endAt <= t) this.done(i, t, { sendStop: true })
  }

  /**
   * A Spotify cue starts (4.9): its start releases apply, then it takes over every other started
   * Spotify cue (one account plays one thing; whatever their release rule, including one fading
   * out), which ends at once without being paused, and the controller is told to start it. Its
   * level follows the usual envelope; the controller steps Spotify's volume along it.
   */
  private startSpotify(i: Instance, cue: Readonly<SpotifyCue>, t: number): void {
    this.remember(i, 'spotify')
    this.plan(i, naturalLiveMs(cue), true)
    this.changed()
    this.applyStartReleases(i, t)
    if (!this.instances.has(i.id)) return
    const takesOver: string[] = []
    for (const a of [...this.liveSpotify]) {
      if (a === i || !this.instances.has(a.id)) continue
      takesOver.push(a.id)
      a.exitSent = true // the new cue's start switches what plays: no pause for the old one
      this.done(a, t, { sendStop: false })
    }
    if (!this.instances.has(i.id)) return // a follower of a taken-over cue restarted this one
    this.liveSpotify.add(i)
    this.spotifyOutbox.push({ kind: 'start', instanceId: i.id, cue, fadeInMs: i.fadeInMs, fadeInCurve: cue.timing.fadeInCurve, takesOver })
    i.playSent = true
    if (i.fadeInMs <= 0) this.reachFull(i, t)
    if (i.endAt !== null && i.endAt <= t) this.done(i, t, { sendStop: true })
  }

  /** Keep the instance's cue for problems reported after it finished (the oldest finished one goes). */
  private remember(i: Instance, type: ReportedType): void {
    this.recentMidi.set(i.id, { cueId: i.cue.id, sceneId: i.sceneId, name: i.cue.name, type })
    if (this.recentMidi.size > MAX_RECENT_MIDI) {
      for (const id of this.recentMidi.keys()) {
        if (this.instances.has(id)) continue
        this.recentMidi.delete(id)
        break
      }
    }
  }

  /** The instance's held note, if any, is no longer held by it: the off goes out when nobody else holds that note. */
  private releaseNote(a: Instance): void {
    const key = a.noteKey
    if (key === null) return
    a.noteKey = null
    indexDrop(this.heldNotes, key, a)
    if (this.heldNotes.has(key) || a.cue.type !== 'midi' || a.midiPort === null) return
    const bytes = midiBytes(a.cue.message, true)
    if (bytes !== null) this.midiOutbox.push({ kind: 'send', instanceId: a.id, port: a.midiPort, bytes })
  }

  /**
   * Fit the fades to a live time (4.3), scaling fades that do not fit, and (with `schedule`) set the
   * natural fade-out and end on the show clock from the cue's start.
   */
  private plan(i: Instance, live: number | null, schedule: boolean): void {
    // MIDI has no fades (4.7): whatever the cue's timing says, it starts and ends at once.
    const midi = i.cue.type === 'midi'
    let fi = midi ? 0 : i.cue.timing.fadeInMs
    let fo = midi ? 0 : i.cue.timing.fadeOutMs
    if (live !== null && fi + fo > live) {
      const k = fi + fo > 0 ? live / (fi + fo) : 0
      fi *= k
      fo *= k
    }
    i.fadeInMs = fi
    i.naturalFadeOutMs = fo
    if (schedule && live !== null && i.startAt !== null) {
      i.endAt = i.startAt + live
      i.naturalFadeOutAt = i.endAt - fo
    }
  }

  /** The player reported a duration for media that was never probed: schedule the natural end now. */
  private adoptReportedDuration(i: Instance, durationMs: number | null): void {
    if (durationMs === null || i.startAt === null || i.endAt !== null || !isMedia(i.cue)) return
    if (i.cue.media?.durationMs !== null) return
    const live = naturalLiveMs(i.cue, durationMs)
    if (live === null) return
    // The fade-in is already running with its length; only the fade-out has to fit what is left.
    i.endAt = i.startAt + live
    i.naturalFadeOutMs = Math.min(i.cue.timing.fadeOutMs, Math.max(0, live - i.fadeInMs))
    i.naturalFadeOutAt = i.endAt - i.naturalFadeOutMs
    this.changed()
  }

  /**
   * The output window put the first frame of a video up (4.3): its natural fade-out and end are
   * counted from now, over the part of the cue's region that is still to play. `positionMs` is where
   * in the file that frame is; a player that does not say (the simulated one) started at the in
   * point plus the late-start seek. Nothing else moves: the fade-in, the releases and the followers
   * that start with the cue stay on the show clock from the cue's start.
   */
  private scheduleFromFirstFrame(i: Instance, t: number, durationMs: number | null, positionMs: number | null): void {
    if (!i.awaitsFirstFrame || !endsWithItsPicture(i.cue)) return // already scheduled: a repeated `started` moves nothing
    i.awaitsFirstFrame = false
    const cue = i.cue
    const live = naturalLiveMs(cue, durationMs)
    if (live === null) return // holds its last frame, loops, an image, or a length nobody knows
    // Media that was never probed: the fade-in is already running with its length; the fade-out fits what is left.
    if (cue.media?.durationMs === null) i.naturalFadeOutMs = Math.min(cue.timing.fadeOutMs, Math.max(0, live - i.fadeInMs))
    const played = positionMs !== null ? positionMs - cue.inMs : lateOffsetMs(i.lateByMs)
    i.endAt = t + Math.max(0, live - Math.max(0, played))
    i.naturalFadeOutAt = i.endAt - i.naturalFadeOutMs
    this.changed()
  }

  // ---------------------------------------------------------------- release rules (4.4, 4.5)

  /** "Starts" = leaves prewait. Apply scene-change, cue-start and replaced rules for the starting cue b. */
  private applyStartReleases(b: Instance, t: number): void {
    for (const a of this.releasedBy(b)) {
      if (a === b || !this.instances.has(a.id)) continue
      const r = a.cue.release
      if (r.on === 'scene-change') {
        if (a.sceneId !== b.sceneId) this.releaseInstance(a, t)
      } else if (r.on === 'cue-start') {
        if (r.cueId === b.cue.id) this.releaseInstance(a, t)
      } else if (r.on === 'replaced') {
        if (a.startAt !== null && a.fadeOut === null) this.replace(a, b, t)
      }
    }
  }

  /**
   * The live instances whose release rule the start of `b` can meet, oldest first. Everything else
   * live is left alone: other rules, the same scene, and `replaced` media of b's own launch or of a
   * kind b does not replace (see replace()).
   */
  private releasedBy(b: Instance): Instance[] {
    const out: Instance[] = []
    for (const [sceneId, set] of this.sceneChange) if (sceneId !== b.sceneId) for (const a of set) out.push(a)
    for (const a of this.cueStart.get(b.cue.id) ?? []) out.push(a)
    const slot = mediaSlot(b.cue)
    if (slot === 'video' || (slot === 'audio' && b.cue.release.on === 'replaced')) {
      for (const [launchId, set] of this.replacedMedia[slot]) if (launchId !== b.launchId) for (const a of set) out.push(a)
    }
    if (b.cue.type === 'midi' && b.midiPort !== null) {
      for (const a of this.replaceableMidi.get(midiSlot(b.midiPort, b.cue.message.channel)) ?? []) if (a.launchId !== b.launchId) out.push(a)
    }
    return out.sort((x, y) => x.seq - y.seq)
  }

  /** Take `a` out of the index of its release rule (`scene-change` and `cue-start` go in when installed, `replaced` when started). */
  private unindexRelease(a: Instance): void {
    const r = a.cue.release
    if (r.on === 'scene-change') indexDrop(this.sceneChange, a.sceneId, a)
    else if (r.on === 'cue-start') indexDrop(this.cueStart, r.cueId, a)
    else if (r.on !== 'replaced' || a.cue.type === 'spotify') return // a Spotify cue is only ever taken over (startSpotify)
    else if (a.cue.type === 'midi') {
      if (a.midiPort !== null) indexDrop(this.replaceableMidi, midiSlot(a.midiPort, a.cue.message.channel), a)
    } else if (a.cue.type !== 'light') {
      const slot = mediaSlot(a.cue)
      if (slot !== null) indexDrop(this.replacedMedia[slot], a.launchId, a)
    } else for (const f of a.owned) indexDrop(this.replaceable, f, a)
  }

  /**
   * Of `sets`, the light instances started by `t`, in stacking order (bottom first). With `c`, only
   * those stacked under it: exactly the layers the live frame has under it.
   */
  private stacked(t: number, c: Instance | null, ...sets: Array<ReadonlySet<Instance> | undefined>): Instance[] {
    const at = c === null ? Number.POSITIVE_INFINITY : (c.startAt as number)
    const out = new Set<Instance>()
    for (const set of sets) {
      if (set === undefined) continue
      for (const a of set) {
        if (a.startAt !== null && a.startAt <= t && (a.startAt < at || (c !== null && a.startAt === at && a.seq < c.seq))) out.add(a)
      }
    }
    return [...out].sort(byStacking)
  }

  private replace(a: Instance, b: Instance, t: number): void {
    const ac = a.cue
    const bc = b.cue
    // Media launched together (one GO or fire() and its followers) never replace each other.
    if (a.launchId === b.launchId) return
    if (ac.type === 'midi' && bc.type === 'midi') {
      // Same slot (releasedBy only offers those): A ends now, so its note's off goes out before B's message.
      if (a.midiPort === b.midiPort && ac.message.channel === bc.message.channel) this.done(a, t, { sendStop: true })
      return
    }
    if (mediaSlot(ac) === 'audio' && mediaSlot(bc) === 'audio') {
      if (bc.release.on === 'replaced') this.beginFadeOut(a, t, ac.timing.fadeOutMs, ac.timing.fadeOutCurve)
      return
    }
    if (ac.type === 'video' && bc.type === 'video') {
      if (ac.outputId !== bc.outputId || ac.layer !== bc.layer || a.parts.has(WHOLE)) return
      if (ac.layer >= 1) {
        this.beginFadeOut(a, t, ac.timing.fadeOutMs, ac.timing.fadeOutCurve)
        return
      }
      // Layer 0: A holds underneath until the output window hands over (see MediaCommand.play.replaces).
      a.parts.set(WHOLE, { mode: 'hold', level: this.baseLevel(a, t), under: b.id })
      this.touched(a)
      this.transferHolders(a, WHOLE, b)
      this.changed()
    }
  }

  /**
   * Light takeover (4.5): for each fixture C sets, every older instance C replaces there (release
   * `replaced`, or an earlier instance of the same cue being re-fired) loses that fixture at once.
   * What was underneath C at this instant is frozen into one floor value under C, so nothing jumps;
   * the floor goes when C reaches full. An instance left with no fixtures finishes.
   */
  private takeOverLights(c: Instance, t: number): void {
    if (c.cue.type !== 'light') return
    const victims = new Set<Instance>()
    const sameCue = this.byCue.get(c.cue.id)
    for (const f of Object.keys(c.cue.look)) {
      const losing = this.stacked(t, c, this.replaceable.get(f), sameCue).filter(
        (a) => a.owned.has(f) && (a.cue.id === c.cue.id || (a.cue.release.on === 'replaced' && a.fadeOut === null)),
      )
      if (losing.length === 0) continue
      // Only an instance that still drives the fixture has a layer (or a floor) on it.
      if (c.fadeInMs > 0) c.floors.set(f, mixRaw(this.fixtureStack(this.stacked(t, c, this.owners.get(f)), f, t)))
      for (const a of losing) {
        a.owned.delete(f)
        indexDrop(this.owners, f, a)
        indexDrop(this.replaceable, f, a)
        this.touched(a)
        a.floors.delete(f)
        victims.add(a)
      }
    }
    for (const a of victims) {
      // A re-fired cue whose look lost fixtures since: the old instance fades out what remains.
      if (a.cue.id === c.cue.id && a.owned.size > 0) this.beginFadeOut(a, t, a.cue.timing.fadeOutMs, a.cue.timing.fadeOutCurve)
      this.changed()
      this.settle(a, t)
    }
  }

  /**
   * The mix stack of fixture `f` at `t` for `layers` (already in stacking order). The live frame and
   * every floor are built by this one function, so a floor is always exactly what was on stage.
   */
  private fixtureStack(layers: readonly Instance[], f: string, t: number): MixLayer[] {
    const stack: MixLayer[] = []
    for (const layer of layers) this.pushLayers(stack, layer, f, t)
    return stack
  }

  /**
   * Start (or restart, e.g. stopAll shortening a longer fade) the instance's own fade-out from where
   * it is now: its level and its floors' weight both continue from their current values.
   */
  private setFadeOut(a: Instance, t: number, ms: number, curve: Curve): void {
    a.fadeOut = { startAt: t, from: this.baseLevel(a, t), floorFrom: this.floorWeight(a, t), ms, curve }
    // On its way out, no release rule can do anything more to it, and a newer cue no longer replaces it.
    this.unindexRelease(a)
    this.touched(a)
  }

  /** The layers instance `i` contributes to fixture `f` at `t`, bottom first: its floor, then its own look. */
  private pushLayers(stack: MixLayer[], i: Instance, f: string, t: number): void {
    if (i.cue.type !== 'light' || i.startAt === null || i.startAt > t) return
    const floor = i.floors.get(f)
    if (floor !== undefined) stack.push({ floor, weight: this.floorWeight(i, t) })
    if (!i.owned.has(f)) return
    const entry = own(i.cue.look, f)
    if (entry !== undefined) stack.push({ entry, weight: this.baseLevel(i, t) })
  }

  /**
   * A floor is held at 1 under its cue, and fades with the cue (its time and curve) if the cue
   * leaves, continuing from the weight it had when the current fade-out began.
   */
  private floorWeight(i: Instance, t: number): number {
    if (i.fadeOut === null) return 1
    if (t < i.fadeOut.startAt) return i.fadeOut.floorFrom
    return Math.max(0, fadeOutLevel(i.fadeOut.curve, i.fadeOut.floorFrom, t - i.fadeOut.startAt, i.fadeOut.ms))
  }

  /** Release = start the fade-out now over the cue's own fade-out (or cancel a pending pre-wait). */
  private releaseInstance(a: Instance, t: number, manualFade = false): void {
    if (a.startAt === null) {
      a.suppressFollowers = true // the operator moved on: a cancelled pre-wait does not chain
      this.done(a, t, { sendStop: false })
      return
    }
    const programmed = a.cue.timing.fadeOutMs
    // Manual Fade out promises an audible/visible fade even on a cut-programmed cue.
    // Scripted releases, natural ends, the explicit Cut button and MIDI semantics are unchanged.
    this.beginFadeOut(a, t, manualFade && programmed === 0 ? 750 : programmed, a.cue.timing.fadeOutCurve)
  }

  /** The instance leaves: its own envelope fades and its held keys fade from where they are held. */
  private beginFadeOut(a: Instance, t: number, ms: number, curve: Curve): void {
    if (a.cue.type === 'midi') {
      // No fades for MIDI: any release ends it now (and turns its note off).
      this.done(a, t, { sendStop: true })
      return
    }
    let touched = false
    for (const [k, p] of a.parts) {
      if (p.mode !== 'hold' && p.mode !== 'handoff') continue
      a.parts.set(k, { mode: 'fade', from: p.level, startAt: t, ms, curve })
      this.touched(a)
      touched = true
    }
    const base = this.hasBaseKeys(a) && a.fadeOut === null
    if (base) {
      this.setFadeOut(a, t, ms, curve)
      touched = true
    }
    if (!touched) return
    if (isPlayedOutside(a.cue)) {
      if (ms <= 0) {
        this.done(a, t, { sendStop: true })
        return
      }
      this.sendFadeOut(a, ms, curve, false)
    }
    this.releaseHoldersUnder(a, null, t)
    this.changed()
    if (ms <= 0) {
      if (base) {
        this.done(a, t, { sendStop: true })
        return
      }
      for (const [k, p] of a.parts) if (p.mode === 'fade') a.parts.set(k, { mode: 'gone' })
      this.touched(a)
    }
    this.settle(a, t)
  }

  private sendFadeOut(a: Instance, ms: number, curve: Curve, force: boolean): void {
    if (!a.playSent || (a.exitSent && !force)) return
    if (a.cue.type === 'spotify') this.spotifyOutbox.push({ kind: 'fade-out', instanceId: a.id, fadeOutMs: ms, curve })
    else this.outbox.push({ kind: 'fade-out', instanceId: a.id, fadeOutMs: ms, curve })
    a.exitSent = true
  }

  /**
   * B reached full on its own envelope. Lights holding under B drop those fixtures. Layer-0 video
   * holding under B moves to `handoff`: the output window removes it and reports `stopped`; the
   * engine only cuts it if that does not happen within HANDOFF_SAFETY_MS.
   */
  private reachFull(b: Instance, t: number): void {
    b.fullReached = true
    b.floors.clear()
    this.changed()
    if (b.cue.type !== 'video') return // only a video is ever held under (replace())
    const keys = new Set(keysOf(b))
    for (const a of this.snapshot()) {
      if (a === b) continue
      let touched = false
      for (const [k, p] of a.parts) {
        if (p.mode !== 'hold' || p.under !== b.id || !keys.has(k)) continue
        a.parts.set(k, a.cue.type === 'video' ? { mode: 'handoff', level: p.level, under: b.id, deadline: t + HANDOFF_SAFETY_MS } : { mode: 'gone' })
        this.touched(a)
        touched = true
      }
      if (touched) this.settle(a, t)
    }
  }

  /** B is leaving (on `keys`, or entirely when null): holders under it start their own fade-out from the held level. */
  private releaseHoldersUnder(b: Instance, keys: ReadonlySet<string> | null, t: number): void {
    if (b.cue.type !== 'video') return // only a video is ever held under (replace())
    for (const a of this.snapshot()) {
      if (a === b) continue
      let converted = false
      for (const [k, p] of a.parts) {
        if ((p.mode === 'hold' || p.mode === 'handoff') && p.under === b.id && (keys === null || keys.has(k))) {
          a.parts.set(k, { mode: 'fade', from: p.level, startAt: t, ms: a.cue.timing.fadeOutMs, curve: a.cue.timing.fadeOutCurve })
          this.touched(a)
          converted = true
        }
      }
      if (converted) {
        if (a.cue.type === 'video') this.sendFadeOut(a, a.cue.timing.fadeOutMs, a.cue.timing.fadeOutCurve, true)
        this.changed()
        if (a.cue.timing.fadeOutMs <= 0) {
          for (const [k, p] of a.parts) if (p.mode === 'fade' && p.ms <= 0) a.parts.set(k, { mode: 'gone' })
          this.touched(a)
          this.settle(a, t)
        }
      }
    }
  }

  /** A is now itself held under C on `key`: whoever held under A on that key now holds under C. */
  private transferHolders(a: Instance, key: string, c: Instance): void {
    for (const h of this.instances.values()) {
      if (h === a) continue
      const p = h.parts.get(key)
      if (p?.mode === 'hold' && p.under === a.id) h.parts.set(key, { ...p, under: c.id })
    }
  }

  // ---------------------------------------------------------------- finishing

  /** Put a problem in front of the operator (status.errors, the newest MAX_ERRORS). A warning says the same thing once per instance. */
  private report(a: Instance, message: string, t: number, warning: boolean): void {
    if (warning && this.errors.some((e) => e.instanceId === a.id && e.warning === true && e.message === message)) return
    this.errors.push({ instanceId: a.id, cueId: a.cue.id, sceneId: a.sceneId, name: a.cue.name, message, atMs: t, ...(warning ? { warning: true } : {}) })
    if (this.errors.length > MAX_ERRORS) this.errors = this.errors.slice(-MAX_ERRORS)
  }

  private fail(a: Instance, message: string, t: number): void {
    this.report(a, message, t, false)
    this.log('warn', `cue "${a.cue.name}" (${a.cue.id}) failed: ${message}`)
    this.done(a, t, { sendStop: true })
  }

  private done(a: Instance, t: number, opts: DoneOptions): void {
    if (!this.instances.delete(a.id)) return
    indexDrop(this.byCue, a.cue.id, a)
    this.unindexRelease(a)
    for (const f of a.owned) indexDrop(this.owners, f, a)
    this.releaseNote(a)
    this.liveSpotify.delete(a)
    if (opts.sendStop && a.playSent && !a.exitSent) {
      if (a.cue.type === 'spotify') this.spotifyOutbox.push({ kind: 'stop', instanceId: a.id })
      else this.outbox.push({ kind: 'stop', instanceId: a.id })
      a.exitSent = true
    }
    this.releaseHoldersUnder(a, null, t)
    this.changed()
    if (!a.suppressFollowers && a.followerCueId !== null) {
      const found = this.findCue(a.followerCueId)
      if (found) this.trigger(found.cue, found.scene.id, t, a.launchId)
    }
  }

  // ---------------------------------------------------------------- levels and status

  private baseLevel(i: Instance, t: number): number {
    if (i.startAt === null || t < i.startAt) return 0
    if (i.fadeOut !== null && t >= i.fadeOut.startAt) {
      return Math.max(0, fadeOutLevel(i.fadeOut.curve, i.fadeOut.from, t - i.fadeOut.startAt, i.fadeOut.ms))
    }
    return fadeInLevel(i.cue.timing.fadeInCurve, t - i.startAt, i.fadeInMs)
  }

  private levelOf(i: Instance, key: string, t: number): number {
    if (i.cue.type === 'light') return i.owned.has(key) ? this.baseLevel(i, t) : 0
    const p = i.parts.get(key)
    if (p === undefined) return this.baseLevel(i, t)
    if (p.mode === 'gone') return 0
    if (p.mode === 'hold' || p.mode === 'handoff') return p.level
    if (t < p.startAt) return p.from
    return Math.max(0, fadeOutLevel(p.curve, p.from, t - p.startAt, p.ms))
  }

  private instanceStatus(i: Instance, t: number): InstanceStatus {
    const base = {
      instanceId: i.id,
      cueId: i.cue.id,
      sceneId: i.sceneId,
      type: i.cue.type,
      name: i.cue.name,
      number: i.cue.number,
      releaseOnNextGo: i.cue.release.on === 'next-go',
      error: null,
      ...(i.cue.type === 'playlist' ? { track: i.track === null ? null : { ...i.track } } : {}),
    }
    if (i.startAt === null) {
      const startsAt = i.triggerAt + i.cue.timing.preWaitMs
      return { ...base, state: 'prewait', level: 0, elapsedMs: Math.max(0, t - i.triggerAt), remainingMs: Math.max(0, startsAt - t) }
    }
    let level = 0
    let unknown = false
    let endsAt = Number.NEGATIVE_INFINITY
    let baseLive = false
    for (const k of keysOf(i)) {
      level = Math.max(level, this.levelOf(i, k, t))
      const p = i.parts.get(k)
      if (p === undefined) {
        baseLive = true
        if (i.fadeOut !== null) endsAt = Math.max(endsAt, i.fadeOut.startAt + i.fadeOut.ms)
        else if (i.endAt !== null) endsAt = Math.max(endsAt, i.endAt)
        else unknown = true
      } else if (p.mode === 'fade') {
        endsAt = Math.max(endsAt, p.startAt + p.ms)
      } else if (p.mode !== 'gone') {
        unknown = true
      }
    }
    let ends: number | null = unknown || !Number.isFinite(endsAt) ? null : endsAt
    const mediaEnd = this.mediaEndAt(i)
    if (mediaEnd !== null) ends = ends === null ? mediaEnd : Math.min(ends, mediaEnd)
    let state: InstanceState
    if (baseLive && i.fadeOut === null) state = t < i.startAt + i.fadeInMs ? 'fading-in' : 'running'
    else state = 'fading-out'
    return {
      ...base,
      state,
      level,
      elapsedMs: Math.max(0, t - i.startAt),
      remainingMs: ends === null ? null : Math.max(0, ends - t),
    }
  }
}
