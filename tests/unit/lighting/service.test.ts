import { describe, expect, it } from 'vitest'
import { BleCommandSender } from '../../../src/main/lighting/bleCommands'
import type { DmxDriver, DriverFactory } from '../../../src/main/lighting/driver'
import { OutputManager } from '../../../src/main/lighting/outputManager'
import { IDENTIFY_MS, LightingService } from '../../../src/main/lighting/service'
import type { FixtureState } from '../../../src/shared/engine'
import type { BleCommand, LightingFrame } from '../../../src/shared/ipc'
import { artnet, dmx, FakeTimers, flush, showWith, testLogger } from './helpers'

const lit = (intensity: number): FixtureState => ({ intensity, r: 1, g: 0.5, b: 0, cctK: null })

async function setup() {
  const timers = new FakeTimers()
  const sent = new Map<string, Uint8Array[]>()
  let throwFor: string | null = null
  const factory: DriverFactory = (output) => {
    const d: DmxDriver = {
      send: (u) => {
        if (output.id === throwFor) throw new Error('driver exploded')
        sent.set(output.id, [...(sent.get(output.id) ?? []), u])
      },
      close: () => Promise.resolve(),
    }
    return Promise.resolve(d)
  }
  const manager = new OutputManager({ factory, timers, log: testLogger() })
  let states = new Map<string, FixtureState>([
    ['dim', lit(1)],
    ['rgb', lit(0.5)],
    ['key', lit(0.8)],
  ])
  let blackout = false
  // As the engine does: blackout zeroes every intensity in the mix.
  const engine = {
    lightFrame: () => new Map([...states].map(([id, s]): [string, FixtureState] => [id, blackout ? { ...s, intensity: 0 } : s])),
    status: () => ({ blackout }),
  }
  const bleCommands: BleCommand[] = []
  const ble = new BleCommandSender((c) => {
    bleCommands.push(c)
    return true
  })
  const frames: LightingFrame[] = []
  let subscribed = true
  const service = new LightingService({
    engine,
    manager,
    ble,
    log: testLogger(),
    hasSubscribers: () => subscribed,
    publish: (f) => frames.push(f),
  })
  service.setShow(
    showWith({
      outputs: [artnet('a'), artnet('b')],
      fixtures: [
        dmx('dim', 'a', 1, 'dimmer'),
        dmx('rgb', 'a', 2, 'rgb'),
        dmx('broken', 'b', 512, 'rgb'),
        { id: 'key', name: 'key', kind: 'ble', driver: 'neewer', deviceName: 'NW-RGB660', deviceId: null, variant: null },
      ],
    }),
  )
  await flush()
  return {
    timers,
    sent,
    service,
    frames,
    bleCommands,
    setStates: (s: Map<string, FixtureState>) => (states = s),
    setBlackout: (on: boolean) => (blackout = on),
    ble,
    manager,
    setSubscribed: (on: boolean) => (subscribed = on),
    throwFor: (id: string | null) => (throwFor = id),
  }
}

describe('LightingService', () => {
  it('encodes every DMX output each frame and reports patch problems', async () => {
    const h = await setup()
    h.service.frame(0)
    const a = h.sent.get('a')?.[0] as Uint8Array
    expect([...a.subarray(0, 4)]).toEqual([255, 128, 64, 0])
    expect(h.sent.get('b')).toHaveLength(1)
    expect(h.service.patchProblems().map((p) => p.fixtureId)).toEqual(['broken'])
  })

  it('publishes lighting.frame at 10 Hz, only with subscribers, with universes, health, patch and bluetooth', async () => {
    const h = await setup()
    for (let t = 0; t < 1_000; t += 25) h.service.frame(t)
    expect(h.frames.map((f) => f.timeMs)).toEqual([0, 100, 200, 300, 400, 500, 600, 700, 800, 900])
    const f = h.frames[0] as LightingFrame
    expect(f.universes['a']?.[0]).toBe(255)
    expect(f.outputs['a']).toMatchObject({ ok: true, state: 'ok' })
    expect(f.patch).toHaveLength(1)
    expect(f.fixtures['key']?.intensity).toBe(0.8)
    h.setSubscribed(false)
    h.service.frame(1_000)
    expect(h.frames).toHaveLength(10)
  })

  it('panic sends a blackout frame immediately (and to bluetooth) and cancels identify', async () => {
    const h = await setup()
    h.service.frame(0)
    h.setStates(new Map([['dim', lit(1)]]))
    h.service.frame(5)
    h.service.identify('dim', 10)
    h.service.blackout(12)
    const last = h.sent.get('a')?.at(-1) as Uint8Array
    expect([...last.subarray(0, 4)]).toEqual([0, 0, 0, 0])
    expect(h.bleCommands.at(-1)).toMatchObject({ blackout: true, state: { intensity: 0 } })
    expect(h.frames.at(-1)?.timeMs).toBe(12) // pushed to subscribers at once, not at the next 10 Hz slot
    h.setStates(new Map())
    h.service.frame(20)
    expect(h.sent.get('a')?.at(-1)?.[0]).toBe(0) // identify is gone
  })

  it('identify flashes a fixture over the mix for a bounded time', async () => {
    const h = await setup()
    h.setStates(new Map())
    expect(h.service.identify('nope', 0)).toMatchObject({ ok: false })
    expect(h.service.identify('dim', 0)).toMatchObject({ ok: true })
    const seen: number[] = []
    for (let t = 0; t <= IDENTIFY_MS + 100; t += 125) {
      h.service.frame(t)
      seen.push(h.sent.get('a')?.at(-1)?.[0] ?? -1)
    }
    expect(seen.slice(0, 8)).toEqual([255, 255, 0, 0, 255, 255, 0, 0])
    expect(seen.at(-1)).toBe(0)
    expect(new Set(seen.slice(-2))).toEqual(new Set([0]))
  })

  it('a throwing driver does not stop the frame or the other outputs', async () => {
    const h = await setup()
    h.throwFor('a')
    expect(() => h.service.frame(0)).not.toThrow()
    expect(h.sent.get('b')).toHaveLength(1)
    h.service.frame(25)
    expect(h.sent.get('b')).toHaveLength(2)
    expect(h.frames.at(-1)?.outputs['a']).toMatchObject({ ok: false, error: 'driver exploded', state: 'retrying' })
  })

  it('sends bluetooth fixtures only when their state changes', async () => {
    const h = await setup()
    h.service.frame(0)
    h.service.frame(25)
    h.service.frame(50)
    expect(h.bleCommands).toHaveLength(1)
    expect(h.bleCommands[0]).toMatchObject({ fixtureId: 'key', driver: 'neewer', deviceName: 'NW-RGB660', variant: null })
    h.setStates(new Map([['key', lit(0.3)]]))
    h.service.frame(75)
    expect(h.bleCommands).toHaveLength(2)
    expect(h.bleCommands[1]?.state.intensity).toBe(0.3)
  })

  it('a fixture id of "__proto__" survives into lighting.frame', async () => {
    const h = await setup()
    h.setStates(new Map([['__proto__', lit(0.7)]]))
    h.service.frame(0)
    const fixtures = h.frames.at(-1)?.fixtures as Record<string, unknown>
    expect(Object.hasOwn(fixtures, '__proto__')).toBe(true)
    expect(fixtures['__proto__']).toMatchObject({ intensity: 0.7 })
    expect(Object.getPrototypeOf(fixtures)).toBe(Object.prototype)
  })

  describe('blackout holds at the output, whatever Setup asks for (review finding 1)', () => {
    it('Identify before Blackout: the flash stops on the next frame and never comes back', async () => {
      const h = await setup()
      h.service.frame(0)
      expect(h.service.identify('dim', 0)).toMatchObject({ ok: true })
      h.service.frame(25)
      expect(h.sent.get('a')?.at(-1)?.[0]).toBe(255) // flashing at full
      h.setBlackout(true)
      const seen: number[] = []
      for (let t = 50; t <= IDENTIFY_MS + 200; t += 25) {
        h.service.frame(t)
        seen.push(h.sent.get('a')?.at(-1)?.[0] ?? -1)
      }
      expect(new Set(seen)).toEqual(new Set([0]))
      // Blackout off inside the identify window: the cancelled flash does not resume.
      h.setBlackout(false)
      h.setStates(new Map())
      h.service.frame(IDENTIFY_MS - 500)
      expect(h.sent.get('a')?.at(-1)?.[0]).toBe(0)
    })

    it('Identify after Blackout is refused with the reason, and every frame stays dark (DMX and Bluetooth)', async () => {
      const h = await setup()
      h.ble.report('key', 'connected', null)
      h.setBlackout(true)
      h.service.frame(0)
      expect(h.service.identify('dim', 10)).toEqual({ ok: false, error: 'Blackout is on, so nothing is flashed. Switch Blackout off to identify a light.' })
      expect(h.service.identify('key', 10)).toMatchObject({ ok: false })
      for (let t = 25; t <= 1_000; t += 25) h.service.frame(t)
      expect(h.sent.get('a')?.every((u) => u[0] === 0 && u[1] === 0 && u[2] === 0 && u[3] === 0)).toBe(true)
      expect(h.bleCommands.length).toBeGreaterThan(0)
      expect(h.bleCommands.every((c) => c.blackout && c.state.intensity === 0)).toBe(true)
    })

    it('the Bluetooth bridge is told when blackout switches, even if the light was already dark', async () => {
      const h = await setup()
      h.setStates(new Map([['key', lit(0)]]))
      h.service.frame(0)
      expect(h.bleCommands.at(-1)).toMatchObject({ fixtureId: 'key', blackout: false })
      h.setBlackout(true)
      h.service.frame(25)
      expect(h.bleCommands.at(-1)).toMatchObject({ fixtureId: 'key', blackout: true })
      h.setBlackout(false)
      h.service.frame(50)
      expect(h.bleCommands).toHaveLength(3)
      expect(h.bleCommands.at(-1)).toMatchObject({ blackout: false })
    })
  })

  describe('Identify says what it could do (review finding 17)', () => {
    it('a working output: a request, worded as a request', async () => {
      const h = await setup()
      const r = h.service.identify('dim', 0)
      expect(r).toEqual({ ok: true, message: 'Sent to output "a": flash at full for 3 s. Nothing confirms that the light received it.' })
    })

    it('an output that is switched off: refused, and nothing is flashed', async () => {
      const h = await setup()
      h.service.setShow(showWith({ outputs: [{ ...artnet('a'), enabled: false }], fixtures: [dmx('dim', 'a', 1, 'dimmer')] }))
      await flush()
      expect(h.service.identify('dim', 0)).toEqual({ ok: false, error: 'Output "a" is switched off, so nothing is sent. Switch Sending on to identify this light.' })
      // Nothing was registered: switching the output on inside the window does not start a flash.
      h.service.setShow(showWith({ outputs: [artnet('a')], fixtures: [dmx('dim', 'a', 1, 'dimmer')] }))
      await flush()
      h.setStates(new Map())
      h.service.frame(100)
      expect(h.sent.get('a')?.at(-1)?.[0]).toBe(0)
    })

    it('an output that failed, a fixture that is not patched, and one that is not in the show', async () => {
      const h = await setup()
      h.throwFor('a')
      h.service.frame(0) // the driver throws: output a is retrying
      expect(h.service.identify('dim', 10)).toEqual({ ok: false, error: 'Output "a" is not working (driver exploded), so nothing reaches this light.' })
      const overflow = h.service.identify('broken', 10) // address 512 with a 3-channel profile
      expect(overflow.ok).toBe(false)
      expect(overflow).toMatchObject({ error: h.service.patchProblems()[0]?.message })
      expect(h.service.identify('nope', 10)).toEqual({ ok: false, error: 'This fixture is not in the show.' })
    })

    it('a Bluetooth light: only once the bridge reports it connected', async () => {
      const h = await setup()
      expect(h.service.identify('key', 0)).toEqual({ ok: false, error: 'This Bluetooth light is not connected, so it cannot flash.' })
      h.ble.report('key', 'connecting', null)
      expect(h.service.identify('key', 0)).toMatchObject({ ok: false })
      h.ble.report('key', 'connected', null)
      expect(h.service.identify('key', 0)).toEqual({ ok: true, message: 'Asked the Bluetooth light to flash at full for 3 s. Nothing confirms that it did.' })
      h.setStates(new Map())
      h.service.frame(10)
      expect(h.bleCommands.at(-1)?.state.intensity).toBe(1)
    })
  })
})
