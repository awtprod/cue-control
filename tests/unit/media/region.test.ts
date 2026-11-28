// Trim and loop of streamed audio and video (region.ts), with a fake element and a fake clock.

import { beforeEach, describe, expect, it } from 'vitest'
import { onFileEnded, regionAction, StreamRegion, usesNativeLoop, type ElementLike } from '../../../src/renderer/audio/region'
import { FakeClock } from './fakes'

class FakeElement implements ElementLike {
  currentTime = 0
  duration = 6
  loop = false
  plays = 0
  private ended = new Set<() => void>()
  play() {
    this.plays++
    return Promise.resolve()
  }
  addEventListener(_t: 'ended', fn: () => void) {
    this.ended.add(fn)
  }
  removeEventListener(_t: 'ended', fn: () => void) {
    this.ended.delete(fn)
  }
  fireEnded() {
    for (const fn of [...this.ended]) fn()
  }
  listeners() {
    return this.ended.size
  }
}

let clock: FakeClock
let el: FakeElement
let ends: number
let errors: string[]
const region = (cue: { inMs: number; outMs: number | null; loop: boolean }) =>
  new StreamRegion(el, cue, { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, onEnd: () => ends++, onError: (m) => errors.push(m) })

beforeEach(() => {
  clock = new FakeClock()
  el = new FakeElement()
  ends = 0
  errors = []
})

describe('region decisions', () => {
  it('continues inside the region, loops or ends at the out point', () => {
    const trimmed = { inMs: 1_000, outMs: 2_000, loop: false }
    expect(regionAction(1_500, trimmed, 6_000, 20)).toBe('continue')
    expect(regionAction(1_985, trimmed, 6_000, 20)).toBe('end')
    expect(regionAction(1_985, { ...trimmed, loop: true }, 6_000, 20)).toBe('loop')
    expect(regionAction(5_000, { inMs: 0, outMs: null, loop: false }, 6_000, 20)).toBe('continue')
    expect(regionAction(3_990, { inMs: 0, outMs: 9_000, loop: false }, 4_000, 20)).toBe('end') // out past the file: the file's end
  })

  it('item 2: a looping cue restarts when its file runs out; only a non-looping one ends', () => {
    expect(onFileEnded({ inMs: 5_000, outMs: null, loop: true })).toBe('restart')
    expect(onFileEnded({ inMs: 1_000, outMs: 2_000, loop: true })).toBe('restart')
    expect(onFileEnded({ inMs: 0, outMs: null, loop: false })).toBe('end')
    expect(usesNativeLoop({ inMs: 0, outMs: null, loop: true })).toBe(true)
    expect(usesNativeLoop({ inMs: 5_000, outMs: null, loop: true })).toBe(false)
  })
})

describe('StreamRegion', () => {
  it('item 2: a streamed loop from an in point with no out point restarts at the in point every time the file ends', async () => {
    const r = region({ inMs: 5_000, outMs: null, loop: true })
    r.start()
    expect(el.loop).toBe(false)
    for (let i = 1; i <= 3; i++) {
      el.currentTime = 6
      el.fireEnded()
      await Promise.resolve()
      expect(el.currentTime).toBe(5)
      expect(r.loops).toBe(i)
    }
    expect(el.plays).toBe(3)
    expect(ends).toBe(0)
    expect(errors).toEqual([])
  })

  it('item 2: a trimmed loop whose out-point timer is late still loops when the file ends first', () => {
    el.duration = 1.9 // the real end precedes the out point
    const r = region({ inMs: 500, outMs: 2_000, loop: true })
    r.start()
    el.currentTime = 1.9
    el.fireEnded()
    expect(el.currentTime).toBe(0.5)
    expect(ends).toBe(0)
  })

  it('a trimmed loop jumps back at the out point on its timer', () => {
    const r = region({ inMs: 1_000, outMs: 2_000, loop: true })
    el.currentTime = 1
    r.start()
    el.currentTime = 1.995
    clock.advance(250)
    expect(el.currentTime).toBe(1)
    expect(r.loops).toBe(1)
  })

  it('a non-looping trim ends once at the out point; the file ending ends it too', () => {
    const r = region({ inMs: 0, outMs: 1_000, loop: false })
    r.start()
    el.currentTime = 0.995
    clock.advance(250)
    expect(ends).toBe(1)
    el.fireEnded()
    expect(ends).toBe(1) // stopped: listeners and timers are gone
    expect(el.listeners()).toBe(0)
    expect(clock.pending()).toBe(0)
    const plain = region({ inMs: 0, outMs: null, loop: false })
    plain.start()
    el.fireEnded()
    expect(ends).toBe(2)
  })

  it('an untrimmed loop uses the element loop; stop releases everything', () => {
    const r = region({ inMs: 0, outMs: null, loop: true })
    r.start()
    expect(el.loop).toBe(true)
    r.stop()
    expect(el.listeners()).toBe(0)
    expect(clock.pending()).toBe(0)
  })
})
