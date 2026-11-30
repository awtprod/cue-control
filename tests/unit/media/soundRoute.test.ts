// Audit finding 9: where an output window sends a video's sound, and what it tells the operator
// when there is nowhere working to send it. Real DeviceContexts over fake AudioContexts.

import { beforeEach, describe, expect, it } from 'vitest'
import { DeviceContexts, type ContextLike } from '../../../src/renderer/audio/devices'
import { NO_SOUND_OUTPUT, SOUND_OPEN_MS, SOUND_ROUTE_MS, soundRoute } from '../../../src/renderer/output/soundRoute'
import { FIRST_FRAME_TIMEOUT_MS } from '../../../src/shared/mediaTiming'
import { FakeClock } from './fakes'

class Ctx implements ContextLike {
  state = 'running'
  sinkId = ''
  /** 'ok' runs; 'refuses' settles but stays suspended; 'hangs' never settles. */
  resumeMode: 'ok' | 'refuses' | 'hangs' = 'ok'
  /** How long selecting the device takes. */
  sinkDelayMs = 0
  setSinkId = (id: string) =>
    new Promise<void>((resolve) => {
      const select = () => {
        this.sinkId = id
        resolve()
      }
      if (this.sinkDelayMs > 0) clock.setTimeout(select, this.sinkDelayMs)
      else select()
    })
  resume() {
    if (this.resumeMode === 'hangs') return new Promise<void>(() => undefined)
    if (this.resumeMode === 'ok') this.state = 'running'
    return Promise.resolve()
  }
  close() {
    this.state = 'closed'
    return Promise.resolve()
  }
  addEventListener() {}
  removeEventListener() {}
}

let clock: FakeClock
let logs: string[]
let devices: DeviceContexts<Ctx>
let made: Ctx[]
/** What the next created context does when asked to resume. */
let nextMode: Ctx['resumeMode'][]
/** How long the next created context takes to select its device. */
let nextSinkDelayMs: number
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const route = (deviceId: string | null) =>
  soundRoute<Ctx>({ devices, deviceId: () => Promise.resolve(deviceId), log: (level, m) => logs.push(`${level} ${m}`), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
/** Run `p` to its end, advancing the fake clock as far as needed. */
async function settle<T>(p: Promise<T>): Promise<{ value: T; tookMs: number }> {
  let done: { value: T } | null = null
  void p.then((value) => (done = { value }))
  const start = clock.t
  for (let i = 0; i < 400 && done === null; i++) {
    await flush()
    if (done === null) clock.advance(25)
  }
  if (done === null) throw new Error('never settled')
  return { value: (done as { value: T }).value, tookMs: clock.t - start }
}

beforeEach(() => {
  clock = new FakeClock()
  logs = []
  made = []
  nextMode = []
  nextSinkDelayMs = 0
  devices = new DeviceContexts<Ctx>({
    create: () => {
      const c = new Ctx()
      c.sinkDelayMs = nextSinkDelayMs
      nextSinkDelayMs = 0
      const mode = nextMode.shift() ?? 'ok'
      c.resumeMode = mode
      if (mode !== 'ok') c.state = 'suspended'
      made.push(c)
      return c
    },
    listOutputs: () => Promise.resolve(null),
    log: (level, m) => logs.push(`${level} ${m}`),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onLost: () => undefined,
  })
})

describe('video sound route', () => {
  it("uses the show's device when it runs: no problem to report", async () => {
    const { value } = await settle(route('usb-1'))
    expect(value.problem).toBeNull()
    expect(value.ctx?.sinkId).toBe('usb-1')
  })

  it('a device that accepts selection but never runs: the sound goes to the system default instead of nowhere', async () => {
    nextMode = ['refuses', 'ok']
    const { value } = await settle(route('usb-1'))
    expect(value.problem).toBeNull()
    expect(value.ctx).toBe(made[1])
    expect(value.ctx?.sinkId).toBe('')
    expect(value.ctx?.state).toBe('running')
    expect(logs.some((l) => l.includes('playing on the system default'))).toBe(true)
  })

  it('nothing runs: the operator is told, and the sound stays routed to the device in case it resumes', async () => {
    nextMode = ['refuses', 'refuses']
    const { value } = await settle(route('usb-1'))
    expect(value.problem).toBe(NO_SOUND_OUTPUT)
    expect(value.ctx).toBe(made[0])
  })

  it('the picture never waits past the route budget, which leaves room before the first-frame timeout', async () => {
    expect(SOUND_ROUTE_MS).toBeLessThan(FIRST_FRAME_TIMEOUT_MS)
    nextMode = ['hangs', 'hangs']
    const { value, tookMs } = await settle(route('usb-1'))
    expect(tookMs).toBeLessThanOrEqual(SOUND_ROUTE_MS)
    expect(value).toEqual({ ctx: null, problem: NO_SOUND_OUTPUT })
    // Once both contexts have been opened (each open waits for its own first resume), a video
    // only pays for the two bounded resumes.
    for (let i = 0; i < 400; i++) {
      clock.advance(25)
      await flush()
    }
    const second = await settle(route('usb-1'))
    expect(second.tookMs).toBeLessThanOrEqual(1_000)
    expect(second.value.problem).toBe(NO_SOUND_OUTPUT)
    expect(second.value.ctx).toBe(made[0])
  })

  // A device being opened waits for its own first resume, which alone takes the whole route budget:
  // the first video on a device that never starts was muted while the default was running.
  it("a device whose first resume never settles: the first video's sound is on the running default, not muted", async () => {
    await devices.get(null) // the output window keeps the system default warm
    nextMode = ['hangs']
    const first = await settle(route('usb-1'))
    expect(first.value.problem).toBeNull()
    expect(first.value.ctx).toBe(made[0])
    expect(first.value.ctx?.sinkId).toBe('')
    expect(first.value.ctx?.state).toBe('running')
    expect(first.tookMs).toBeLessThanOrEqual(SOUND_OPEN_MS + 25)
    expect(logs.some((l) => l.includes('plays on the system default'))).toBe(true)
    expect(clock.pending()).toBeLessThanOrEqual(1) // only the device's own open is still waiting
    // Once the device is open (and still stuck) the usual rule applies: one bounded resume, then the default.
    for (let i = 0; i < 400; i++) {
      clock.advance(25)
      await flush()
    }
    const second = await settle(route('usb-1'))
    expect(second.value.problem).toBeNull()
    expect(second.value.ctx).toBe(made[0])
    expect(second.tookMs).toBeLessThanOrEqual(SOUND_OPEN_MS)
  })

  it('a device that opens slowly but runs is used when it is ready before the default would stand in', async () => {
    await devices.get(null)
    nextSinkDelayMs = SOUND_OPEN_MS - 200
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value.problem).toBeNull()
    expect(value.ctx).toBe(made[1])
    expect(value.ctx?.sinkId).toBe('usb-1')
    expect(tookMs).toBeLessThan(SOUND_OPEN_MS)
  })

  it('uses the default when its resume takes most of the remaining route budget', async () => {
    nextMode = ['refuses']
    const { ctx } = await devices.get(null)
    ctx.resume = () => new Promise<void>((resolve) => {
      clock.setTimeout(() => {
        ctx.state = 'running'
        resolve()
      }, 600)
    })
    nextMode = ['hangs']
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx, problem: null })
    expect(tookMs).toBe(SOUND_OPEN_MS + 600)
  })

  it('the default stands in only when it runs: with the device opening and the default stuck, the video waits for the route budget', async () => {
    nextMode = ['refuses'] // the default: open, never running
    await devices.get(null)
    nextMode = ['hangs']
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx: null, problem: NO_SOUND_OUTPUT })
    expect(tookMs).toBe(SOUND_ROUTE_MS)
  })

  it('no Web Audio at all: muted, and said', async () => {
    devices.dispose()
    const { value } = await settle(route(null))
    expect(value).toEqual({ ctx: null, problem: NO_SOUND_OUTPUT })
    expect(clock.pending()).toBe(0)
  })
})
