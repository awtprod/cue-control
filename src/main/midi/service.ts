// Main side of the MIDI output (DESIGN.md 4.7, 6). No Electron here: index.ts wires it.
//
// The engine's MIDI messages go to the window that hosts Web MIDI (the hidden audio window) in the
// order the engine made them. While that window is not ready (starting, being recreated) they are
// queued, bounded, and sent when it reports. Main keeps what the host last reported (the connected
// output ports) for the control window's indicator and the Inspector's test sends, and can ask the
// host to flush: send everything, turn every note still on off, and answer.

import type { MidiCommand } from '../../shared/engine'
import type { MidiHostCommand, MidiStatus, MidiTestResult } from '../../shared/ipc'
import { describeMidiMessage, midiBytes } from '../../shared/midi'
import type { MidiMessage, Show } from '../../shared/schema'

/** Every output port name the show uses: its default and each MIDI cue's own. */
export function wantedMidiPorts(show: Show): string[] {
  const names = new Set<string>()
  if (show.settings.midiOutputName !== null) names.add(show.settings.midiOutputName)
  for (const scene of show.scenes) for (const cue of scene.cues) if (cue.type === 'midi' && cue.outputName !== null) names.add(cue.outputName)
  return [...names]
}

/** Messages kept while the host window is not ready. Older ones go first when it overflows. */
export const MIDI_QUEUE_LIMIT = 1_024
/** How long `refresh()` waits for the host's answer. */
export const MIDI_REFRESH_TIMEOUT_MS = 3_000

export interface MidiTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface MidiServiceDeps {
  /** Deliver to the host window; false when there is none right now. */
  send(cmd: MidiHostCommand): boolean
  /** The control window's copy of the status changed. */
  publish(status: MidiStatus): void
  /** The show's default output port. */
  defaultPort(): string | null
  timers: MidiTimers
  log: { info(m: string): void; warn(m: string): void }
}

export interface MidiHostState {
  available: boolean
  error: string | null
  outputs: string[]
  refreshId: number | null
}

export class MidiService {
  private status: MidiStatus
  private queue: Array<{ port: string; bytes: number[] }> = []
  private dropped = 0
  private wanted: string[] = []
  /** Something was sent since the host last confirmed a flush. */
  private unflushed = false
  private nextId = 1
  private readonly refreshes = new Map<number, { done: (s: MidiStatus) => void; timer: unknown }>()
  private readonly flushes = new Map<number, { done: (ok: boolean) => void; timer: unknown }>()
  /** No host window in this run at all. */
  private readonly hostless: boolean

  constructor(
    private readonly deps: MidiServiceDeps,
    /** null: a host window is expected. A string: there is none in this run, and this says why. */
    unavailable: string | null = null,
  ) {
    this.hostless = unavailable !== null
    this.status = unavailable === null ? { host: 'starting', error: null, outputs: [] } : { host: 'unavailable', error: unavailable, outputs: [] }
  }

  current(): MidiStatus {
    return { ...this.status, outputs: [...this.status.outputs] }
  }

  /** A message from the engine. */
  engineCommand(cmd: MidiCommand): void {
    this.deliver(cmd.port, cmd.bytes)
  }

  /** The port names the show uses; the host opens them now and again whenever they appear. */
  setWanted(ports: readonly string[]): void {
    const next = [...new Set(ports)].sort()
    if (JSON.stringify(next) === JSON.stringify(this.wanted)) return
    this.wanted = next
    if (this.status.host === 'ready') this.deps.send({ kind: 'want', ports: next })
  }

  /** The host window reported its state (first report after it loaded, a port change, or a refresh). */
  hostState(state: MidiHostState): void {
    const wasReady = this.status.host === 'ready'
    this.status = {
      host: state.available ? 'ready' : 'unavailable',
      error: state.available ? null : (state.error ?? 'MIDI is not available on this computer.'),
      outputs: [...new Set(state.outputs)],
    }
    this.deps.publish(this.current())
    if (state.available && !wasReady) {
      this.deps.send({ kind: 'want', ports: this.wanted })
      this.drainQueue()
    }
    if (state.refreshId !== null) {
      const waiter = this.refreshes.get(state.refreshId)
      if (waiter) {
        this.refreshes.delete(state.refreshId)
        this.deps.timers.clearTimeout(waiter.timer)
        waiter.done(this.current())
      }
    }
  }

  /** The host window went away (reloading, crashed, closed). Messages wait for its replacement. */
  hostGone(): void {
    if (this.hostless) return
    this.status = { host: 'starting', error: null, outputs: [] }
    this.deps.publish(this.current())
    for (const [id, f] of this.flushes) {
      this.deps.timers.clearTimeout(f.timer)
      f.done(false)
      this.flushes.delete(id)
    }
  }

  /** Ask the host to list the system's ports again. Resolves with the new state, or the current one after a timeout. */
  refresh(): Promise<MidiStatus> {
    // A host that reported Web MIDI unavailable is asked again too: it may work now.
    if (this.hostless || this.status.host === 'starting') return Promise.resolve(this.current())
    const refreshId = this.nextId++
    return new Promise((done) => {
      const timer = this.deps.timers.setTimeout(() => {
        this.refreshes.delete(refreshId)
        done(this.current())
      }, MIDI_REFRESH_TIMEOUT_MS)
      this.refreshes.set(refreshId, { done, timer })
      if (!this.deps.send({ kind: 'refresh', refreshId })) {
        this.deps.timers.clearTimeout(timer)
        this.refreshes.delete(refreshId)
        done(this.current())
      }
    })
  }

  /** Inspector "Send" / "Send off": the message now, on the cue's port, without the engine. */
  test(message: MidiMessage, outputName: string | null, off: boolean): MidiTestResult {
    const port = outputName ?? this.deps.defaultPort()
    if (port === null) return { ok: false, error: 'No MIDI output is chosen: pick one in Setup, or for this cue.' }
    const bytes = midiBytes(message, off)
    if (bytes === null) return { ok: false, error: 'Only a note has an off message.' }
    if (this.status.host !== 'ready') return { ok: false, error: this.status.error ?? 'MIDI output is still starting. Try again in a moment.' }
    if (!this.status.outputs.includes(port)) return { ok: false, error: `MIDI output "${port}" is not connected.` }
    this.deliver(port, bytes)
    const what = off ? `${describeMidiMessage(message)} off` : describeMidiMessage(message)
    return { ok: true, port, message: `Sent ${what} to "${port}".` }
  }

  /** True when a flush before quitting could still matter: the host is up and something was sent since the last one. */
  needsFlush(): boolean {
    return this.status.host === 'ready' && (this.unflushed || this.queue.length > 0)
  }

  /**
   * Have the host send everything it was given and (with `allOff`) turn every note still on off.
   * Resolves true once the host confirms, false when it cannot or does not answer in `timeoutMs`.
   */
  flush(allOff: boolean, timeoutMs: number): Promise<boolean> {
    if (this.status.host !== 'ready') return Promise.resolve(false)
    const requestId = this.nextId++
    return new Promise((done) => {
      const timer = this.deps.timers.setTimeout(() => {
        this.flushes.delete(requestId)
        this.deps.log.warn(`the MIDI host did not confirm a flush within ${timeoutMs} ms`)
        done(false)
      }, timeoutMs)
      this.flushes.set(requestId, { done, timer })
      this.unflushed = false
      if (!this.deps.send({ kind: 'flush', requestId, allOff })) {
        this.deps.timers.clearTimeout(timer)
        this.flushes.delete(requestId)
        this.unflushed = true
        done(false)
      }
    })
  }

  /** The host confirmed a flush. */
  ack(requestId: number): void {
    const f = this.flushes.get(requestId)
    if (!f) return
    this.flushes.delete(requestId)
    this.deps.timers.clearTimeout(f.timer)
    f.done(true)
  }

  dispose(): void {
    for (const r of this.refreshes.values()) {
      this.deps.timers.clearTimeout(r.timer)
      r.done(this.current())
    }
    this.refreshes.clear()
    for (const f of this.flushes.values()) {
      this.deps.timers.clearTimeout(f.timer)
      f.done(false)
    }
    this.flushes.clear()
    this.queue = []
  }

  private deliver(port: string, bytes: number[]): void {
    if (this.status.host === 'ready' && this.queue.length === 0 && this.deps.send({ kind: 'send', port, bytes })) {
      this.unflushed = true
      return
    }
    if (this.status.host === 'unavailable') {
      // Nowhere to send it, now or later (Web MIDI refused, or no host window in this run).
      if (this.dropped++ % 100 === 0) this.deps.log.warn(`MIDI message not sent: ${this.status.error ?? 'MIDI is not available'}`)
      return
    }
    this.queue.push({ port, bytes })
    if (this.queue.length > MIDI_QUEUE_LIMIT) {
      this.queue.shift()
      if (this.dropped++ % 100 === 0) this.deps.log.warn('MIDI output is not ready: the oldest queued messages are being dropped')
    }
  }

  private drainQueue(): void {
    while (this.queue.length > 0 && this.status.host === 'ready') {
      const next = this.queue[0] as { port: string; bytes: number[] }
      if (!this.deps.send({ kind: 'send', port: next.port, bytes: next.bytes })) return
      this.queue.shift()
      this.unflushed = true
    }
  }
}
