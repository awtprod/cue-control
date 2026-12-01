// Main side of the Bluetooth bridge: sends the state of each `kind: 'ble'` fixture to the control
// window as `ble.command` when it changes, and keeps the connection state the bridge reports with
// `ble.state`. The bridge rate-limits and coalesces per light; this side only drops repeats.

import type { FixtureState } from '../../shared/engine'
import type { BleCommand, BleConnection, LightingFrame } from '../../shared/ipc'
import type { Show } from '../../shared/schema'
import type { BleSink } from './service'

const DARK: FixtureState = Object.freeze({ intensity: 0, r: 1, g: 1, b: 1, cctK: null })

/**
 * Two states with the same key look the same on a Neewer light: brightness has 1 % steps and
 * colour temperature 100 K steps, so finer changes would only be coalesced away by the bridge.
 */
export function bleStateKey(s: FixtureState): string {
  const pct = Math.round(Math.max(0, Math.min(1, s.intensity)) * 200)
  const c = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255)
  const k = s.cctK === null ? 'rgb' : String(Math.round(s.cctK / 50))
  return `${pct}|${k}|${c(s.r)},${c(s.g)},${c(s.b)}`
}

export class BleCommandSender implements BleSink {
  private readonly lastSent = new Map<string, { key: string | null; command: BleCommand }>()
  private readonly state = new Map<string, { connection: BleConnection; message: string | null }>()

  /** `send` delivers to the control window and returns false when there is none (nothing is remembered then). */
  constructor(private readonly send: (cmd: BleCommand) => boolean) {}

  update(show: Show, states: ReadonlyMap<string, FixtureState>, force = false): void {
    const fixtures = show.lighting.fixtures.filter((fixture) => fixture.kind === 'ble')
    const seen = new Set(fixtures.map((fixture) => fixture.id))
    for (const [id, last] of this.lastSent) {
      if (seen.has(id)) continue
      if (this.send({ ...last.command, state: { ...DARK }, retired: true })) this.lastSent.delete(id)
    }
    for (const fixture of fixtures) {
      const s = states.get(fixture.id) ?? DARK
      const key = `${fixture.deviceName ?? ''}|${fixture.variant ?? ''}|${bleStateKey(s)}`
      if (!force && this.lastSent.get(fixture.id)?.key === key) continue
      const command = { fixtureId: fixture.id, driver: fixture.driver, deviceName: fixture.deviceName, variant: fixture.variant, state: { ...s } }
      if (this.send(command)) this.lastSent.set(fixture.id, { key, command })
    }
    for (const id of [...this.state.keys()]) if (!seen.has(id)) this.state.delete(id)
  }

  /** `ble.state` from the bridge. A light that just connected gets the current state again. */
  report(fixtureId: string, connection: BleConnection, message: string | null): void {
    this.state.set(fixtureId, { connection, message })
    const last = this.lastSent.get(fixtureId)
    if (connection === 'connected' && last) last.key = null
  }

  /** The control window (re)loaded: its bridge knows nothing, so resend everything. */
  resetAll(): void {
    this.lastSent.clear()
    this.state.clear()
  }

  connections(): LightingFrame['ble'] {
    return Object.fromEntries(this.state)
  }
}
