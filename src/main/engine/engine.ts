// The cue engine (DESIGN.md section 4). Pure TypeScript: no Electron, no timers, no I/O.
// Time comes from the injected clock (for commands) and from tick(nowMs) / lightFrame(nowMs).
// Every transition is processed at its exact due time, in time order, so results do not depend on
// the tick rate.

import { fadeInLevel, fadeOutLevel } from '../../shared/curves'
import type { EngineError, EngineStatus, FixtureState, InstanceState, InstanceStatus, MediaCommand, MediaEvent } from '../../shared/engine'
import { hasOwn, own } from '../../shared/own'
import type { Cue, Curve, Scene, Show } from '../../shared/schema'
import { mixLayers, type MixLayer } from './mixer'
import type { Engine, EngineOptions } from './types'

/** Whole-instance key for audio/video; lights use fixture ids as keys. */
const WHOLE = '*'
const MAX_ERRORS = 20
/** Safety valve for the event loop. A real show never gets near this in one call. */
const MAX_STEPS_PER_CALL = 100_000
/** How long the engine waits for the output window to finish a layer-0 handoff before cutting. */
export const HANDOFF_SAFETY_MS = 5_000

/**
 * A key (fixture, or WHOLE) of an instance that no longer follows the instance's own envelope.
 * hold:    frozen at `level` while a newer cue (`under`) fades in on top (dipless takeover, 4.5).
 * handoff: layer-0 video only: `under` reached full; waiting for the output window's `stopped`.
 * fade:    leaving on its own from `from`.
 * gone:    no longer contributes.
 */
type Part =
  | { mode: 'hold'; level: number; under: string }
  | { mode: 'handoff'; level: number; under: string; deadline: number }
  | { mode: 'fade'; from: number; startAt: number; ms: number; curve: Curve }
  | { mode: 'gone' }

interface FadeOut {
  startAt: number
  from: number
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
  /** The instance's own fade-out (applies to keys without a part). */
  fadeOut: FadeOut | null
  /** Light only: the own envelope has finished; keys without a part no longer contribute. */
  baseDone: boolean
  parts: Map<string, Part>
  followerCueId: string | null
  suppressFollowers: boolean
  playSent: boolean
  /** A fade-out or stop has been sent to the player, so it will stop by itself. */
  exitSent: boolean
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

function isMedia(cue: Readonly<Cue>): cue is Readonly<MediaCue> {
  return cue.type === 'audio' || cue.type === 'video'
}

/**
 * Live time from start to end of the fade-out, or null when the cue has no natural end (4.3).
 * `reportedDurationMs` is the player's duration, used when the media was never probed.
 */
export function naturalLiveMs(cue: Readonly<Cue>, reportedDurationMs: number | null = null): number | null {
  if (cue.timing.durationMs !== null) return cue.timing.durationMs
  if (cue.type === 'light') return null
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

function isStepStart(scene: Scene, index: number): boolean {
  const cue = scene.cues[index]
  return cue !== undefined && (index === 0 || cue.start.trigger === 'go')
}

function keysOf(i: Instance): string[] {
  return i.cue.type === 'light' ? Object.keys(i.cue.look) : [WHOLE]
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
  private panicPending = false
  private flushing = false

  constructor(show: Show, opts: EngineOptions) {
    this.show = show
    this.opts = opts
    this.playhead = this.firstStepOfShow()
    this.queuePreload()
  }

  // ---------------------------------------------------------------- public API

  setShow(show: Show): void {
    this.command(() => {
      const prev = this.show
      const sameShow = show.id === prev.id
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

  release(instanceId: string): void {
    this.command((t) => {
      const a = this.instances.get(instanceId)
      if (a) this.releaseInstance(a, t)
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
      const ms = this.show.settings.panicFadeMs
      const all = this.snapshot()
      for (const a of all) a.suppressFollowers = true
      for (const a of all) if (a.startAt === null) this.done(a, t, { sendStop: false })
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
        if (this.hasBaseKeys(a) && !a.baseDone) {
          if (!(a.fadeOut !== null && a.fadeOut.startAt + a.fadeOut.ms <= t + ms)) {
            a.fadeOut = { startAt: t, from: this.baseLevel(a, t), ms, curve: a.cue.timing.fadeOutCurve }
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
      this.instances.clear()
      this.outbox.push({ kind: 'stop-all' })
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
    const layers = [...this.instances.values()]
      .filter((i) => i.cue.type === 'light' && i.startAt !== null && i.startAt <= t)
      .sort((a, b) => (a.startAt as number) - (b.startAt as number) || a.seq - b.seq)
    const out = new Map<string, FixtureState>()
    for (const fixture of this.show.lighting.fixtures) {
      const stack: MixLayer[] = []
      for (const layer of layers) {
        if (layer.cue.type !== 'light') continue
        const entry = own(layer.cue.look, fixture.id)
        if (entry === undefined) continue
        stack.push({ entry, weight: this.levelOf(layer, fixture.id, t) })
      }
      out.set(fixture.id, mixLayers(stack, this.lightMaster, this.blackout))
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
      switch (e.kind) {
        case 'started':
          this.adoptReportedDuration(a, e.durationMs)
          return
        case 'ended':
          if (a.cue.type === 'video' && a.cue.holdLastFrame) return
          if (a.cue.type !== 'light' && a.cue.media?.kind === 'image') return
          this.done(a, t, { sendStop: false })
          return
        case 'stopped':
          a.exitSent = true
          this.done(a, t, { sendStop: false })
          return
        case 'error':
          this.fail(a, e.message, t)
          return
      }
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
        if (this.outbox.length === 0 && !this.changedFlag && !this.panicPending) break
        const cmds = this.outbox
        this.outbox = []
        for (const cmd of cmds) this.safeCall('onMediaCommand', () => this.opts.onMediaCommand?.(cmd))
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

  private snapshot(): Instance[] {
    return [...this.instances.values()].sort((a, b) => a.seq - b.seq)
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

  private trigger(cue: Cue, sceneId: string, t: number, launchId: number): void {
    // Firing a cue that already has a live instance restarts it: the old instance is cut.
    // A restart is not the cue finishing, so it does not chain after-previous followers.
    for (const a of this.snapshot()) {
      if (a.cue.id === cue.id && this.instances.has(a.id)) {
        a.suppressFollowers = true
        this.done(a, t, { sendStop: true })
      }
    }
    const scene = this.show.scenes.find((s) => s.id === sceneId)
    const index = scene ? scene.cues.findIndex((q) => q.id === cue.id) : -1
    const next = scene && index >= 0 ? scene.cues[index + 1] : undefined
    const follower = next !== undefined && next.start.trigger !== 'go' ? next : null

    if (!cue.enabled) {
      // Disabled: treated as started and finished instantly, so both kinds of follower trigger now.
      if (follower) this.trigger(follower, sceneId, t, launchId)
      return
    }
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
      baseDone: false,
      parts: new Map(),
      followerCueId: follower?.start.trigger === 'after-previous' ? follower.id : null,
      suppressFollowers: false,
      playSent: false,
      exitSent: false,
    }
    this.instances.set(inst.id, inst)
    this.changed()
    if (follower?.start.trigger === 'with-previous') this.trigger(follower, sceneId, t, launchId)
  }

  // ---------------------------------------------------------------- the event loop

  private runUntil(target: number): void {
    if (!Number.isFinite(target)) return
    this.runTarget = Number.isFinite(this.cursor) ? Math.max(this.cursor, target) : target
    for (let steps = 0; ; steps++) {
      if (steps >= MAX_STEPS_PER_CALL) {
        this.log('error', `event loop exceeded ${MAX_STEPS_PER_CALL} steps; deferring the rest to the next tick`)
        break
      }
      let best: Instance | null = null
      let bestDue = Number.POSITIVE_INFINITY
      for (const i of this.instances.values()) {
        const due = this.nextDue(i)
        if (due < bestDue || (due === bestDue && best !== null && i.seq < best.seq)) {
          best = i
          bestDue = due
        }
      }
      if (best === null || bestDue > target) break
      const t = Number.isFinite(this.cursor) ? Math.max(this.cursor, bestDue) : bestDue
      this.cursor = t
      this.advance(best, t)
    }
    if (!Number.isFinite(this.cursor) || target > this.cursor) this.cursor = target
  }

  private hasBaseKeys(i: Instance): boolean {
    return keysOf(i).some((k) => !i.parts.has(k))
  }

  private nextDue(i: Instance): number {
    if (i.startAt === null) return i.triggerAt + i.cue.timing.preWaitMs
    let due = Number.POSITIVE_INFINITY
    for (const p of i.parts.values()) {
      if (p.mode === 'fade') due = Math.min(due, p.startAt + p.ms)
      else if (p.mode === 'handoff') due = Math.min(due, p.deadline)
    }
    if (i.cue.type !== 'light' && i.endAt !== null) due = Math.min(due, i.endAt)
    if (!this.hasBaseKeys(i) || i.baseDone) return due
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
    if (i.cue.type !== 'light' && i.endAt !== null && t >= i.endAt) {
      this.done(i, t, { sendStop: true })
      return
    }
    if (this.hasBaseKeys(i) && !i.baseDone) {
      if (!i.fullReached && i.fadeOut === null && t >= i.startAt + i.fadeInMs) this.reachFull(i, t)
      if (!this.instances.has(i.id)) return
      const fadeEnded = i.fadeOut !== null && t >= i.fadeOut.startAt + i.fadeOut.ms
      const ended = i.endAt !== null && t >= i.endAt
      if (fadeEnded || ended) {
        if (i.cue.type !== 'light') {
          this.done(i, t, { sendStop: true })
          return
        }
        i.baseDone = true
        this.releaseHoldersUnder(i, null, t)
        this.changed()
      } else if (i.fadeOut === null && i.naturalFadeOutAt !== null && t >= i.naturalFadeOutAt) {
        this.beginFadeOut(i, t, i.naturalFadeOutMs, i.cue.timing.fadeOutCurve)
      }
    }
    this.settle(i, t)
  }

  /** Finish the instance once nothing of it contributes any more. */
  private settle(i: Instance, t: number): void {
    if (!this.instances.has(i.id) || i.startAt === null) return
    const anyLeft = keysOf(i).some((k) => {
      const p = i.parts.get(k)
      if (p === undefined) return !i.baseDone
      return p.mode !== 'gone'
    })
    if (!anyLeft) this.done(i, t, { sendStop: true })
  }

  private start(i: Instance, t: number): void {
    i.startAt = t
    const cue = i.cue
    if (isMedia(cue) && cue.media === null) {
      this.fail(i, 'No media file', t)
      return
    }
    this.plan(i, naturalLiveMs(cue))
    this.changed()

    this.applyStartReleases(i, t)
    if (!this.instances.has(i.id)) return

    if (isMedia(cue)) {
      const replaces = [...this.instances.values()]
        .filter((h) => {
          const p = h.parts.get(WHOLE)
          return h !== i && p !== undefined && (p.mode === 'hold' || p.mode === 'handoff') && p.under === i.id
        })
        .map((h) => h.id)
      this.outbox.push({
        kind: 'play',
        instanceId: i.id,
        cue: cue as MediaCue,
        fadeInMs: i.fadeInMs,
        fadeInCurve: cue.timing.fadeInCurve,
        lateByMs: Math.max(0, this.runTarget - t),
        replaces,
      })
      i.playSent = true
    }
    if (i.fadeInMs <= 0) this.reachFull(i, t)
    this.settle(i, t) // an empty look has nothing to show
  }

  /** Schedule fades and the natural end from a live time (4.3), scaling fades that do not fit. */
  private plan(i: Instance, live: number | null): void {
    let fi = i.cue.timing.fadeInMs
    let fo = i.cue.timing.fadeOutMs
    if (live !== null && fi + fo > live) {
      const k = fi + fo > 0 ? live / (fi + fo) : 0
      fi *= k
      fo *= k
    }
    i.fadeInMs = fi
    i.naturalFadeOutMs = fo
    if (live !== null && i.startAt !== null) {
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

  // ---------------------------------------------------------------- release rules (4.4, 4.5)

  /** "Starts" = leaves prewait. Apply scene-change, cue-start and replaced rules for the starting cue b. */
  private applyStartReleases(b: Instance, t: number): void {
    for (const a of this.snapshot()) {
      if (a === b || !this.instances.has(a.id)) continue
      const r = a.cue.release
      if (r.on === 'scene-change') {
        if (a.sceneId !== b.sceneId) this.releaseInstance(a, t)
      } else if (r.on === 'cue-start') {
        if (r.cueId === b.cue.id) this.releaseInstance(a, t)
      } else if (r.on === 'replaced') {
        if (a.startAt !== null && a.fadeOut === null && !a.baseDone) this.replace(a, b, t)
      }
    }
  }

  private replace(a: Instance, b: Instance, t: number): void {
    const ac = a.cue
    const bc = b.cue
    if (ac.type === 'light' && bc.type === 'light') {
      // Tracking: B takes over exactly the fixtures it sets; A keeps the rest.
      let took = false
      for (const k of Object.keys(bc.look)) {
        if (!hasOwn(ac.look, k) || a.parts.has(k)) continue
        a.parts.set(k, { mode: 'hold', level: this.baseLevel(a, t), under: b.id })
        this.transferHolders(a, k, b)
        took = true
      }
      if (took) this.changed()
      return
    }
    // Media launched together (one GO or fire() and its followers) never replace each other.
    if (a.launchId === b.launchId) return
    if (ac.type === 'audio' && bc.type === 'audio') {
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
      this.transferHolders(a, WHOLE, b)
      this.changed()
    }
  }

  /** Release = start the fade-out now over the cue's own fade-out (or cancel a pending pre-wait). */
  private releaseInstance(a: Instance, t: number): void {
    if (a.startAt === null) {
      a.suppressFollowers = true // the operator moved on: a cancelled pre-wait does not chain
      this.done(a, t, { sendStop: false })
      return
    }
    this.beginFadeOut(a, t, a.cue.timing.fadeOutMs, a.cue.timing.fadeOutCurve)
  }

  /** The instance leaves: its own envelope fades and its held keys fade from where they are held. */
  private beginFadeOut(a: Instance, t: number, ms: number, curve: Curve): void {
    let touched = false
    for (const [k, p] of a.parts) {
      if (p.mode !== 'hold' && p.mode !== 'handoff') continue
      a.parts.set(k, { mode: 'fade', from: p.level, startAt: t, ms, curve })
      touched = true
    }
    const base = this.hasBaseKeys(a) && !a.baseDone && a.fadeOut === null
    if (base) {
      a.fadeOut = { startAt: t, from: this.baseLevel(a, t), ms, curve }
      touched = true
    }
    if (!touched) return
    if (isMedia(a.cue)) {
      if (ms <= 0) {
        this.done(a, t, { sendStop: true })
        return
      }
      this.sendFadeOut(a, ms, curve, false)
    }
    this.releaseHoldersUnder(a, null, t)
    this.changed()
    if (ms <= 0) {
      if (base) a.baseDone = true
      for (const [k, p] of a.parts) if (p.mode === 'fade') a.parts.set(k, { mode: 'gone' })
    }
    this.settle(a, t)
  }

  private sendFadeOut(a: Instance, ms: number, curve: Curve, force: boolean): void {
    if (!a.playSent || (a.exitSent && !force)) return
    this.outbox.push({ kind: 'fade-out', instanceId: a.id, fadeOutMs: ms, curve })
    a.exitSent = true
  }

  /**
   * B reached full on its own envelope. Lights holding under B drop those fixtures. Layer-0 video
   * holding under B moves to `handoff`: the output window removes it and reports `stopped`; the
   * engine only cuts it if that does not happen within HANDOFF_SAFETY_MS.
   */
  private reachFull(b: Instance, t: number): void {
    b.fullReached = true
    this.changed()
    const keys = new Set(keysOf(b))
    for (const a of this.snapshot()) {
      if (a === b) continue
      let touched = false
      for (const [k, p] of a.parts) {
        if (p.mode !== 'hold' || p.under !== b.id || !keys.has(k)) continue
        a.parts.set(k, a.cue.type === 'video' ? { mode: 'handoff', level: p.level, under: b.id, deadline: t + HANDOFF_SAFETY_MS } : { mode: 'gone' })
        touched = true
      }
      if (touched) this.settle(a, t)
    }
  }

  /** B is leaving (on `keys`, or entirely when null): holders under it start their own fade-out from the held level. */
  private releaseHoldersUnder(b: Instance, keys: ReadonlySet<string> | null, t: number): void {
    for (const a of this.snapshot()) {
      if (a === b) continue
      let converted = false
      for (const [k, p] of a.parts) {
        if ((p.mode === 'hold' || p.mode === 'handoff') && p.under === b.id && (keys === null || keys.has(k))) {
          a.parts.set(k, { mode: 'fade', from: p.level, startAt: t, ms: a.cue.timing.fadeOutMs, curve: a.cue.timing.fadeOutCurve })
          converted = true
        }
      }
      if (converted) {
        if (a.cue.type === 'video') this.sendFadeOut(a, a.cue.timing.fadeOutMs, a.cue.timing.fadeOutCurve, true)
        this.changed()
        if (a.cue.timing.fadeOutMs <= 0) {
          for (const [k, p] of a.parts) if (p.mode === 'fade' && p.ms <= 0) a.parts.set(k, { mode: 'gone' })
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

  private fail(a: Instance, message: string, t: number): void {
    this.errors.push({ instanceId: a.id, cueId: a.cue.id, sceneId: a.sceneId, name: a.cue.name, message, atMs: t })
    if (this.errors.length > MAX_ERRORS) this.errors = this.errors.slice(-MAX_ERRORS)
    this.log('warn', `cue "${a.cue.name}" (${a.cue.id}) failed: ${message}`)
    this.done(a, t, { sendStop: true })
  }

  private done(a: Instance, t: number, opts: DoneOptions): void {
    if (!this.instances.delete(a.id)) return
    if (opts.sendStop && a.playSent && !a.exitSent) {
      this.outbox.push({ kind: 'stop', instanceId: a.id })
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
    if (i.startAt === null || t < i.startAt || i.baseDone) return 0
    if (i.fadeOut !== null && t >= i.fadeOut.startAt) {
      return Math.max(0, fadeOutLevel(i.fadeOut.curve, i.fadeOut.from, t - i.fadeOut.startAt, i.fadeOut.ms))
    }
    return fadeInLevel(i.cue.timing.fadeInCurve, t - i.startAt, i.fadeInMs)
  }

  private levelOf(i: Instance, key: string, t: number): number {
    const p = i.parts.get(key)
    if (p === undefined) return this.baseLevel(i, t)
    if (p.mode === 'gone') return 0
    if (p.mode === 'hold' || p.mode === 'handoff') return p.level
    if (t < p.startAt) return p.from
    return Math.max(0, fadeOutLevel(p.curve, p.from, t - p.startAt, p.ms))
  }

  private instanceStatus(i: Instance, t: number): InstanceStatus {
    const base = { instanceId: i.id, cueId: i.cue.id, sceneId: i.sceneId, type: i.cue.type, name: i.cue.name, error: null }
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
        if (i.baseDone) continue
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
    if (i.cue.type !== 'light' && i.endAt !== null) ends = ends === null ? i.endAt : Math.min(ends, i.endAt)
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
