// Fakes shared by the media unit tests: a manual clock and recording player windows.

import type { RendererMediaCommand, MediaProbeRequest } from '../../../src/shared/ipc'
import type { Logger } from '../../../src/main/context'
import type { Placement } from '../../../src/main/media/placement'
import type { Clock, PlayerWindow, PlayerWindowEvents, WindowSpec } from '../../../src/main/media/router'

export class FakeClock implements Clock {
  t = 0
  private seq = 0
  private timers = new Map<number, { at: number; fn: () => void }>()
  now = () => this.t
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn })
    return id
  }
  clearTimeout = (h: unknown): void => {
    this.timers.delete(h as number)
  }
  /** Advance time, running due timers in time order (including ones they schedule). */
  advance(ms: number): void {
    const end = this.t + ms
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined
      for (const e of this.timers) if (e[1].at <= end && (next === undefined || e[1].at < next[1].at || (e[1].at === next[1].at && e[0] < next[0]))) next = e
      if (!next) break
      this.timers.delete(next[0])
      this.t = Math.max(this.t, next[1].at)
      next[1].fn()
    }
    this.t = end
  }
  pending(): number {
    return this.timers.size
  }
}

export class FakeWindow implements PlayerWindow {
  sent: RendererMediaCommand[] = []
  probes: MediaProbeRequest[] = []
  placements: Placement[] = []
  titles: string[] = []
  closed = false
  constructor(
    readonly spec: WindowSpec,
    readonly events: PlayerWindowEvents,
  ) {}
  send(cmd: RendererMediaCommand) {
    if (this.closed) throw new Error('send to a closed window')
    this.sent.push(cmd)
  }
  probe(req: MediaProbeRequest) {
    this.probes.push(req)
  }
  place(p: Placement) {
    this.placements.push(p)
  }
  setTitle(t: string) {
    this.titles.push(t)
  }
  close() {
    this.closed = true
  }
  kinds(): string[] {
    return this.sent.map((c) => ('instanceId' in c ? `${c.kind}:${c.instanceId}` : c.kind))
  }
}

export function silentLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const log: Logger & { lines: string[] } = {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
    child: () => log,
  }
  return log
}
