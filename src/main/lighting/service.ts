// One lighting frame: engine.lightFrame(now) -> identify overrides -> per-output universes ->
// drivers, Bluetooth fixtures and (at 10 Hz) the lighting.frame event. No Electron imports, so it
// runs under unit tests with a fake engine, fake drivers and a fake clock.
//
// Blackout is the engine's (it zeroes the mix), and it also holds here, after the mix: Identify
// would otherwise put a fixture back at full. While blackout is on no identify flash runs or
// starts, and Bluetooth commands carry the flag so the bridge refuses its own test flash.

import type { FixtureState } from '../../shared/engine'
import type { BleConnection, IdentifyResult, LightingFrame, PatchProblem, TestOutputResult } from '../../shared/ipc'
import type { Show } from '../../shared/schema'
import type { Logger } from '../context'
import type { OutputManager } from './outputManager'
import { buildPatch, renderUniverses, UNIVERSE_SIZE, type Patch } from './patch'

export const FRAME_EVENT_PERIOD_MS = 100 // lighting.frame at 10 Hz
export const IDENTIFY_MS = 3_000
export const IDENTIFY_FLASH_MS = 250

export interface BleSink {
  /** Called every frame with the mixed states; sends `ble.command` for changed Bluetooth fixtures. */
  update(show: Show, states: ReadonlyMap<string, FixtureState>, blackout: boolean): void
  connections(): LightingFrame['ble']
  /** What the bridge last reported for a fixture, null when it has reported nothing. */
  connection(fixtureId: string): BleConnection | null
}

export interface LightingServiceDeps {
  engine: { lightFrame(nowMs: number): Map<string, FixtureState>; status(): { blackout: boolean } }
  manager: OutputManager
  ble: BleSink
  log: Logger
  /** Whether anyone wants lighting.frame; publish is only called when true. */
  hasSubscribers(): boolean
  publish(frame: LightingFrame): void
}

const FULL: FixtureState = Object.freeze({ intensity: 1, r: 1, g: 1, b: 1, cctK: null })

export class LightingService {
  private outputTests = new AbortController()
  private show: Show | null = null
  private patch: Patch = { fixtures: [], outputIds: [], problems: [] }
  private problemsKey = '[]'
  private universes = new Map<string, Uint8Array>()
  private lastPublish = Number.NEGATIVE_INFINITY
  /** fixtureId -> identify start time. */
  private readonly identifying = new Map<string, number>()

  constructor(private readonly deps: LightingServiceDeps) {}

  setShow(show: Show): void {
    this.show = show
    this.patch = buildPatch(show)
    const key = JSON.stringify(this.patch.problems)
    if (key !== this.problemsKey) {
      this.problemsKey = key
      for (const p of this.patch.problems) this.deps.log.warn(`fixture ${p.fixtureId}: ${p.message}`)
    }
    const fixtureIds = new Set(show.lighting.fixtures.map((f) => f.id))
    for (const id of this.identifying.keys()) if (!fixtureIds.has(id)) this.identifying.delete(id)
    this.deps.manager.reconcile(show.lighting.outputs)
  }

  patchProblems(): PatchProblem[] {
    return this.patch.problems
  }

  /** One loop iteration. */
  frame(nowMs: number): void {
    const mixed = this.deps.engine.lightFrame(nowMs)
    const blackout = this.deps.engine.status().blackout
    // Blackout wins over Identify: a flash in progress is cancelled, as Panic does.
    if (blackout) this.identifying.clear()
    this.output(this.applyIdentify(mixed, nowMs), nowMs, false, blackout)
  }

  /** Panic: a blackout frame now, not on the next tick. Identify flashes are cancelled. */
  blackout(nowMs: number): void {
    this.outputTests.abort()
    this.outputTests = new AbortController()
    this.identifying.clear()
    const mixed = this.deps.engine.lightFrame(nowMs)
    const dark = new Map<string, FixtureState>()
    for (const [id, s] of mixed) dark.set(id, { ...s, intensity: 0 })
    // Force the bridge to cancel local test flashes even when the last cue was already dark.
    this.output(dark, nowMs, true, true)
  }

  /**
   * Flash a fixture at full for IDENTIFY_MS (on top of the mix). Calling again restarts it.
   * Refused, with the reason, when something known here would keep the light from showing it.
   */
  identify(fixtureId: string, nowMs: number): IdentifyResult {
    const fixture = this.show?.lighting.fixtures.find((f) => f.id === fixtureId)
    if (fixture === undefined) return { ok: false, error: 'This fixture is not in the show.' }
    if (this.deps.engine.status().blackout) return { ok: false, error: 'Blackout is on, so nothing is flashed. Switch Blackout off to identify a light.' }
    const seconds = IDENTIFY_MS / 1000
    if (fixture.kind === 'ble') {
      if (this.deps.ble.connection(fixtureId) !== 'connected') return { ok: false, error: 'This Bluetooth light is not connected, so it cannot flash.' }
      this.identifying.set(fixtureId, nowMs)
      return { ok: true, message: `Asked the Bluetooth light to flash at full for ${seconds} s. Nothing confirms that it did.` }
    }
    if (!this.patch.fixtures.some((p) => p.fixtureId === fixtureId)) {
      const why = this.patch.problems.find((p) => p.fixtureId === fixtureId && p.kind !== 'overlap')
      return { ok: false, error: why?.message ?? 'This fixture is not patched, so it is not output.' }
    }
    const output = this.show?.lighting.outputs.find((o) => o.id === fixture.outputId)
    const name = output?.name.trim() || fixture.outputId
    const health = this.deps.manager.health()[fixture.outputId]
    switch (health?.state) {
      case 'ok':
        break
      case 'off':
        return { ok: false, error: `Output "${name}" is switched off, so nothing is sent. Switch Sending on to identify this light.` }
      case 'opening':
        return { ok: false, error: `Output "${name}" is still starting. Try again in a moment.` }
      case 'failing':
      case 'retrying':
        return { ok: false, error: `Output "${name}" is not working${health.error ? ` (${health.error})` : ''}, so nothing reaches this light.` }
      case undefined:
        return { ok: false, error: `Output "${name}" is not running.` }
    }
    this.identifying.set(fixtureId, nowMs)
    return { ok: true, message: `Sent to output "${name}": flash at full for ${seconds} s. Nothing confirms that the light received it.` }
  }

  async testOutput(outputId: string): Promise<TestOutputResult> {
    return this.deps.manager.test(outputId, this.universes.get(outputId) ?? new Uint8Array(UNIVERSE_SIZE), this.outputTests.signal)
  }

  private applyIdentify(states: Map<string, FixtureState>, nowMs: number): Map<string, FixtureState> {
    for (const [id, start] of this.identifying) {
      const t = nowMs - start
      if (t >= IDENTIFY_MS || t < 0) {
        this.identifying.delete(id)
        continue
      }
      const on = Math.floor(t / IDENTIFY_FLASH_MS) % 2 === 0
      states.set(id, on ? FULL : { ...(states.get(id) ?? FULL), intensity: 0 })
    }
    return states
  }

  private output(states: Map<string, FixtureState>, nowMs: number, force: boolean, blackout: boolean): void {
    const show = this.show
    this.universes = renderUniverses(this.patch, states)
    for (const [id, universe] of this.universes) this.deps.manager.send(id, universe, force)
    if (show !== null) {
      try {
        this.deps.ble.update(show, states, blackout)
      } catch (err) {
        this.deps.log.error('bluetooth update failed', err)
      }
    }
    if ((force || nowMs - this.lastPublish >= FRAME_EVENT_PERIOD_MS) && this.deps.hasSubscribers()) {
      this.lastPublish = nowMs
      // Object.fromEntries defines own properties: a fixture id such as "__proto__" stays an ordinary key.
      const fixtures: LightingFrame['fixtures'] = Object.fromEntries(states)
      this.deps.publish({
        timeMs: nowMs,
        fixtures,
        universes: Object.fromEntries(this.universes),
        outputs: this.deps.manager.health(),
        patch: this.patch.problems,
        ble: this.deps.ble.connections(),
      })
    }
  }
}
