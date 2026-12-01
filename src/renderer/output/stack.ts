// The layer stack of one output window and its layer-0 handoff (DESIGN.md 4.5 and `play.replaces`).
// DOM-free: a LayerView does the drawing; this module decides what happens and when, and emits
// each instance's events exactly once. Unit tested with fake views and a fake clock.
//
// Handoff, exactly:
// - `play B` with `replaces: [A, ...]` freezes each A at its current level and keeps it under B.
// - A is removed, and `stopped` reported for it, only when B's fade-in has completed AND B's first
//   frame has been presented.
// - If B is faded out, stopped, or fails first, the handoff is cancelled: A stays frozen until the
//   engine sends A its own fade-out (it does, with A's fade).
// - If A receives its own `fade-out` (or `stop`), it leaves the pending handoff and obeys.
// - A second `fade-out` re-fades from the current level.
// - A frozen layer whose media reaches its end holds its last frame instead of ending.

import type { MediaEvent } from '../../shared/engine'
import type { RendererMediaCommand } from '../../shared/ipc'
import { fadeIn, fadeOut, lateOffsetMs, type Segment } from '../audio/envelope'
import type { Curve } from '../../shared/schema'

export type PlayCommand = Extract<RendererMediaCommand, { kind: 'play' }>

export interface LayerHooks {
  /**
   * The first frame is on screen. `durationMs` is the media's real length (null for images/unknown);
   * `positionMs` is where in the file that frame is (video only).
   */
  presented(durationMs: number | null, positionMs?: number): void
  /** The media reached its natural end (never for images). */
  ended(): void
  error(message: string): void
  /** The layer plays, but not as cued (its sound has no working output). Reported while it is live. */
  warning(message: string): void
}

export interface LayerView {
  /** Begin loading and playing, invisible until presented. */
  start(): void
  /** Run an envelope segment (opacity x cue opacity, and the sound). `done` runs once, unless another fade replaces it. */
  fade(seg: Segment, done: () => void): void
  /** Current envelope level 0..1. */
  level(): number
  /** Freeze picture opacity and sound at the current level. */
  hold(): void
  setFrozen(frozen: boolean): void
  setOrder(z: number): void
  dispose(): void
}

export type LayerFactory = (cmd: PlayCommand, hooks: LayerHooks) => LayerView

interface Rec {
  id: string
  cmd: PlayCommand
  view: LayerView
  seq: number
  presented: boolean
  fadeInDone: boolean
  exiting: boolean
  terminal: boolean
  /** Layers frozen under this one, removed when its fade-in is complete and it is presented. */
  pending: Set<string>
  /** The layer this one is frozen under, if any. */
  frozenUnder: string | null
  /**
   * Frozen at its level by a `replaces`. Stays true when the handoff is cancelled (the new layer
   * failed or left early) until this layer's own fade-out or stop arrives: until then it neither
   * fades in when its first frame arrives nor ends when its media does.
   */
  frozen: boolean
}

export interface StackDeps {
  create: LayerFactory
  emit(event: MediaEvent): void
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
}

export interface LayerInfo {
  instanceId: string
  cueId: string
  layer: number
  presented: boolean
  frozen: boolean
  exiting: boolean
}

/** z-order: higher layer numbers on top; within a layer, the newer instance on top. */
export function zIndexFor(layer: number, seq: number): number {
  return layer * 100_000 + (seq % 100_000)
}

export class OutputStack {
  private readonly layers = new Map<string, Rec>()
  private seq = 0

  constructor(private readonly deps: StackDeps) {}

  handle(cmd: RendererMediaCommand): void {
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
        this.stopAll()
        return
      case 'preload':
        return // the DOM layer pool handles warming
    }
  }

  info(): LayerInfo[] {
    return [...this.layers.values()]
      .sort((a, b) => zIndexFor(a.cmd.cue.type === 'video' ? a.cmd.cue.layer : 0, a.seq) - zIndexFor(b.cmd.cue.type === 'video' ? b.cmd.cue.layer : 0, b.seq))
      .map((r) => ({
        instanceId: r.id,
        cueId: r.cmd.cue.id,
        layer: r.cmd.cue.type === 'video' ? r.cmd.cue.layer : 0,
        presented: r.presented,
        frozen: r.frozen,
        exiting: r.exiting,
      }))
  }

  has(instanceId: string): boolean {
    return this.layers.has(instanceId)
  }

  dispose(): void {
    this.stopAll()
  }

  // ------------------------------------------------------------------ commands

  private play(cmd: PlayCommand): void {
    if (this.layers.has(cmd.instanceId)) {
      this.deps.log('warn', `play for ${cmd.instanceId} which is already playing; ignored`)
      return
    }
    if (cmd.url === null) {
      this.deps.emit({ kind: 'error', instanceId: cmd.instanceId, message: 'Media file cannot be played' })
      return
    }
    const seq = ++this.seq
    const rec: Rec = {
      id: cmd.instanceId,
      cmd,
      view: null as unknown as LayerView,
      seq,
      presented: false,
      fadeInDone: false,
      exiting: false,
      terminal: false,
      pending: new Set(),
      frozenUnder: null,
      frozen: false,
    }
    for (const id of cmd.replaces) this.freezeUnder(id, rec)
    const hooks: LayerHooks = {
      presented: (durationMs, positionMs) => this.onPresented(rec, durationMs, positionMs),
      ended: () => this.onEnded(rec),
      error: (message) => this.finish(rec, { kind: 'error', instanceId: rec.id, message }),
      warning: (message) => {
        if (!rec.terminal) this.deps.emit({ kind: 'warning', instanceId: rec.id, message })
      },
    }
    try {
      rec.view = this.deps.create(cmd, hooks)
    } catch (err) {
      this.deps.log('error', `could not create a layer for ${cmd.instanceId}`, err)
      for (const id of rec.pending) this.unlink(id)
      this.deps.emit({ kind: 'error', instanceId: cmd.instanceId, message: 'Could not create the video layer' })
      return
    }
    this.layers.set(rec.id, rec)
    rec.view.setOrder(zIndexFor(cmd.cue.type === 'video' ? cmd.cue.layer : 0, seq))
    rec.view.start()
  }

  private freezeUnder(id: string, holder: Rec): void {
    const r = this.layers.get(id)
    if (!r || r.terminal) return
    if (r.frozenUnder !== null) this.layers.get(r.frozenUnder)?.pending.delete(id)
    // A layer that was itself waiting to take over hands its own pending layers to the new holder.
    for (const p of r.pending) {
      const pr = this.layers.get(p)
      if (pr && !pr.terminal) {
        pr.frozenUnder = holder.id
        holder.pending.add(p)
      }
    }
    r.pending.clear()
    r.view.hold()
    r.view.setFrozen(true)
    r.frozen = true
    r.frozenUnder = holder.id
    holder.pending.add(id)
  }

  private fadeOut(id: string, ms: number, curve: Curve): void {
    const rec = this.layers.get(id)
    if (!rec || rec.terminal) return
    this.cancelHandoffOf(rec)
    this.leaveHandoff(rec)
    rec.exiting = true
    if (!rec.presented) {
      this.finish(rec, { kind: 'stopped', instanceId: id })
      return
    }
    const seg = fadeOut(curve, rec.view.level(), ms)
    if (seg.kind === 'hold') {
      this.finish(rec, { kind: 'stopped', instanceId: id })
      return
    }
    rec.view.fade(seg, () => this.finish(rec, { kind: 'stopped', instanceId: id }))
  }

  private stop(id: string): void {
    const rec = this.layers.get(id)
    if (!rec || rec.terminal) return
    this.finish(rec, { kind: 'stopped', instanceId: id })
  }

  private stopAll(): void {
    // The engine has already forgotten these instances: release silently.
    for (const rec of [...this.layers.values()]) {
      rec.terminal = true
      this.disposeView(rec)
    }
    this.layers.clear()
  }

  // ------------------------------------------------------------------ view events

  private onPresented(rec: Rec, durationMs: number | null, positionMs?: number): void {
    if (rec.terminal || rec.presented) return
    rec.presented = true
    const at = positionMs !== undefined && Number.isFinite(positionMs) && positionMs >= 0 ? { positionMs } : {}
    this.deps.emit({ kind: 'started', instanceId: rec.id, durationMs, ...at })
    // A layer frozen before its first frame stays at its frozen level (0): it never fades in.
    if (rec.exiting || rec.frozen) return
    const seg = fadeIn(rec.cmd.fadeInCurve, rec.cmd.fadeInMs, lateOffsetMs(rec.cmd.lateByMs))
    rec.view.fade(seg, () => {
      if (rec.terminal || rec.exiting) return
      rec.fadeInDone = true
      this.completeHandoff(rec)
    })
  }

  private onEnded(rec: Rec): void {
    if (rec.terminal) return
    const cue = rec.cmd.cue
    if (rec.frozen || (cue.type === 'video' && cue.holdLastFrame)) return // stay on the last frame
    this.finish(rec, { kind: 'ended', instanceId: rec.id })
  }

  // ------------------------------------------------------------------ handoff

  private completeHandoff(rec: Rec): void {
    if (!rec.presented || !rec.fadeInDone || rec.exiting || rec.terminal) return
    const ids = [...rec.pending]
    rec.pending.clear()
    for (const id of ids) {
      const r = this.layers.get(id)
      if (r && r.frozenUnder === rec.id) {
        r.frozenUnder = null
        this.finish(r, { kind: 'stopped', instanceId: id })
      }
    }
  }

  /** `rec` (the new layer) is leaving before it took over: its frozen layers stay frozen, awaiting their own fade. */
  private cancelHandoffOf(rec: Rec): void {
    for (const id of rec.pending) this.unlink(id)
    rec.pending.clear()
  }

  /** `rec` (a frozen layer) got its own command: it is no longer waiting to be handed off, nor frozen. */
  private leaveHandoff(rec: Rec): void {
    if (rec.frozenUnder !== null) this.layers.get(rec.frozenUnder)?.pending.delete(rec.id)
    rec.frozenUnder = null
    if (!rec.frozen) return
    rec.frozen = false
    rec.view.setFrozen(false)
  }

  /** The handoff `id` was waiting for is off: it stays frozen until its own fade-out or stop. */
  private unlink(id: string): void {
    const r = this.layers.get(id)
    if (r) r.frozenUnder = null
  }

  // ------------------------------------------------------------------ finishing

  private finish(rec: Rec, event: MediaEvent): void {
    if (rec.terminal) return
    rec.terminal = true
    this.layers.delete(rec.id)
    this.leaveHandoff(rec)
    this.cancelHandoffOf(rec)
    this.disposeView(rec)
    this.deps.emit(event)
  }

  private disposeView(rec: Rec): void {
    try {
      rec.view.dispose()
    } catch (err) {
      this.deps.log('error', `could not release the layer of ${rec.id}`, err)
    }
  }
}
