import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { describe, expect, it } from 'vitest'
import { FrameSubscribers } from '../../../src/main/lighting/frameSubscribers'

let nextId = 1
class FakeContents extends EventEmitter {
  readonly id = nextId++
  destroyed = false
  isDestroyed() {
    return this.destroyed
  }
  navigate(isMainFrame: boolean, isSameDocument = false) {
    this.emit('did-start-navigation', { isMainFrame, isSameDocument }, 'file:///x', isSameDocument, isMainFrame)
  }
}
const wc = (c: FakeContents) => c as unknown as WebContents
const EVENTS = ['destroyed', 'render-process-gone', 'did-start-navigation'] as const
const listeners = (c: FakeContents) => EVENTS.map((e) => c.listenerCount(e))
const targets = (s: FrameSubscribers) => {
  const ids: number[] = []
  s.forEach((c) => ids.push(c.id))
  return ids
}

describe('FrameSubscribers', () => {
  it('subscribe and unsubscribe; subscribing twice adds nothing', () => {
    const subs = new FrameSubscribers()
    const a = new FakeContents()
    const b = new FakeContents()
    subs.set(wc(a), true)
    subs.set(wc(a), true)
    subs.set(wc(b), true)
    expect(subs.size).toBe(2)
    expect(listeners(a)).toEqual([1, 1, 1])
    subs.set(wc(a), false)
    subs.set(wc(a), false)
    expect(targets(subs)).toEqual([b.id])
    expect(listeners(a)).toEqual([0, 0, 0])
  })

  it('ends a subscription when the window is destroyed, its renderer crashes, or its main frame reloads', () => {
    const subs = new FrameSubscribers()
    const destroyed = new FakeContents()
    const crashed = new FakeContents()
    const reloaded = new FakeContents()
    const stays = new FakeContents()
    for (const c of [destroyed, crashed, reloaded, stays]) subs.set(wc(c), true)

    destroyed.destroyed = true
    destroyed.emit('destroyed')
    crashed.emit('render-process-gone', {}, { reason: 'crashed' })
    stays.navigate(false) // a subframe navigating
    stays.navigate(true, true) // a same-document (hash) navigation
    reloaded.navigate(true)

    expect(targets(subs)).toEqual([stays.id])
    for (const c of [crashed, reloaded]) expect(listeners(c)).toEqual([0, 0, 0])
    // The reloaded page subscribes again like a new one.
    subs.set(wc(reloaded), true)
    expect(subs.size).toBe(2)
  })

  it('never sends to a destroyed window and does not grow over many subscribe/reload cycles', () => {
    const subs = new FrameSubscribers()
    const c = new FakeContents()
    for (let i = 0; i < 1_000; i++) {
      subs.set(wc(c), true)
      c.navigate(true)
    }
    expect(subs.size).toBe(0)
    expect(listeners(c)).toEqual([0, 0, 0])

    const gone = new FakeContents()
    subs.set(wc(gone), true)
    gone.destroyed = true // destroyed without the event reaching us yet
    expect(targets(subs)).toEqual([])
    expect(subs.size).toBe(0)
    subs.set(wc(gone), true) // a destroyed window cannot subscribe
    expect(subs.size).toBe(0)
  })

  it('clear() drops everything and detaches', () => {
    const subs = new FrameSubscribers()
    const a = new FakeContents()
    subs.set(wc(a), true)
    subs.clear()
    expect(subs.size).toBe(0)
    expect(listeners(a)).toEqual([0, 0, 0])
  })
})
