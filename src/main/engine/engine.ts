// The cue engine (DESIGN.md section 4). Pure TypeScript: no Electron, no timers, no I/O.
// Time comes from the injected clock (for commands) and from tick(nowMs). Every transition is
// processed at its exact due time, in time order, so results do not depend on the tick rate.

import { fadeInLevel, fadeOutLevel } from '../../shared/curves'
import type { EngineError, EngineStatus, FixtureState, InstanceState, InstanceStatus, MediaCommand, MediaEvent } from '../../shared/engine'
import type { Cue, Curve, Scene, Show } from '../../shared/schema'
import { mixLayers, type MixLayer } from './mixer'
import type { Engine, EngineOptions } from './types'

/** Whole-instance key for video holds; lights use fixture ids as keys. */
const WHOLE = '*'
const MAX_ERRORS = 20
/** Safety valve for the event loop. A real show never gets near this in one call. */
const MAX_STEPS_PER_CALL = 100_000

type Part =
  | { mode: 'hold'; level: number; under: string }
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
  fadeOut: FadeOut | null
  /** Set once the instance is being replaced (4.5): per-fixture (light) or WHOLE (video layer 0). */
  parts: Map<string, Part> | null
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

function isMedia(cue: Readonly<Cue>): cue is Readonly<Extract<Cue, { type: 'audio' | 'video' }>> {
  return cue.type === 'audio' || cue.type === 'video'
}

/** Live time from start to end of the fade-out, or null when the cue has no natural end (4.3). */
export function naturalLiveMs(cue: Readonly<Cue>): number | null {
  if (cue.timing.durationMs !== null) return cue.timing.durationMs
  if (cue.type === 'light') return null
  const media = cue.media
  if (media === null || media.kind === 'image') return null
  if (cue.type === 'video' && cue.holdLastFrame) return null
  if (cue.loop) return null
  let end = cue.outMs ?? media.durationMs
  if (end === null) return null
  if (media.durationMs !== null) end = Math.min(end, media.durationMs)
  return Math.max(0, end - cue.inMs)
}

function isStepStart(scene: Scene, index: number): boolean {
  const cue = scene.cues[index]
  return cue !== undefined && (index === 0 || cue.start.trigger === 'go')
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
  private seq = 0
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
      const sameShow = show.id === this.show.id
      this.show = show
      const before = JSON.stringify(this.playhead)
      const ph = this.playhead
      if (!sameShow || ph === null) {
        this.playhead = this.firstStepOfShow()
      } else if (ph.cueId !== null) {
        const found = this.findCue(ph.cueId)
        this.playhead = found ? { sceneId: found.scene.id, cueId: ph.cueId } : this.firstStepOfShow()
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
        if (a.cue.release.on === 'next-go') this.releaseInstance(a, t)
      }
      const ph = this.playhead
      if (ph === null || ph.cueId === null) return
      const found = this.findCue(ph.cueId)
      if (!found) return
      this.trigger(found.cue, found.scene.id, t)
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
      this.trigger(found.cue, found.scene.id, t)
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
      if (a) this.done(a, t, { sendStop: true })
    })
  }

  stopAll(): void {
    this.command((t) => {
      const ms = this.show.settings.panicFadeMs
      for (const a of this.snapshot()) a.suppressFollowers = true
      for (const a of this.snapshot()) {
        if (!this.instances.has(a.id)) continue
        if (a.startAt === null) {
          this.done(a, t, { sendStop: false })
        } else if (a.parts !== null) {
          let sentFade = false
          for (const [k, p] of a.parts) {
            if (p.mode === 'gone') continue
            if (p.mode === 'fade' && p.startAt + p.ms <= t + ms) continue
            a.parts.set(k, { mode: 'fade', from: this.partLevel(a, k, t), startAt: t, ms, curve: a.cue.timing.fadeOutCurve })
            sentFade = true
          }
          if (sentFade && a.cue.type === 'video') this.sendFadeOut(a, ms, a.cue.timing.fadeOutCurve)
          this.changed()
        } else if (a.fadeOut !== null && a.fadeOut.startAt + a.fadeOut.ms <= t + ms) {
          continue
        } else {
          this.beginFadeOut(a, t, ms, a.cue.timing.fadeOutCurve)
        }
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

  lightFrame(nowMs: number): Map<string, FixtureState> {
    const layers = [...this.instances.values()]
      .filter((i) => i.cue.type === 'light' && i.startAt !== null && i.startAt <= nowMs)
      .sort((a, b) => (a.startAt as number) - (b.startAt as number) || a.seq - b.seq)
    const out = new Map<string, FixtureState>()
    for (const fixture of this.show.lighting.fixtures) {
      const stack: MixLayer[] = []
      for (const layer of layers) {
        if (layer.cue.type !== 'light') continue
        const entry = layer.cue.look[fixture.id]
        if (entry === undefined) continue
        stack.push({ entry, weight: this.partLevel(layer, fixture.id, nowMs) })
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
          return
        case 'ended':
          if (a.cue.type === 'video' && a.cue.holdLastFrame) return
          if (a.cue.type !== 'light' && a.cue.media?.kind === 'image') return
          this.done(a, t, { sendStop: false })
          return
        case 'stopped':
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

  private findCue(cueId: string): { cue: Cue; scene: Scene; sceneIndex: number; cueIndex: number } | null {
    const scenes = this.show.scenes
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

  private nextStepAfter(sceneIndex: number, cueIndex: number): { sceneId: string; cueId: string | null } | null {
    const scene = this.show.scenes[sceneIndex]
    if (!scene) return this.firstStepOfShow()
    for (let i = cueIndex + 1; i < scene.cues.length; i++) {
      const cue = scene.cues[i] as Cue
      if (cue.enabled && cue.start.trigger === 'go') return { sceneId: scene.id, cueId: cue.id }
    }
    if (this.show.settings.autoAdvanceScenes) {
      for (let s = sceneIndex + 1; s < this.show.scenes.length; s++) {
        const next = this.show.scenes[s] as Scene
        const cueId = this.firstStepOf(next)
        if (cueId !== null) return { sceneId: next.id, cueId }
      }
    }
    return { sceneId: scene.id, cueId: null }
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

  private trigger(cue: Cue, sceneId: string, t: number): void {
    // Firing a cue that already has a live instance restarts it: the old instance is cut.
    // A restart is not the cue finishing, so it does not chain after-previous followers.
    for (const a of this.snapshot()) {
      if (a.cue.id === cue.id) {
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
      if (follower) this.trigger(follower, sceneId, t)
      return
    }
    const inst: Instance = {
      id: `inst-${++this.seq}`,
      seq: this.seq,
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
      parts: null,
      followerCueId: follower?.start.trigger === 'after-previous' ? follower.id : null,
      suppressFollowers: false,
      playSent: false,
      exitSent: false,
    }
    this.instances.set(inst.id, inst)
    this.changed()
    if (follower?.start.trigger === 'with-previous') this.trigger(follower, sceneId, t)
  }

  private triggerFollower(cueId: string, t: number): void {
    const found = this.findCue(cueId)
    if (found) this.trigger(found.cue, found.scene.id, t)
  }

  // ---------------------------------------------------------------- the event loop

  private runUntil(target: number): void {
    if (!Number.isFinite(target)) return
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

  private nextDue(i: Instance): number {
    if (i.startAt === null) return i.triggerAt + i.cue.timing.preWaitMs
    let due = Number.POSITIVE_INFINITY
    if (i.parts !== null) {
      for (const p of i.parts.values()) if (p.mode === 'fade') due = Math.min(due, p.startAt + p.ms)
      if (i.cue.type !== 'light' && i.endAt !== null) due = Math.min(due, i.endAt)
      return due
    }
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
    if (i.parts !== null) {
      let changed = false
      for (const [k, p] of i.parts) {
        if (p.mode === 'fade' && p.startAt + p.ms <= t) {
          i.parts.set(k, { mode: 'gone' })
          changed = true
        }
      }
      if (i.cue.type !== 'light' && i.endAt !== null && t >= i.endAt) {
        this.done(i, t, { sendStop: true })
        return
      }
      if ([...i.parts.values()].every((p) => p.mode === 'gone')) {
        this.done(i, t, { sendStop: true })
        return
      }
      if (changed) this.changed()
      return
    }
    if (!i.fullReached && i.fadeOut === null && t >= i.startAt + i.fadeInMs) this.reachFull(i, t)
    if (!this.instances.has(i.id)) return
    if (i.fadeOut !== null && t >= i.fadeOut.startAt + i.fadeOut.ms) {
      this.done(i, t, { sendStop: true })
      return
    }
    if (i.endAt !== null && t >= i.endAt) {
      this.done(i, t, { sendStop: true })
      return
    }
    if (i.fadeOut === null && i.naturalFadeOutAt !== null && t >= i.naturalFadeOutAt) {
      this.beginFadeOut(i, t, i.naturalFadeOutMs, i.cue.timing.fadeOutCurve)
    }
  }

  private start(i: Instance, t: number): void {
    i.startAt = t
    const cue = i.cue
    if (isMedia(cue) && cue.media === null) {
      this.fail(i, 'No media file', t)
      return
    }
    let fi = cue.timing.fadeInMs
    let fo = cue.timing.fadeOutMs
    const live = naturalLiveMs(cue)
    if (live !== null) {
      if (fi + fo > live) {
        const k = fi + fo > 0 ? live / (fi + fo) : 0
        fi *= k
        fo *= k
      }
      i.endAt = t + live
      i.naturalFadeOutAt = i.endAt - fo
    }
    i.fadeInMs = fi
    i.naturalFadeOutMs = fo
    this.changed()

    this.applyStartReleases(i, t)
    if (!this.instances.has(i.id)) return

    if (isMedia(cue)) {
      this.outbox.push({ kind: 'play', instanceId: i.id, cue: cue as Extract<Cue, { type: 'audio' | 'video' }>, fadeInMs: fi, fadeInCurve: cue.timing.fadeInCurve })
      i.playSent = true
    }
    if (fi <= 0) this.reachFull(i, t)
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
        if (a.startAt !== null && a.fadeOut === null && a.parts === null) this.replace(a, b, t)
      }
    }
  }

  private replace(a: Instance, b: Instance, t: number): void {
    const ac = a.cue
    const bc = b.cue
    if (ac.type === 'audio' && bc.type === 'audio') {
      if (bc.release.on === 'replaced') this.beginFadeOut(a, t, ac.timing.fadeOutMs, ac.timing.fadeOutCurve)
      return
    }
    if (ac.type === 'video' && bc.type === 'video') {
      if (ac.outputId !== bc.outputId || ac.layer !== bc.layer) return
      if (ac.layer >= 1) {
        this.beginFadeOut(a, t, ac.timing.fadeOutMs, ac.timing.fadeOutCurve)
        return
      }
      // Layer 0: A holds until B is at full, then A is cut.
      a.parts = new Map([[WHOLE, { mode: 'hold', level: this.baseLevel(a, t), under: b.id }]])
      this.transferHolders(a, WHOLE, b)
      this.changed()
      return
    }
    if (ac.type === 'light' && bc.type === 'light') {
      const aKeys = Object.keys(ac.look)
      if (!aKeys.some((k) => k in bc.look)) return
      const level = this.baseLevel(a, t)
      a.parts = new Map()
      for (const k of aKeys) {
        if (k in bc.look) {
          a.parts.set(k, { mode: 'hold', level, under: b.id })
          this.transferHolders(a, k, b)
        } else {
          a.parts.set(k, { mode: 'fade', from: level, startAt: t, ms: ac.timing.fadeOutMs, curve: ac.timing.fadeOutCurve })
          this.releaseHoldersUnder(a, new Set([k]), t)
        }
      }
      this.changed()
    }
  }

  /** Release = start the fade-out now over the cue's own fade-out (or cancel a pending pre-wait). */
  private releaseInstance(a: Instance, t: number): void {
    const { fadeOutMs, fadeOutCurve } = a.cue.timing
    if (a.startAt === null) {
      this.done(a, t, { sendStop: false })
      return
    }
    if (a.parts !== null) {
      let converted = false
      for (const [k, p] of a.parts) {
        if (p.mode !== 'hold') continue
        a.parts.set(k, { mode: 'fade', from: p.level, startAt: t, ms: fadeOutMs, curve: fadeOutCurve })
        converted = true
      }
      if (converted) {
        if (a.cue.type === 'video') this.sendFadeOut(a, fadeOutMs, fadeOutCurve)
        this.changed()
      }
      return
    }
    if (a.fadeOut !== null) return
    this.beginFadeOut(a, t, fadeOutMs, fadeOutCurve)
  }

  private beginFadeOut(a: Instance, t: number, ms: number, curve: Curve): void {
    if (ms <= 0) {
      this.done(a, t, { sendStop: true })
      return
    }
    a.fadeOut = { startAt: t, from: this.baseLevel(a, t), ms, curve }
    this.sendFadeOut(a, ms, curve)
    this.releaseHoldersUnder(a, null, t)
    this.changed()
  }

  private sendFadeOut(a: Instance, ms: number, curve: Curve): void {
    if (!a.playSent) return
    this.outbox.push({ kind: 'fade-out', instanceId: a.id, fadeOutMs: ms, curve })
    a.exitSent = true
  }

  /** B reached full: every hold under B on B's keys is dropped (lights: fixture leaves A; video: A is cut). */
  private reachFull(b: Instance, t: number): void {
    b.fullReached = true
    this.changed()
    const keys = b.cue.type === 'light' ? new Set(Object.keys(b.cue.look)) : new Set([WHOLE])
    for (const a of this.snapshot()) {
      if (a.parts === null) continue
      let touched = false
      for (const [k, p] of a.parts) {
        if (p.mode === 'hold' && p.under === b.id && keys.has(k)) {
          a.parts.set(k, { mode: 'gone' })
          touched = true
        }
      }
      if (!touched) continue
      if (a.cue.type === 'video' && a.playSent && !a.exitSent) {
        this.outbox.push({ kind: 'stop', instanceId: a.id })
        a.exitSent = true
      }
      if ([...a.parts.values()].every((p) => p.mode === 'gone')) this.done(a, t, { sendStop: true })
    }
  }

  /** B is leaving (on `keys`, or entirely when null): holders under it start their own fade-out from the held level. */
  private releaseHoldersUnder(b: Instance, keys: ReadonlySet<string> | null, t: number): void {
    for (const a of this.instances.values()) {
      if (a.parts === null || a === b) continue
      let converted = false
      for (const [k, p] of a.parts) {
        if (p.mode === 'hold' && p.under === b.id && (keys === null || keys.has(k))) {
          a.parts.set(k, { mode: 'fade', from: p.level, startAt: t, ms: a.cue.timing.fadeOutMs, curve: a.cue.timing.fadeOutCurve })
          converted = true
        }
      }
      if (converted) {
        if (a.cue.type === 'video') this.sendFadeOut(a, a.cue.timing.fadeOutMs, a.cue.timing.fadeOutCurve)
        this.changed()
      }
    }
  }

  /** A is now itself held under C on `key`: whoever held under A on that key now holds under C. */
  private transferHolders(a: Instance, key: string, c: Instance): void {
    for (const h of this.instances.values()) {
      if (h.parts === null || h === a) continue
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
    if (!a.suppressFollowers && a.followerCueId !== null) this.triggerFollower(a.followerCueId, t)
  }

  // ---------------------------------------------------------------- levels and status

  private baseLevel(i: Instance, t: number): number {
    if (i.startAt === null || t < i.startAt) return 0
    if (i.fadeOut !== null && t >= i.fadeOut.startAt) {
      return Math.max(0, fadeOutLevel(i.fadeOut.curve, i.fadeOut.from, t - i.fadeOut.startAt, i.fadeOut.ms))
    }
    return fadeInLevel(i.cue.timing.fadeInCurve, t - i.startAt, i.fadeInMs)
  }

  private partLevel(i: Instance, key: string, t: number): number {
    if (i.parts === null) return this.baseLevel(i, t)
    const p = i.parts.get(key)
    if (p === undefined || p.mode === 'gone') return 0
    if (p.mode === 'hold') return p.level
    if (t < p.startAt) return p.from
    return Math.max(0, fadeOutLevel(p.curve, p.from, t - p.startAt, p.ms))
  }

  private instanceStatus(i: Instance, t: number): InstanceStatus {
    const base = { instanceId: i.id, cueId: i.cue.id, sceneId: i.sceneId, type: i.cue.type, name: i.cue.name, error: null }
    if (i.startAt === null) {
      const startsAt = i.triggerAt + i.cue.timing.preWaitMs
      return { ...base, state: 'prewait', level: 0, elapsedMs: Math.max(0, t - i.triggerAt), remainingMs: Math.max(0, startsAt - t) }
    }
    let state: InstanceState
    let level: number
    let endsAt: number | null = null
    if (i.parts !== null) {
      state = 'fading-out'
      level = 0
      let held = false
      let fadeEnd = Number.NEGATIVE_INFINITY
      for (const [k, p] of i.parts) {
        level = Math.max(level, this.partLevel(i, k, t))
        if (p.mode === 'hold') held = true
        if (p.mode === 'fade') fadeEnd = Math.max(fadeEnd, p.startAt + p.ms)
      }
      if (!held && Number.isFinite(fadeEnd)) endsAt = fadeEnd
      if (i.cue.type !== 'light' && i.endAt !== null) endsAt = endsAt === null ? (held ? null : i.endAt) : Math.min(endsAt, i.endAt)
    } else {
      level = this.baseLevel(i, t)
      if (i.fadeOut !== null) {
        state = 'fading-out'
        endsAt = i.fadeOut.startAt + i.fadeOut.ms
      } else {
        state = t < i.startAt + i.fadeInMs ? 'fading-in' : 'running'
      }
      if (i.endAt !== null) endsAt = endsAt === null ? i.endAt : Math.min(endsAt, i.endAt)
    }
    return {
      ...base,
      state,
      level,
      elapsedMs: Math.max(0, t - i.startAt),
      remainingMs: endsAt === null ? null : Math.max(0, endsAt - t),
    }
  }
}
