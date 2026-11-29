// Main side of the Bluetooth bridge: sends the state of each `kind: 'ble'` fixture to the control
// window as `ble.command` when it changes, and keeps the connection state the bridge reports with
// `ble.state`. The bridge rate-limits and coalesces per light; this side only drops repeats.
// It also tells the bridge which Bluetooth fixtures the show has (`ble.fixtures`), so a light of a
// fixture that left the show (removed, or another show was opened) is disconnected over there.

import type { FixtureState } from '../../shared/engine'
import type { BleCommand, BleConnection, BleFixtureRoster, LightingFrame } from '../../shared/ipc'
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
  private readonly lastKey = new Map<string, string>()
  private readonly state = new Map<string, { connection: BleConnection; message: string | null }>()
  /** The roster the control window was last told, null when it has to be sent (again). */
  private lastRoster: string | null = null

  /**
   * `send` and `sendRoster` deliver to the control window and return false when there is none
   * (nothing is remembered then, so it is sent again once there is one).
   */
  constructor(
    private readonly send: (cmd: BleCommand) => boolean,
    private readonly sendRoster: (roster: BleFixtureRoster) => boolean = () => true,
  ) {}

  update(show: Show, states: ReadonlyMap<string, FixtureState>, blackout = false): void {
    const seen = new Set<string>()
    for (const fixture of show.lighting.fixtures) if (fixture.kind === 'ble') seen.add(fixture.id)
    // The roster goes first: the bridge drops the lights of fixtures that left the show before it
    // gets commands for the ones that are in it.
    const roster = JSON.stringify([...seen])
    if (roster !== this.lastRoster && this.sendRoster({ fixtureIds: [...seen] })) this.lastRoster = roster
    for (const fixture of show.lighting.fixtures) {
      if (fixture.kind !== 'ble') continue
      const s = states.get(fixture.id) ?? DARK
      // JSON keeps the saved identity unambiguous whatever characters a name holds.
      const key = `${JSON.stringify([fixture.deviceName, fixture.deviceId, fixture.variant, blackout])}|${bleStateKey(s)}`
      if (this.lastKey.get(fixture.id) === key) continue
      const delivered = this.send({
        fixtureId: fixture.id,
        driver: fixture.driver,
        deviceName: fixture.deviceName,
        deviceId: fixture.deviceId,
        variant: fixture.variant,
        state: { ...s },
        blackout,
      })
      if (delivered) this.lastKey.set(fixture.id, key)
    }
    for (const id of [...this.lastKey.keys()]) if (!seen.has(id)) this.lastKey.delete(id)
    for (const id of [...this.state.keys()]) if (!seen.has(id)) this.state.delete(id)
  }

  /** `ble.state` from the bridge. A light that just connected gets the current state again. */
  report(fixtureId: string, connection: BleConnection, message: string | null): void {
    this.state.set(fixtureId, { connection, message })
    if (connection === 'connected') this.lastKey.delete(fixtureId)
  }

  /** The control window (re)loaded: its bridge knows nothing, so resend everything. */
  resetAll(): void {
    this.lastKey.clear()
    this.state.clear()
    this.lastRoster = null
  }

  /** What the bridge last reported for a fixture, null when it has reported nothing. */
  connection(fixtureId: string): BleConnection | null {
    return this.state.get(fixtureId)?.connection ?? null
  }

  connections(): LightingFrame['ble'] {
    return Object.fromEntries(this.state)
  }
}
