// Output-device contexts (devices.ts) with fake AudioContexts and a fake clock: item 5 (recovery)
// and the fallback rules the audio and output windows share (item 4).

import { beforeEach, describe, expect, it } from 'vitest'
import { DeviceContexts, RESUME_TIMEOUT_MS, type ContextLike } from '../../../src/renderer/audio/devices'
import { FakeClock } from './fakes'

class FakeCtx implements ContextLike {
  static all: FakeCtx[] = []
  state = 'running'
  sinkId = ''
  resumes = 0
  resumeWorks = true
  private listeners = new Map<string, Set<() => void>>()
  constructor() {
    FakeCtx.all.push(this)
  }
  setSinkId = (id: string) => {
    if (!present.has(id)) return Promise.reject(new Error('NotFoundError'))
    this.sinkId = id
    return Promise.resolve()
  }
  resume() {
    this.resumes++
    if (this.resumeWorks && this.state !== 'closed') this.set('running')
    return Promise.resolve()
  }
  close() {
    this.set('closed')
    return Promise.resolve()
  }
  addEventListener(t: string, fn: () => void) {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set())
    this.listeners.get(t)!.add(fn)
  }
  removeEventListener(t: string, fn: () => void) {
    this.listeners.get(t)?.delete(fn)
  }
  set(state: string) {
    this.state = state
    for (const fn of [...(this.listeners.get('statechange') ?? [])]) fn()
  }
  fire(type: string) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn()
  }
}

let present: Set<string>
let clock: FakeClock
let lost: Array<[FakeCtx, string]>
let logs: string[]
let devices: DeviceContexts<FakeCtx>
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  FakeCtx.all = []
  present = new Set(['usb-1', 'hdmi'])
  clock = new FakeClock()
  lost = []
  logs = []
  devices = new DeviceContexts<FakeCtx>({
    create: () => new FakeCtx(),
    listOutputs: () => Promise.resolve(['default', ...present]),
    log: (level, m) => logs.push(`${level} ${m}`),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onLost: (ctx, reason) => lost.push([ctx, reason]),
  })
})

describe('device contexts', () => {
  it.each([true, false])('a replaced sink falls back without disabling its replacement (old open succeeds: %s)', async (succeeds) => {
    let settleSink = () => {}
    const contexts = new DeviceContexts<FakeCtx>({
      create: () => {
        const ctx = new FakeCtx()
        if (FakeCtx.all.length === 1) ctx.setSinkId = () => new Promise((resolve, reject) => {
          settleSink = () => succeeds ? resolve() : reject(new Error('unplugged during selection'))
        })
        return ctx
      },
      listOutputs: () => Promise.resolve([...present]),
      log: () => undefined,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onLost: () => undefined,
    })
    const obsolete = contexts.get('usb-1')
    present.delete('usb-1')
    await contexts.devicesChanged()
    present.add('usb-1')
    await contexts.devicesChanged()
    const replacement = await contexts.get('usb-1')
    settleSink()
    expect((await obsolete).fallback).toBe(true)
    expect(contexts.isUnavailable('usb-1')).toBe(false)
    expect((await contexts.get('usb-1')).ctx).toBe(replacement.ctx)
    contexts.dispose()
  })

  it('retries a sink when a fresh device list confirmed it before an obsolete selection failed', async () => {
    let failSelection: (error: Error) => void = () => undefined
    const contexts = new DeviceContexts<FakeCtx>({
      create: () => {
        const ctx = new FakeCtx()
        if (FakeCtx.all.length === 1) ctx.setSinkId = () => new Promise((_, reject) => { failSelection = reject })
        return ctx
      },
      listOutputs: () => Promise.resolve([...present]),
      log: () => undefined,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onLost: () => undefined,
    })
    const opening = contexts.get('usb-1')
    await contexts.devicesChanged()
    failSelection(new Error('sink failed before it came back'))
    expect((await opening).fallback).toBe(true)
    expect(await contexts.get('usb-1')).toMatchObject({ deviceKey: 'usb-1', fallback: false })
    contexts.dispose()
  })

  it('uses only the latest device list when notifications resolve out of order', async () => {
    const lists: Array<(ids: string[]) => void> = []
    const contexts = new DeviceContexts<FakeCtx>({
      create: () => new FakeCtx(),
      listOutputs: () => new Promise((resolve) => lists.push(resolve)),
      log: () => undefined,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onLost: (ctx, reason) => lost.push([ctx, reason]),
    })
    const usb = (await contexts.get('usb-1')).ctx
    const older = contexts.devicesChanged()
    const newer = contexts.devicesChanged()
    lists[1]!(['usb-1'])
    await newer
    lists[0]!([])
    await older
    expect(usb.state).toBe('running')
    expect(lost).toEqual([])
    contexts.dispose()
  })

  it('retries background resume when the previous promise never settles', async () => {
    const { ctx } = await devices.get('usb-1')
    ctx.resume = () => {
      ctx.resumes++
      return new Promise(() => undefined)
    }
    ctx.set('interrupted')
    clock.advance(250)
    clock.advance(RESUME_TIMEOUT_MS)
    await flush()
    clock.advance(500)
    expect(ctx.resumes).toBe(2)
    devices.dispose()
    clock.advance(RESUME_TIMEOUT_MS + 5_000)
    await flush()
    expect(clock.pending()).toBe(0)
  })
  it('one context per device; the same device reuses it', async () => {
    const a = await devices.get('usb-1')
    const b = await devices.get('usb-1')
    const d = await devices.get(null)
    expect(a.ctx).toBe(b.ctx)
    expect(a.ctx.sinkId).toBe('usb-1')
    expect(d.ctx).not.toBe(a.ctx)
    expect(await devices.get('default')).toMatchObject({ ctx: d.ctx, deviceKey: '' })
  })

  it('an unknown device falls back to the default, says so in the log, and never fails', async () => {
    const r = await devices.get('nope')
    expect(r).toMatchObject({ deviceKey: '', fallback: true })
    expect(r.ctx).toBe((await devices.get(null)).ctx)
    const again = await devices.get('nope')
    expect(again.fallback).toBe(true)
    expect(logs.filter((l) => l.includes('nope'))).toHaveLength(2) // every cue says so
  })

  it('item 5: a suspended or interrupted context is resumed, with backoff, until it runs', async () => {
    const { ctx } = await devices.get('usb-1')
    ctx.resumeWorks = false
    ctx.set('interrupted')
    clock.advance(250)
    await flush()
    expect(ctx.resumes).toBe(1)
    clock.advance(499)
    await flush()
    expect(ctx.resumes).toBe(1)
    clock.advance(1)
    await flush()
    expect(ctx.resumes).toBe(2)
    ctx.resumeWorks = true
    clock.advance(1_000)
    await flush()
    expect(ctx.state).toBe('running')
    expect(clock.pending()).toBe(0)
  })

  it('retries an unsuccessful initial resume without a state change', async () => {
    const ctx = new FakeCtx()
    ctx.state = 'suspended'
    ctx.resumeWorks = false
    const contexts = new DeviceContexts<FakeCtx>({
      create: () => ctx,
      retryInitialResume: true,
      listOutputs: () => Promise.resolve([]),
      log: () => undefined,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onLost: () => undefined,
    })
    expect((await contexts.get(null)).ctx).toBe(ctx)
    expect(ctx.resumes).toBe(1)
    ctx.resumeWorks = true
    clock.advance(250)
    await flush()
    expect(ctx.resumes).toBe(2)
    expect(ctx.state).toBe('running')
    expect(clock.pending()).toBe(0)
    contexts.dispose()
  })

  it('item 5: a device that disappears is closed and reported lost; its cues use the default until it returns', async () => {
    const usb = (await devices.get('usb-1')).ctx
    present.delete('usb-1')
    await devices.devicesChanged()
    expect(usb.state).toBe('closed')
    expect(lost).toEqual([[usb, 'the audio output device was disconnected']])
    const meanwhile = await devices.get('usb-1')
    expect(meanwhile).toMatchObject({ deviceKey: '', fallback: true })
    expect(meanwhile.ctx.state).toBe('running') // never the dead one
    // It comes back: the next cue opens it again.
    present.add('usb-1')
    await devices.devicesChanged()
    const back = await devices.get('usb-1')
    expect(back.fallback).toBe(false)
    expect(back.ctx).not.toBe(usb)
    expect(back.ctx.sinkId).toBe('usb-1')
    expect(back.ctx.state).toBe('running')
  })

  it('item 5: a context that closes or errors by itself is reported lost and replaced', async () => {
    const first = (await devices.get(null)).ctx
    first.fire('error')
    expect(lost.map(([c]) => c)).toEqual([first])
    const second = (await devices.get(null)).ctx
    expect(second).not.toBe(first)
    second.set('closed')
    expect(lost).toHaveLength(2)
    expect((await devices.get(null)).ctx).not.toBe(second)
  })

  it.each(['closed', 'error'])('reopens a named output after its context is %s', async (failure) => {
    const first = (await devices.get('usb-1')).ctx
    if (failure === 'closed') first.set('closed')
    else first.fire('error')
    const next = await devices.get('usb-1')
    expect(next).toMatchObject({ deviceKey: 'usb-1', fallback: false })
    expect(next.ctx).not.toBe(first)
    expect(lost.map(([ctx]) => ctx)).toEqual([first])
  })

  it('ensureRunning is bounded and false for a dead context', async () => {
    const { ctx } = await devices.get(null)
    ctx.resumeWorks = false
    ctx.state = 'suspended'
    expect(await devices.ensureRunning(ctx)).toBe(false)
    ctx.state = 'closed'
    expect(await devices.ensureRunning(ctx)).toBe(false)
  })

  it('dispose closes everything and cancels timers', async () => {
    const { ctx } = await devices.get('hdmi')
    ctx.resumeWorks = false
    ctx.set('suspended')
    devices.dispose()
    expect(FakeCtx.all.every((c) => c.state === 'closed')).toBe(true)
    expect(clock.pending()).toBe(0)
    expect(lost).toEqual([])
  })

  // Audit finding 9: one fallback rule for audio cues and video soundtracks.
  it('getRunning: a device that accepts selection but never runs falls back to a running default, and says so', async () => {
    const usb = (await devices.get('usb-1')).ctx
    usb.resumeWorks = false
    usb.state = 'suspended'
    const r = await devices.getRunning('usb-1')
    expect(r.running).toBe(true)
    expect(r.fallback).toBe(true)
    expect(r.deviceKey).toBe('')
    expect(r.ctx).not.toBe(usb)
    expect(r.ctx.state).toBe('running')
    expect(logs.some((l) => l.includes('usb-1 is not running; playing on the system default'))).toBe(true)
  })

  it('getRunning: a running device is used as it is; a suspended one that resumes is not a fallback', async () => {
    const first = await devices.getRunning('usb-1')
    expect(first).toMatchObject({ running: true, fallback: false, deviceKey: 'usb-1' })
    first.ctx.state = 'suspended'
    const again = await devices.getRunning('usb-1')
    expect(again.ctx).toBe(first.ctx)
    expect(again).toMatchObject({ running: true, fallback: false })
    expect(FakeCtx.all).toHaveLength(1)
  })

  it('getRunning: when neither the device nor the default runs it reports that, with the requested context', async () => {
    const usb = (await devices.get('usb-1')).ctx
    const def = (await devices.get(null)).ctx
    for (const c of [usb, def]) {
      c.resumeWorks = false
      c.state = 'suspended'
    }
    const r = await devices.getRunning('usb-1')
    expect(r.running).toBe(false)
    expect(r.ctx).toBe(usb)
    const d = await devices.getRunning(null)
    expect(d.running).toBe(false)
    expect(d.ctx).toBe(def)
  })

  it('getRunning: a resume that never settles is bounded by the given timeout', async () => {
    const def = (await devices.get(null)).ctx
    def.state = 'suspended'
    def.resume = () => new Promise<void>(() => undefined)
    let settled: boolean | null = null
    void devices.getRunning(null, 500).then((r) => (settled = r.running))
    await flush()
    clock.advance(499)
    await flush()
    expect(settled).toBeNull()
    clock.advance(1)
    await flush()
    expect(settled).toBe(false)
  })
})
