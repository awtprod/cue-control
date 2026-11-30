// The output window's layer stack and its layer-0 handoff, with fake views on a fake clock.

import { beforeEach, describe, expect, it } from 'vitest'
import { createVideoCue } from '../../../src/shared/defaults'
import type { MediaEvent } from '../../../src/shared/engine'
import type { Curve, VideoCue } from '../../../src/shared/schema'
import { durationMs, finalLevel, levelAt, type Segment } from '../../../src/renderer/audio/envelope'
import { OutputStack, zIndexFor, type LayerHooks, type LayerView, type PlayCommand } from '../../../src/renderer/output/stack'
import { FakeClock } from './fakes'

let clock: FakeClock
let events: MediaEvent[]
let views: Map<string, FakeView>
let stack: OutputStack

class FakeView implements LayerView {
  seg: Segment = { kind: 'hold', level: 0 }
  segAt = 0
  frozen = false
  disposed = false
  started = false
  z = 0
  private timer: unknown = null
  constructor(
    readonly cmd: PlayCommand,
    readonly hooks: LayerHooks,
  ) {}
  start() {
    this.started = true
  }
  fade(seg: Segment, done: () => void) {
    if (this.timer !== null) clock.clearTimeout(this.timer)
    this.seg = seg
    this.segAt = clock.t
    this.timer = clock.setTimeout(() => {
      this.timer = null
      this.seg = { kind: 'hold', level: finalLevel(seg) }
      done()
    }, durationMs(seg))
  }
  level() {
    return levelAt(this.seg, clock.t - this.segAt)
  }
  hold() {
    if (this.timer !== null) clock.clearTimeout(this.timer)
    this.timer = null
    this.seg = { kind: 'hold', level: this.level() }
  }
  setFrozen(f: boolean) {
    this.frozen = f
  }
  setOrder(z: number) {
    this.z = z
  }
  dispose() {
    if (this.timer !== null) clock.clearTimeout(this.timer)
    this.disposed = true
  }
  /** The browser presented the first frame. */
  present(durationMs: number | null = 4_000, positionMs?: number) {
    this.hooks.presented(durationMs, positionMs)
  }
}

const cue = (overrides: Partial<VideoCue> = {}) => createVideoCue('out', { media: { path: 'v.webm', kind: 'video', durationMs: 4_000, width: 16, height: 9 }, ...overrides })
const play = (instanceId: string, extra: Partial<PlayCommand> = {}, c: VideoCue = cue()): void =>
  stack.handle({ kind: 'play', instanceId, cue: c, fadeInMs: 0, fadeInCurve: 'linear', lateByMs: 0, replaces: [], url: `cue-media://media/${instanceId}`, ...extra })
const fadeOut = (instanceId: string, fadeOutMs: number, curve: Curve = 'linear') => stack.handle({ kind: 'fade-out', instanceId, fadeOutMs, curve })
const view = (id: string) => views.get(id) as FakeView
const ev = () => events.map((e) => `${e.kind}:${e.instanceId}`)
const alive = () => stack.info().map((l) => l.instanceId)

beforeEach(() => {
  clock = new FakeClock()
  events = []
  views = new Map()
  stack = new OutputStack({
    create: (cmd, hooks) => {
      const v = new FakeView(cmd, hooks)
      views.set(cmd.instanceId, v)
      return v
    },
    emit: (e) => events.push(e),
    log: () => undefined,
  })
})

describe('output stack: one layer', () => {
  it('started carries where in the file the first frame is, when the layer knows (the engine times the end from it)', () => {
    play('A')
    view('A').present(4_000, 512.5)
    play('B')
    view('B').present(4_000, Number.NaN) // never a value the event schema would refuse
    play('C')
    view('C').present(null, -1)
    expect(events).toEqual([
      { kind: 'started', instanceId: 'A', durationMs: 4_000, positionMs: 512.5 },
      { kind: 'started', instanceId: 'B', durationMs: 4_000 },
      { kind: 'started', instanceId: 'C', durationMs: null },
    ])
  })

  it('is invisible until its first frame is presented, then fades in and reports started once', () => {
    play('A', { fadeInMs: 1_000 })
    expect(view('A').started).toBe(true)
    clock.advance(300)
    expect(view('A').level()).toBe(0)
    expect(ev()).toEqual([])
    view('A').present(4_000)
    expect(events).toEqual([{ kind: 'started', instanceId: 'A', durationMs: 4_000 }])
    clock.advance(500)
    expect(view('A').level()).toBeCloseTo(0.5)
    view('A').present() // duplicates are ignored
    expect(ev()).toEqual(['started:A'])
  })

  it('a late start (over 50 ms) shortens the fade-in by the lateness, not restarting it', () => {
    play('A', { fadeInMs: 1_000, lateByMs: 400 })
    view('A').present()
    expect(view('A').level()).toBeCloseTo(0.4)
    clock.advance(600)
    expect(view('A').level()).toBe(1)
  })

  it('a fade-out starts from the current level; a second one re-fades from where the first got to', () => {
    play('A', { fadeInMs: 1_000 })
    view('A').present()
    clock.advance(500) // level 0.5
    fadeOut('A', 1_000)
    clock.advance(500)
    expect(view('A').level()).toBeCloseTo(0.25)
    fadeOut('A', 100) // stopAll arriving during the fade
    expect(view('A').level()).toBeCloseTo(0.25)
    clock.advance(50)
    expect(view('A').level()).toBeCloseTo(0.125)
    clock.advance(50)
    expect(ev()).toEqual(['started:A', 'stopped:A'])
    expect(view('A').disposed).toBe(true)
  })

  it('the natural end reports ended; holdLastFrame stays up until released', () => {
    play('A')
    view('A').present()
    view('A').hooks.ended()
    expect(ev()).toEqual(['started:A', 'ended:A'])
    play('H', {}, cue({ holdLastFrame: true }))
    view('H').present()
    view('H').hooks.ended()
    expect(alive()).toEqual(['H'])
    stack.handle({ kind: 'stop', instanceId: 'H' })
    expect(ev()).toEqual(['started:A', 'ended:A', 'started:H', 'stopped:H'])
  })

  it('an error is reported once and releases the layer; later events are ignored', () => {
    play('A')
    view('A').hooks.error('Media file not found')
    view('A').present()
    view('A').hooks.ended()
    stack.handle({ kind: 'stop', instanceId: 'A' })
    expect(events).toEqual([{ kind: 'error', instanceId: 'A', message: 'Media file not found' }])
    expect(view('A').disposed).toBe(true)
  })

  it('a warning is passed on while the layer is live and does not end it (audit finding 9)', () => {
    play('A')
    view('A').hooks.warning('No working audio output')
    view('A').present()
    expect(events).toEqual([
      { kind: 'warning', instanceId: 'A', message: 'No working audio output' },
      { kind: 'started', instanceId: 'A', durationMs: 4_000 },
    ])
    expect(alive()).toEqual(['A'])
    stack.handle({ kind: 'stop', instanceId: 'A' })
    view('A').hooks.warning('late')
    expect(ev()).toEqual(['warning:A', 'started:A', 'stopped:A'])
  })

  it('stop or fade-out before the first frame stops at once', () => {
    play('A', { fadeInMs: 500 })
    fadeOut('A', 1_000)
    expect(ev()).toEqual(['stopped:A'])
  })

  it('stop-all releases everything silently (the engine has already forgotten them)', () => {
    play('A')
    play('B')
    stack.handle({ kind: 'stop-all' })
    expect(events).toEqual([])
    expect(view('A').disposed && view('B').disposed).toBe(true)
  })

  it('stacks by layer number, newer on top within a layer', () => {
    play('top', {}, cue({ layer: 2 }))
    play('base', {}, cue({ layer: 0 }))
    play('base2', {}, cue({ layer: 0 }))
    expect(view('top').z).toBe(zIndexFor(2, 1))
    expect(view('base2').z).toBeGreaterThan(view('base').z)
    expect(view('top').z).toBeGreaterThan(view('base2').z)
    expect(alive()).toEqual(['base', 'base2', 'top'])
  })
})

describe('output stack: layer-0 handoff', () => {
  beforeEach(() => {
    play('A', { fadeInMs: 1_000 })
    view('A').present()
    clock.advance(1_000)
    events = []
  })

  it('freezes A under B and removes it only when B is fully in AND presented', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    expect(view('A').frozen).toBe(true)
    expect(view('A').level()).toBe(1)
    clock.advance(400) // B has no frame yet: its fade has not even begun
    view('B').present()
    clock.advance(999)
    expect(alive()).toEqual(['A', 'B'])
    expect(view('A').level()).toBe(1)
    clock.advance(1)
    expect(alive()).toEqual(['B'])
    expect(ev()).toEqual(['started:B', 'stopped:A'])
  })

  it('a frozen layer that reaches its end holds its last frame', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('A').hooks.ended()
    expect(alive()).toEqual(['A', 'B'])
    view('B').present()
    clock.advance(1_000)
    expect(ev()).toEqual(['started:B', 'stopped:A'])
  })

  it('a 0 ms cut removes A once B is presented', () => {
    play('B', { replaces: ['A'] })
    clock.advance(100)
    expect(alive()).toEqual(['A', 'B'])
    view('B').present()
    clock.advance(0)
    expect(alive()).toEqual(['B'])
  })

  it('freezes A at its current level when it is replaced mid fade-in', () => {
    play('C', { fadeInMs: 1_000 })
    view('C').present()
    clock.advance(300)
    play('D', { fadeInMs: 1_000, replaces: ['C'] })
    clock.advance(500)
    expect(view('C').level()).toBeCloseTo(0.3)
  })

  it('B faded out first: the handoff is cancelled and A stays frozen until its own fade-out', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('B').present()
    clock.advance(500)
    fadeOut('B', 200)
    clock.advance(2_000)
    expect(alive()).toEqual(['A'])
    expect(view('A').level()).toBe(1)
    fadeOut('A', 400) // the engine sends A its own fade
    clock.advance(200)
    expect(view('A').level()).toBeCloseTo(0.5)
    clock.advance(200)
    expect(ev()).toEqual(['started:B', 'stopped:B', 'stopped:A'])
  })

  it('B stopped or failing first also cancels the handoff', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('B').hooks.error('Video did not show a frame in time')
    clock.advance(5_000)
    expect(alive()).toEqual(['A'])
    expect(ev()).toEqual(['error:B'])
  })

  it('A receiving its own fade-out leaves the handoff and obeys', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('B').present()
    clock.advance(200)
    fadeOut('A', 400)
    expect(view('A').frozen).toBe(false)
    clock.advance(400)
    expect(ev()).toEqual(['started:B', 'stopped:A'])
    clock.advance(1_000) // B completes: nothing left to hand off
    expect(ev()).toEqual(['started:B', 'stopped:A'])
    expect(alive()).toEqual(['B'])
  })

  it('holds chain: C replacing B (and A) takes over both, and both drop when C is fully in', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('B').present()
    clock.advance(500)
    play('C', { fadeInMs: 1_000, replaces: ['A', 'B'] })
    expect(view('B').level()).toBeCloseTo(0.5)
    view('C').present()
    clock.advance(999)
    expect(alive()).toEqual(['A', 'B', 'C'])
    clock.advance(1)
    expect(alive()).toEqual(['C'])
    expect(ev()).toEqual(['started:B', 'started:C', 'stopped:A', 'stopped:B'])
  })

  it('C replacing only B still inherits the layers frozen under B', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('B').present()
    clock.advance(500)
    play('C', { fadeInMs: 200, replaces: ['B'] })
    view('C').present()
    clock.advance(200)
    expect(alive()).toEqual(['C'])
  })

  it('replaces naming an instance this window does not have is harmless', () => {
    play('B', { replaces: ['ghost'] })
    view('B').present()
    clock.advance(0)
    expect(alive()).toEqual(['A', 'B'])
  })

  it('item 1: a layer replaced before its first frame stays at 0 when its frame arrives (picture and sound)', () => {
    play('C', { fadeInMs: 1_000 })
    play('D', { fadeInMs: 1_000, replaces: ['C'] })
    view('C').present() // C's first frame arrives while it is frozen under D
    clock.advance(500)
    expect(view('C').level()).toBe(0)
    expect(stack.info().find((l) => l.instanceId === 'C')?.frozen).toBe(true)
    view('D').present()
    clock.advance(1_000)
    expect(view('C').level()).toBe(0)
    expect(alive()).toEqual(['A', 'D'])
    expect(ev()).toEqual(['started:C', 'started:D', 'stopped:C'])
  })

  it('item 9: after a cancelled handoff the layer stays frozen: its media ending does not cut it', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('B').present()
    clock.advance(300)
    fadeOut('B', 100) // B leaves before reaching full: handoff cancelled
    clock.advance(100)
    view('A').hooks.ended() // A's media ends before the engine's fade-out for A arrives
    expect(alive()).toEqual(['A'])
    expect(view('A').level()).toBe(1)
    expect(stack.info()[0]?.frozen).toBe(true)
    fadeOut('A', 200) // the engine's fade for A: now it obeys
    expect(stack.info()[0]?.frozen).toBe(false)
    clock.advance(200)
    expect(ev()).toEqual(['started:B', 'stopped:B', 'stopped:A'])
  })

  it('item 9: the same holds when B failed before its first frame', () => {
    play('B', { fadeInMs: 1_000, replaces: ['A'] })
    view('B').hooks.error('Video did not show a frame in time')
    view('A').hooks.ended()
    expect(alive()).toEqual(['A'])
    expect(ev()).toEqual(['error:B'])
  })
})

