// Audit finding 9: where an output window sends a video's sound, and what it tells the operator
// when there is nowhere working to send it. Real DeviceContexts over fake AudioContexts.

import { beforeEach, describe, expect, it } from 'vitest'
import { DeviceContexts, type ContextLike } from '../../../src/renderer/audio/devices'
import { NO_SOUND_OUTPUT, SOUND_OPEN_MS, SOUND_RESUME_MS, SOUND_ROUTE_MS, soundRoute } from '../../../src/renderer/output/soundRoute'
import { FIRST_FRAME_TIMEOUT_MS } from '../../../src/shared/mediaTiming'
import { FakeClock } from './fakes'

class Ctx implements ContextLike {
  state = 'running'
  sinkId = ''
  /** 'ok' runs; 'refuses' settles but stays suspended; 'hangs' never settles. */
  resumeMode: 'ok' | 'refuses' | 'hangs' = 'ok'
  /** How long selecting the device takes. */
  sinkDelayMs = 0
  /** How long an 'ok' resume takes to run. */
  resumeDelayMs = 0
  /** How many times it was asked to resume. */
  resumes = 0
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
    this.resumes++
    if (this.resumeMode === 'hangs') return new Promise<void>(() => undefined)
    if (this.resumeMode === 'refuses') return Promise.resolve()
    const run = () => {
      if (this.state !== 'closed') this.state = 'running'
    }
    if (this.resumeDelayMs === 0) {
      run()
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      clock.setTimeout(() => {
        run()
        resolve()
      }, this.resumeDelayMs)
    })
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
/** What the route itself logged (also in `logs`, with the devices' lines). */
let routeLogs: string[]
let devices: DeviceContexts<Ctx>
let made: Ctx[]
/** What the next created context does when asked to resume. */
let nextMode: Ctx['resumeMode'][]
/** How long the next created context takes to select its device. */
let nextSinkDelayMs: number
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
/** A video asks for its sound route; `lookupMs` is how long reading the show's device takes. */
const route = (deviceId: string | null, lookupMs = 0) =>
  soundRoute<Ctx>({
    devices,
    deviceId: () => new Promise((resolve) => (lookupMs > 0 ? clock.setTimeout(() => resolve(deviceId), lookupMs) : resolve(deviceId))),
    log: (level, m) => {
      logs.push(`${level} ${m}`)
      routeLogs.push(`${level} ${m}`)
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
/** Run `p` to its end, advancing the fake clock in `stepMs` steps as far as needed. */
async function settle<T>(p: Promise<T>, stepMs = 25): Promise<{ value: T; tookMs: number }> {
  let done: { value: T } | null = null
  void p.then((value) => (done = { value }))
  const start = clock.t
  for (let i = 0; i < 10_000 / stepMs && done === null; i++) {
    await flush()
    if (done === null) clock.advance(stepMs)
  }
  if (done === null) throw new Error('never settled')
  return { value: (done as { value: T }).value, tookMs: clock.t - start }
}
/** Let everything a decided route left behind (losing branches, the devices' own waits) play out. */
async function later(ms = 5_000) {
  for (let t = 0; t < ms; t += 25) {
    clock.advance(25)
    await flush()
  }
}
/**
 * A context opened earlier that is suspended now (its first resume was refused), as after an OS
 * audio interruption. `next` is what it does when a video asks it to resume.
 */
async function openSuspended(deviceId: string | null, next: Partial<Pick<Ctx, 'resumeMode' | 'resumeDelayMs'>>): Promise<Ctx> {
  nextMode = ['refuses']
  const { ctx } = await devices.get(deviceId)
  Object.assign(ctx, next)
  ctx.resumes = 0
  logs.length = 0
  return ctx
}

beforeEach(() => {
  clock = new FakeClock()
  logs = []
  routeLogs = []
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
    // still waits the whole budget for the default, and then stays routed to the device.
    for (let i = 0; i < 400; i++) {
      clock.advance(25)
      await flush()
    }
    const second = await settle(route('usb-1'))
    expect(second.tookMs).toBe(SOUND_ROUTE_MS)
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

// Any video after the first: both contexts are already open. A resume that is slow is not a resume
// that failed, so the default is waited for until the route budget ends, not for one fixed step.
describe('video sound route with both outputs open and suspended', () => {
  const NOTHING_RUNS = ['warn no audio output is running for video sound']

  it("the device refuses at once and the default runs 600 ms later: the sound is on the default, with no warning", async () => {
    const fallback = await openSuspended(null, { resumeMode: 'ok', resumeDelayMs: 600 })
    const device = await openSuspended('usb-1', { resumeMode: 'refuses' })
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx: fallback, problem: null })
    expect(fallback.state).toBe('running')
    expect(tookMs).toBe(600)
    expect(routeLogs).toEqual(['warn audio output usb-1 is not running; playing on the system default'])
    await later()
    expect(routeLogs).toHaveLength(1)
    expect([device.resumes, fallback.resumes]).toEqual([1, 1])
    expect(clock.pending()).toBe(0)
  })

  it('the device hangs and the default takes 1200 ms: still the default, each context asked to resume once', async () => {
    const fallback = await openSuspended(null, { resumeMode: 'ok', resumeDelayMs: 1_200 })
    const device = await openSuspended('usb-1', { resumeMode: 'hangs' })
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx: fallback, problem: null })
    expect(tookMs).toBe(SOUND_RESUME_MS + 1_200)
    await later()
    expect(routeLogs).toEqual(['warn audio output usb-1 is not running; playing on the system default'])
    expect([device.resumes, fallback.resumes]).toEqual([1, 1])
    expect(clock.pending()).toBe(0)
  })

  it.each(['resumes', 'hangs'] as const)('keeps the recovered show device when the default %s', async (mode) => {
    await openSuspended(null, mode === 'resumes' ? { resumeMode: 'ok', resumeDelayMs: 1_000 } : { resumeMode: 'hangs' })
    const device = await openSuspended('usb-1', { resumeMode: 'ok', resumeDelayMs: 700 })
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx: device, problem: null })
    expect(tookMs).toBeLessThanOrEqual(SOUND_ROUTE_MS)
    expect(routeLogs).toEqual([])
  })

  it('the default is used when it runs 5 ms before the route budget ends', async () => {
    const fallback = await openSuspended(null, { resumeMode: 'ok', resumeDelayMs: SOUND_ROUTE_MS - SOUND_RESUME_MS - 5 })
    await openSuspended('usb-1', { resumeMode: 'hangs' })
    const { value, tookMs } = await settle(route('usb-1'), 5)
    expect(value).toEqual({ ctx: fallback, problem: null })
    expect(tookMs).toBe(SOUND_ROUTE_MS - 5)
  })

  for (const [name, next] of [
    ['runs only as the route budget ends', { resumeMode: 'ok', resumeDelayMs: SOUND_ROUTE_MS - SOUND_RESUME_MS }],
    ['never answers', { resumeMode: 'hangs' }],
  ] as const) {
    it(`a default that ${name} is too late: warned at exactly the budget, routed to the device, said once`, async () => {
      const fallback = await openSuspended(null, next)
      const device = await openSuspended('usb-1', { resumeMode: 'hangs' })
      const { value, tookMs } = await settle(route('usb-1'), 5)
      expect(value).toEqual({ ctx: device, problem: NO_SOUND_OUTPUT })
      expect(tookMs).toBe(SOUND_ROUTE_MS)
      expect(routeLogs).toEqual(NOTHING_RUNS)
      await later()
      expect(routeLogs).toEqual(NOTHING_RUNS)
      expect([device.resumes, fallback.resumes]).toEqual([1, 1])
      expect(clock.pending()).toBe(0)
    })
  }

  it('both refuse at once: warned at once, with no wait for the budget', async () => {
    await openSuspended(null, { resumeMode: 'refuses' })
    const device = await openSuspended('usb-1', { resumeMode: 'refuses' })
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx: device, problem: NO_SOUND_OUTPUT })
    expect(tookMs).toBe(0)
    expect(routeLogs).toEqual(NOTHING_RUNS)
    expect(clock.pending()).toBe(0)
  })

  it('a show on the system default waits for it the same way', async () => {
    const fallback = await openSuspended(null, { resumeMode: 'ok', resumeDelayMs: 600 })
    const slow = await settle(route(null))
    expect(slow.value).toEqual({ ctx: fallback, problem: null })
    expect(slow.tookMs).toBe(600)
    expect(routeLogs).toEqual([])
    expect(fallback.resumes).toBe(1)

    Object.assign(fallback, { state: 'suspended', resumeMode: 'hangs' })
    const stuck = await settle(route(null), 5)
    expect(stuck.value).toEqual({ ctx: fallback, problem: NO_SOUND_OUTPUT })
    expect(stuck.tookMs).toBe(SOUND_ROUTE_MS)
    await later()
    expect(routeLogs).toEqual(NOTHING_RUNS)
    expect(fallback.resumes).toBe(2)
  })

  it('a suspended device that runs within its own step is still preferred to a default that is running', async () => {
    const fallback = (await devices.get(null)).ctx
    const device = await openSuspended('usb-1', { resumeMode: 'ok', resumeDelayMs: SOUND_RESUME_MS - 100 })
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx: device, problem: null })
    expect(tookMs).toBe(SOUND_RESUME_MS - 100)
    expect(routeLogs).toEqual([])
    expect(fallback.resumes).toBe(0)
  })
})

describe('video sound route: the paths that lose say and do nothing more', () => {
  it('the device finishes opening while the default is mid-resume: the device, and no line about the default', async () => {
    const fallback = await openSuspended(null, { resumeMode: 'ok', resumeDelayMs: 300 })
    nextSinkDelayMs = SOUND_OPEN_MS + 200
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value.ctx?.sinkId).toBe('usb-1')
    expect(value.problem).toBeNull()
    expect(tookMs).toBe(SOUND_OPEN_MS + 200)
    await later()
    expect(routeLogs).toEqual([])
    expect(fallback.resumes).toBe(1)
  })

  it('the default stood in for a device still opening: the device is not resumed again when its open ends', async () => {
    const fallback = (await devices.get(null)).ctx
    nextMode = ['hangs']
    const { value, tookMs } = await settle(route('usb-1'))
    expect(value).toEqual({ ctx: fallback, problem: null })
    expect(tookMs).toBe(SOUND_OPEN_MS)
    await later()
    expect(routeLogs).toEqual([`warn the show's audio output was not ready within ${SOUND_OPEN_MS} ms; this video's sound plays on the system default`])
    expect(made[1]?.resumes).toBe(1) // its own open, nothing after the route was decided
    expect(fallback.resumes).toBe(0)
  })

  it('the budget ran out with the device still opening: nothing is resumed or said after it', async () => {
    const fallback = await openSuspended(null, { resumeMode: 'hangs' })
    nextMode = ['hangs']
    const { value, tookMs } = await settle(route('usb-1'), 5)
    expect(value).toEqual({ ctx: null, problem: NO_SOUND_OUTPUT })
    expect(tookMs).toBe(SOUND_ROUTE_MS)
    await later()
    expect(routeLogs).toEqual([`warn no audio output for video sound within ${SOUND_ROUTE_MS} ms; playing muted`])
    expect([made[1]?.resumes, fallback.resumes]).toEqual([1, 1])
  })
})

// The show's device is read over IPC the first time (showDevice.ts), which can take a while.
describe('video sound route when reading the show device is slow', () => {
  it('the route budget runs from the video, not from the answer', async () => {
    await openSuspended(null, { resumeMode: 'hangs' })
    const device = await openSuspended('usb-1', { resumeMode: 'hangs' })
    const { value, tookMs } = await settle(route('usb-1', 300), 5)
    expect(value).toEqual({ ctx: device, problem: NO_SOUND_OUTPUT })
    expect(tookMs).toBe(SOUND_ROUTE_MS)
    expect(clock.pending()).toBe(0)
  })

  it('a default that runs in what is left of the budget is used', async () => {
    const fallback = await openSuspended(null, { resumeMode: 'ok', resumeDelayMs: 1_100 })
    await openSuspended('usb-1', { resumeMode: 'hangs' })
    const { value, tookMs } = await settle(route('usb-1', 300), 5)
    expect(value).toEqual({ ctx: fallback, problem: null })
    expect(tookMs).toBe(300 + SOUND_RESUME_MS + 1_100)
  })

  it('a device still opening: the stand-in default is not waited for past the budget', async () => {
    const fallback = await openSuspended(null, { resumeMode: 'hangs' })
    nextMode = ['hangs']
    const { value, tookMs } = await settle(route('usb-1', 300), 5)
    expect(value).toEqual({ ctx: null, problem: NO_SOUND_OUTPUT })
    expect(tookMs).toBe(SOUND_ROUTE_MS)
    expect(fallback.resumes).toBe(1)
    expect(clock.pending()).toBe(1) // only the device's own open is still waiting
  })
})
