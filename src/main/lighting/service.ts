// One lighting frame: engine.lightFrame(now) -> identify overrides -> per-output universes ->
// drivers, Bluetooth fixtures and (at 10 Hz) the lighting.frame event. No Electron imports, so it
// runs under unit tests with a fake engine, fake drivers and a fake clock.

import type { FixtureState } from '../../shared/engine'
import type { LightingFrame, PatchProblem, TestOutputResult } from '../../shared/ipc'
import type { Show } from '../../shared/schema'
import type { Logger } from '../context'
import type { OutputManager } from './outputManager'
import { buildPatch, renderUniverses, UNIVERSE_SIZE, type Patch } from './patch'

export const FRAME_EVENT_PERIOD_MS = 100 // lighting.frame at 10 Hz
export const IDENTIFY_MS = 3_000
export const IDENTIFY_FLASH_MS = 250

export interface BleSink {
  /** Called every frame with the mixed states; sends `ble.command` for changed Bluetooth fixtures. */
  update(show: Show, states: ReadonlyMap<string, FixtureState>, force: boolean): void
  connections(): LightingFrame['ble']
}

export interface LightingServiceDeps {
  engine: { lightFrame(nowMs: number): Map<string, FixtureState> }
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
    const states = this.applyIdentify(this.deps.engine.lightFrame(nowMs), nowMs)
    this.output(states, nowMs, false)
  }

  /** Panic: a blackout frame now, not on the next tick. Identify flashes are cancelled. */
  blackout(nowMs: number): void {
    this.outputTests.abort()
    this.outputTests = new AbortController()
    this.identifying.clear()
    const mixed = this.deps.engine.lightFrame(nowMs)
    const dark = new Map<string, FixtureState>()
    for (const [id, s] of mixed) dark.set(id, { ...s, intensity: 0 })
    this.output(dark, nowMs, true)
  }

  /** Flash a fixture at full for IDENTIFY_MS (on top of the mix). Calling again restarts it. */
  identify(fixtureId: string, nowMs: number): boolean {
    if (!this.show?.lighting.fixtures.some((f) => f.id === fixtureId)) return false
    this.identifying.set(fixtureId, nowMs)
    return true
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

  private output(states: Map<string, FixtureState>, nowMs: number, force: boolean): void {
    const show = this.show
    this.universes = renderUniverses(this.patch, states)
    for (const [id, universe] of this.universes) this.deps.manager.send(id, universe, force)
    if (show !== null) {
      try {
        this.deps.ble.update(show, states, force)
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
