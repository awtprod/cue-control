import type { Logger } from '../../../src/main/context'
import type { Timers } from '../../../src/main/lighting/outputManager'
import { createShow } from '../../../src/shared/defaults'
import type { DmxOutput, Fixture, FixtureProfile, Show } from '../../../src/shared/schema'

export interface LogLine {
  level: 'info' | 'warn' | 'error'
  message: string
}

export function testLogger(lines: LogLine[] = []): Logger & { lines: LogLine[] } {
  const make = (scope: string): Logger => ({
    info: (m) => lines.push({ level: 'info', message: `${scope}${m}` }),
    warn: (m) => lines.push({ level: 'warn', message: `${scope}${m}` }),
    error: (m) => lines.push({ level: 'error', message: `${scope}${m}` }),
    child: (s) => make(`${scope}${s}: `),
  })
  return Object.assign(make(''), { lines })
}

/** Manual clock and timers. advance() runs due timers in time order and lets promises settle between them. */
export class FakeTimers implements Timers {
  private t = 0
  private seq = 0
  private timers = new Map<number, { at: number; fn: () => void; seq: number }>()

  now(): number {
    return this.t
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn, seq: id })
    return id
  }
  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle)
  }
  get pending(): number {
    return this.timers.size
  }
  /** Due time of the earliest timer, or null. */
  nextAt(): number | null {
    let best: number | null = null
    for (const t of this.timers.values()) if (best === null || t.at < best) best = t.at
    return best
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    await flush()
    for (;;) {
      let due: [number, { at: number; fn: () => void; seq: number }] | null = null
      for (const entry of this.timers) {
        if (entry[1].at > end) continue
        if (due === null || entry[1].at < due[1].at || (entry[1].at === due[1].at && entry[1].seq < due[1].seq)) due = entry
      }
      if (due === null) break
      this.timers.delete(due[0])
      this.t = Math.max(this.t, due[1].at)
      due[1].fn()
      await flush()
    }
    this.t = end
    await flush()
  }
}

export async function flush(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

export function showWith(lighting: { outputs?: DmxOutput[]; fixtures?: Fixture[]; customProfiles?: FixtureProfile[] }): Show {
  const show = createShow('Lighting test')
  return {
    ...show,
    lighting: { outputs: lighting.outputs ?? [], fixtures: lighting.fixtures ?? [], customProfiles: lighting.customProfiles ?? [] },
  }
}

export function artnet(id: string, host = '127.0.0.1', universe = 0, interfaceAddress: string | null = null): DmxOutput {
  return { id, name: id, kind: 'artnet', enabled: true, host, universe, interfaceAddress }
}

export function dmx(id: string, outputId: string, address: number, profileId: string): Fixture {
  return { id, name: id, kind: 'dmx', outputId, address, profileId }
}

export function bytes(hex: string): number[] {
  return hex
    .trim()
    .split(/\s+/)
    .map((h) => parseInt(h, 16))
}
