import { describe, expect, it } from 'vitest'
import type { DmxDriver, DriverContext, DriverFactory } from '../../../src/main/lighting/driver'
import { OutputManager } from '../../../src/main/lighting/outputManager'
import type { DmxOutput } from '../../../src/shared/schema'
import { artnet, FakeTimers, flush, testLogger } from './helpers'

class FakeDriver implements DmxDriver {
  frames: Uint8Array[] = []
  closed = 0
  constructor(
    readonly output: DmxOutput,
    readonly ctx: DriverContext,
    private readonly throwing: ReadonlySet<string> = new Set(),
  ) {}
  send(universe: Uint8Array): void {
    if (this.throwing.has(this.output.id)) throw new Error('boom')
    this.frames.push(universe)
  }
  close(): Promise<void> {
    this.closed++
    return Promise.resolve()
  }
}

/** Per output id: 'ok' opens at once, 'fail' rejects, 'hang' never settles, or a deferred to settle by hand. */
type Behaviour = 'ok' | 'fail' | 'hang'

function harness(initial: Record<string, Behaviour> = {}) {
  const timers = new FakeTimers()
  const behaviour = new Map(Object.entries(initial))
  const drivers: FakeDriver[] = []
  const throwing = new Set<string>()
  const opens: Array<{ id: string; at: number }> = []
  const hanging: Array<{ resolve: (d: DmxDriver) => void; output: DmxOutput; ctx: DriverContext }> = []
  const factory: DriverFactory = (output, ctx) => {
    opens.push({ id: output.id, at: timers.now() })
    const b = behaviour.get(output.id) ?? 'ok'
    if (b === 'fail') return Promise.reject(new Error(`cannot open ${output.id}`))
    if (b === 'hang') return new Promise((resolve) => hanging.push({ resolve, output, ctx }))
    const d = new FakeDriver(output, ctx, throwing)
    drivers.push(d)
    return Promise.resolve(d)
  }
  const log = testLogger()
  const manager = new OutputManager({ factory, timers, log, initialBackoffMs: 500, maxBackoffMs: 4_000, openTimeoutMs: 1_000, closeTimeoutMs: 500 })
  const driverOf = (id: string) => drivers.filter((d) => d.output.id === id).at(-1)
  return { timers, behaviour, drivers, throwing, opens, hanging, manager, log, driverOf }
}

const frame = (v: number) => new Uint8Array(512).fill(v)

describe('OutputManager', () => {
  it('closes a driver that reports a fault while opening and retries once', async () => {
    const h = harness({ out: 'hang' })
    h.manager.reconcile([artnet('out')])
    const attempt = h.hanging[0]!
    const driver = new FakeDriver(attempt.output, attempt.ctx)
    attempt.ctx.onFault(new Error('port closed during setup'))
    attempt.ctx.onFault(new Error('late transport error'))
    attempt.resolve(driver)
    await flush()
    expect(h.manager.health()['out']).toMatchObject({ state: 'retrying', error: 'port closed during setup', retryInMs: 500 })
    h.manager.send('out', frame(1))
    expect(driver.frames).toHaveLength(0)
    expect(driver.closed).toBe(1)
    h.behaviour.set('out', 'ok')
    await h.timers.advance(500)
    expect(h.opens).toEqual([{ id: 'out', at: 0 }, { id: 'out', at: 500 }])
    expect(h.manager.health()['out']?.ok).toBe(true)
  })

  it('does not send an output test cancelled while its driver was opening', async () => {
    const h = harness({ out: 'hang' })
    h.manager.reconcile([artnet('out')])
    await flush()
    const cancel = new AbortController()
    const test = h.manager.test('out', frame(255), cancel.signal)
    cancel.abort()
    const attempt = h.hanging[0]!
    const driver = new FakeDriver(attempt.output, attempt.ctx)
    attempt.resolve(driver)
    expect(await test).toEqual({ ok: false, error: 'Panic cancelled the output test.' })
    expect(driver.frames).toEqual([])
    expect(await h.manager.test('out', frame(0))).toMatchObject({ ok: true })
    expect(driver.frames).toEqual([frame(0)])
  })

  it('a failing output backs off exponentially (bounded) and recovers', async () => {
    const h = harness({ bad: 'fail' })
    h.manager.reconcile([artnet('bad')])
    await flush()
    expect(h.manager.health()['bad']).toMatchObject({ ok: false, state: 'retrying', error: 'cannot open bad', retryInMs: 500 })
    await h.timers.advance(500 + 1_000 + 2_000 + 4_000 + 4_000)
    expect(h.opens.map((o) => o.at)).toEqual([0, 500, 1_500, 3_500, 7_500, 11_500])
    h.behaviour.set('bad', 'ok')
    await h.timers.advance(4_000)
    expect(h.manager.health()['bad']).toEqual({ ok: true, error: null, state: 'ok', retryInMs: null })
    h.manager.send('bad', frame(1))
    expect(h.driverOf('bad')?.frames).toHaveLength(1)
    // After it has run cleanly for a while, the backoff starts again from the beginning.
    expect(h.log.lines.some((l) => l.message.includes('recovered'))).toBe(false)
    await h.timers.advance(5_000)
    h.manager.send('bad', frame(2))
    expect(h.log.lines.some((l) => l.message.includes('recovered'))).toBe(true)
    h.driverOf('bad')?.ctx.onFault(new Error('unplugged'))
    expect(h.manager.health()['bad']).toMatchObject({ state: 'retrying', error: 'unplugged', retryInMs: 500 })
    expect(h.driverOf('bad')?.closed).toBe(1)
  })

  it('a hanging, failing or throwing output never delays or drops frames of a healthy one', async () => {
    const h = harness({ hang: 'hang', bad: 'fail' })
    h.manager.reconcile([artnet('hang'), artnet('bad'), artnet('thrower'), artnet('good')])
    await flush()
    const thrower = h.driverOf('thrower') as FakeDriver
    h.throwing.add('thrower')
    for (let i = 0; i < 100; i++) {
      for (const id of ['hang', 'bad', 'thrower', 'good']) h.manager.send(id, frame(i))
      await h.timers.advance(25)
    }
    expect(h.driverOf('good')?.frames.map((f) => f[0])).toEqual(Array.from({ length: 100 }, (_, i) => i))
    const health = h.manager.health()
    expect(health['good']?.ok).toBe(true)
    expect(health['hang']).toMatchObject({ ok: false, state: 'retrying', error: expect.stringMatching(/longer than 1000 ms/) as string })
    expect(health['thrower']).toMatchObject({ ok: false, error: 'boom' })
    expect(thrower.closed).toBe(1)
    // It opens fine but fails on every send: the backoff still grows instead of flapping at 500 ms.
    const reopenTimes = h.opens.filter((o) => o.id === 'thrower').map((o) => o.at)
    expect(reopenTimes).toEqual([0, 500, 1_500])
  })

  it('a driver that arrives after its open timed out is closed, not leaked', async () => {
    const h = harness({ slow: 'hang' })
    h.manager.reconcile([artnet('slow')])
    await h.timers.advance(1_000)
    expect(h.manager.health()['slow']?.state).toBe('retrying')
    const late = new FakeDriver(artnet('slow'), (h.hanging[0] as { ctx: DriverContext }).ctx)
    h.hanging[0]?.resolve(late)
    await flush()
    expect(late.closed).toBe(1)
    h.manager.send('slow', frame(1))
    expect(late.frames).toHaveLength(0)
  })

  it('closes a driver that resolves just as its output is removed', async () => {
    const h = harness({ slow: 'hang' })
    h.manager.reconcile([artnet('slow')])
    const attempt = h.hanging[0]!
    const driver = new FakeDriver(attempt.output, attempt.ctx)
    attempt.resolve(driver)
    await Promise.resolve()
    h.manager.reconcile([])
    await flush()
    expect(driver.closed).toBe(1)
  })

  it('reconciles show edits without touching unaffected outputs', async () => {
    const h = harness()
    h.manager.reconcile([artnet('keep'), artnet('edit', '10.0.0.1'), artnet('drop')])
    await flush()
    const keep = h.driverOf('keep') as FakeDriver
    const edit = h.driverOf('edit') as FakeDriver
    const drop = h.driverOf('drop') as FakeDriver
    h.manager.reconcile([{ ...artnet('keep'), name: 'Renamed' }, artnet('edit', '10.0.0.2'), artnet('added')])
    await flush()
    expect(keep.closed).toBe(0)
    expect(h.driverOf('keep')).toBe(keep)
    expect(edit.closed).toBe(1)
    expect(h.driverOf('edit')).not.toBe(edit)
    expect(h.driverOf('edit')?.output).toMatchObject({ host: '10.0.0.2' })
    expect(drop.closed).toBe(1)
    expect(Object.keys(h.manager.health()).sort()).toEqual(['added', 'edit', 'keep'])
    expect(h.opens.map((o) => o.id)).toEqual(['keep', 'edit', 'drop', 'edit', 'added'])
  })

  it('removing a retrying output cancels its retry', async () => {
    const h = harness({ bad: 'fail' })
    h.manager.reconcile([artnet('bad')])
    await flush()
    h.manager.reconcile([])
    await h.timers.advance(60_000)
    expect(h.opens).toHaveLength(1)
    expect(h.timers.pending).toBe(0)
  })

  it('dispose closes every driver, stops retries and closes drivers that open later', async () => {
    const h = harness({ bad: 'fail', slow: 'hang' })
    h.manager.reconcile([artnet('a'), artnet('b'), artnet('bad'), artnet('slow')])
    await flush()
    await h.manager.dispose()
    expect(h.drivers.map((d) => d.closed)).toEqual([1, 1])
    const late = new FakeDriver(artnet('slow'), (h.hanging[0] as { ctx: DriverContext }).ctx)
    h.hanging[0]?.resolve(late)
    await flush()
    expect(late.closed).toBe(1)
    await h.timers.advance(60_000)
    expect(h.opens).toHaveLength(4)
    h.manager.reconcile([artnet('again')])
    expect(h.opens).toHaveLength(4)
  })

  it('a driver whose close hangs is abandoned after the bound', async () => {
    const h = harness()
    h.manager.reconcile([artnet('a')])
    await flush()
    const d = h.driverOf('a') as FakeDriver
    d.close = () => new Promise<void>(() => undefined)
    const disposed = h.manager.dispose()
    let done = false
    void disposed.then(() => (done = true))
    await h.timers.advance(499)
    expect(done).toBe(false)
    await h.timers.advance(1)
    expect(done).toBe(true)
  })

  it('test() retries a failed output immediately and reports the outcome', async () => {
    const h = harness({ bad: 'fail' })
    h.manager.reconcile([artnet('bad'), artnet('good')])
    await flush()
    expect(await h.manager.test('bad', frame(9))).toEqual({ ok: false, error: 'cannot open bad' })
    h.behaviour.set('bad', 'ok')
    expect(await h.manager.test('bad', frame(9))).toMatchObject({ ok: true, proof: 'sending' })
    expect(h.driverOf('bad')?.frames.map((f) => f[0])).toEqual([9])
    expect(await h.manager.test('good', frame(3))).toMatchObject({ ok: true, proof: 'sending' })
    expect(await h.manager.test('missing', frame(3))).toMatchObject({ ok: false })
    expect(h.timers.now()).toBe(0) // no waiting for the backoff
  })

  it('an output id of "__proto__" is an ordinary key in health()', async () => {
    const h = harness()
    h.manager.reconcile([artnet('__proto__'), artnet('constructor')])
    await flush()
    const health = h.manager.health()
    expect(Object.hasOwn(health, '__proto__')).toBe(true)
    expect(Object.keys(health).sort()).toEqual(['__proto__', 'constructor'])
    expect(Object.getPrototypeOf(health)).toBe(Object.prototype)
    expect(health['__proto__']).toMatchObject({ ok: true, state: 'ok' })
  })
})
