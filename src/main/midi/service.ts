// Main side of the MIDI output (DESIGN.md 4.7, 6). No Electron here: index.ts wires it.
//
// The engine's MIDI messages go to the window that hosts Web MIDI (the hidden audio window) in the
// order the engine made them. While that window is not ready (starting, being recreated) they are
// queued, bounded, and sent when it reports. Main keeps what the host last reported (the connected
// output ports) for the control window's indicator and the Inspector's test sends, and can ask the
// host to flush: send everything, turn every note still on off, and answer.
//
// Main sees every byte, so it keeps a ledger of the notes it has turned on and off on each port.
// A host can lose messages without main knowing (a hung window still "accepts" them until it has
// been unresponsive for UNRESPONSIVE_LIMIT_MS and is recreated; a crashed one loses what was in
// flight; a recreated one starts with nothing). So when a new host comes up after an old one went
// away, main first sends again the note-offs the lost host was handed in the window it could have
// swallowed them (LOST_HOST_WINDOW_MS before it went away; a flush the host confirmed proves
// everything before it went out), then the queue. The new host keeps such a replayed off for its
// port if the port is missing, even though it never turned that note on itself. Notes that are
// still meant to be on are NOT sent again: some lighting software toggles a button on every
// note-on, and a doubled note-on would turn such a look off. Only the cues whose note-on the lost
// host was handed in that same window get a warning ("fire it again if the look is not on");
// a note-on still queued goes to the new host and needs none.
//
// A message that cannot go anywhere (Web MIDI unavailable, refused bytes, the queue overflowing)
// is reported for its cue instance through `failed`, which index.ts hands to the engine's error
// reporting, like a media file that cannot be played.

import type { MidiCommand } from '../../shared/engine'
import type { MidiHostCommand, MidiStatus, MidiTestResult } from '../../shared/ipc'
import { describeMidiMessage, isChannelMessage, midiBytes, noteEvent } from '../../shared/midi'
import type { MidiMessage, Show } from '../../shared/schema'
import { UNRESPONSIVE_LIMIT_MS } from '../media/router'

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
/**
 * What a host that went away could have swallowed: everything it was handed while it hung before
 * the media slice gave up on it (UNRESPONSIVE_LIMIT_MS), plus a margin for the recreate itself.
 * Anything handed earlier had been processed (a window that answers handles IPC in order).
 */
export const LOST_HOST_WINDOW_MS = UNRESPONSIVE_LIMIT_MS + 2_000

export interface MidiTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** Monotonic ms, for the lost-host window. */
  now(): number
}

export interface MidiServiceDeps {
  /** Deliver to the host window; false when there is none right now. */
  send(cmd: MidiHostCommand): boolean
  /** The control window's copy of the status changed. */
  publish(status: MidiStatus): void
  /** The show's default output port. */
  defaultPort(): string | null
  /**
   * A cue instance's MIDI did not (or may not) reach its port. 'error': it was not sent. 'warning':
   * it may have been lost (the host restarted while its note was on).
   */
  failed(instanceId: string, message: string, severity: 'error' | 'warning'): void
  timers: MidiTimers
  log: { info(m: string): void; warn(m: string): void }
}

export interface MidiHostState {
  available: boolean
  error: string | null
  outputs: string[]
  refreshId: number | null
  waitingOffs?: Array<{ port: string; count: number }>
}

interface Outgoing {
  instanceId: string | null
  port: string
  bytes: number[]
}

interface PendingFlush {
  allOff: boolean
  done: (ok: boolean) => void
  timer: unknown
  /** `handSeq` when this flush was sent: everything handed up to it is confirmed by its ack. */
  upTo?: number
}

/** A message handed to the current host, kept while that host could still lose it. */
interface Handed extends Outgoing {
  seq: number
  at: number
}

/** A note main has turned on: who holds it, and when (if at all) the current host was handed the on. */
interface NoteOn {
  instanceId: string | null
  /** null while the note-on is still queued (not handed to any host yet). */
  handedAt: number | null
}

export class MidiService {
  private status: MidiStatus
  private queue: Outgoing[] = []
  private dropped = 0
  private wanted: string[] = []
  /** Something was sent since the host last confirmed a flush. */
  private unflushed = false
  private nextId = 1
  private readonly refreshes = new Map<number, { done: (s: MidiStatus) => void; timer: unknown }>()
  private readonly flushes = new Map<number, PendingFlush>()
  /** Flushes asked for while the host was starting: sent once it is ready (within their own time limit). */
  private waitingFlushes: PendingFlush[] = []
  /** No host window in this run at all. */
  private readonly hostless: boolean
  /** The ledger: per port, per note key, the note held on (absent = off). */
  private readonly notesOn = new Map<string, Map<string, NoteOn>>()
  /** Note-offs handed to the current host that it could still lose (pruned by time and by flush acks). */
  private offsHanded: Handed[] = []
  private handSeq = 0
  /** When the host went away (the lost-host window ends there). */
  private lostAt = 0
  /** A host has been ready before (a later ready is a replacement and needs the resync). */
  private everReady = false
  /** The host went away since it was last ready. */
  private lostHost = false

  constructor(
    private readonly deps: MidiServiceDeps,
    /** null: a host window is expected. A string: there is none in this run, and this says why. */
    unavailable: string | null = null,
  ) {
    this.hostless = unavailable !== null
    this.status = unavailable === null ? { host: 'starting', error: null, outputs: [], waitingOffs: [] } : { host: 'unavailable', error: unavailable, outputs: [], waitingOffs: [] }
  }

  current(): MidiStatus {
    return { ...this.status, outputs: [...this.status.outputs], waitingOffs: this.status.waitingOffs.map((w) => ({ ...w })) }
  }

  /** A message from the engine. */
  engineCommand(cmd: MidiCommand): void {
    this.deliver({ instanceId: cmd.instanceId, port: cmd.port, bytes: cmd.bytes })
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
      waitingOffs: (state.waitingOffs ?? []).filter((w) => w.count > 0).map((w) => ({ ...w })),
    }
    this.deps.publish(this.current())
    if (state.available && !wasReady) {
      this.deps.send({ kind: 'want', ports: this.wanted })
      const handedToLostHost = this.offsHanded
      this.offsHanded = []
      if (this.everReady && this.lostHost) this.resync(handedToLostHost)
      this.everReady = true
      this.lostHost = false
      this.drainQueue()
      const flushes = this.waitingFlushes
      this.waitingFlushes = []
      for (const f of flushes) this.sendFlush(f)
    } else if (!state.available) {
      // Nowhere to send what is queued, now or later.
      for (const m of this.queue.splice(0)) this.reportDropped(m, this.status.error ?? 'MIDI is not available')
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
    if (!this.lostHost) this.lostAt = this.deps.timers.now()
    this.lostHost = true
    this.status = { host: 'starting', error: null, outputs: [], waitingOffs: [] }
    this.deps.publish(this.current())
    // Flushes the old host never answered wait for the new one, within their own time limits.
    for (const [id, f] of this.flushes) {
      this.flushes.delete(id)
      this.waitingFlushes.push(f)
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
    this.deliver({ instanceId: null, port, bytes })
    const what = off ? `${describeMidiMessage(message)} off` : describeMidiMessage(message)
    return { ok: true, port, message: `Sent ${what} to "${port}".` }
  }

  /**
   * True when a flush before quitting could still matter: something was sent since the last one,
   * or messages are queued for a host that is still starting (being recreated).
   */
  needsFlush(): boolean {
    if (this.status.host === 'ready') return this.unflushed || this.queue.length > 0
    return this.status.host === 'starting' && !this.hostless && (this.queue.length > 0 || this.unflushed)
  }

  /**
   * Have the host send everything it was given and (with `allOff`) turn every note still on off.
   * A host that is starting is waited for. Resolves true once the host confirms, false when there
   * is none or it does not answer within `timeoutMs` (counted from now).
   */
  flush(allOff: boolean, timeoutMs: number): Promise<boolean> {
    if (this.hostless || this.status.host === 'unavailable') return Promise.resolve(false)
    return new Promise((done) => {
      const f: PendingFlush = { allOff, done, timer: null }
      f.timer = this.deps.timers.setTimeout(() => {
        for (const [id, x] of this.flushes) if (x === f) this.flushes.delete(id)
        this.waitingFlushes = this.waitingFlushes.filter((x) => x !== f)
        this.deps.log.warn(`the MIDI host did not confirm a flush within ${timeoutMs} ms`)
        done(false)
      }, timeoutMs)
      if (this.status.host === 'ready') this.sendFlush(f)
      else this.waitingFlushes.push(f)
    })
  }

  /** The host confirmed a flush. */
  ack(requestId: number): void {
    const f = this.flushes.get(requestId)
    if (!f) return
    this.flushes.delete(requestId)
    // Everything handed before this flush went out: nothing of it needs replaying.
    const upTo = f.upTo ?? 0
    this.offsHanded = this.offsHanded.filter((m) => m.seq > upTo)
    this.deps.timers.clearTimeout(f.timer)
    f.done(true)
  }

  dispose(): void {
    for (const r of this.refreshes.values()) {
      this.deps.timers.clearTimeout(r.timer)
      r.done(this.current())
    }
    this.refreshes.clear()
    for (const f of [...this.flushes.values(), ...this.waitingFlushes]) {
      this.deps.timers.clearTimeout(f.timer)
      f.done(false)
    }
    this.flushes.clear()
    this.waitingFlushes = []
    this.queue = []
  }

  private sendFlush(f: PendingFlush): void {
    if (f.allOff) {
      // From main's own ledger, so this also covers notes an earlier host turned on before it was
      // replaced (the current host only knows what it sent itself).
      for (const [port, notes] of [...this.notesOn]) {
        for (const key of [...notes.keys()]) {
          const [ch, note] = key.split(',').map(Number)
          this.deliver({ instanceId: null, port, bytes: [0x90 | (ch ?? 0), note ?? 0, 0] })
        }
      }
    }
    const requestId = this.nextId++
    f.upTo = this.handSeq
    this.flushes.set(requestId, f)
    const wasUnflushed = this.unflushed
    this.unflushed = false
    if (!this.deps.send({ kind: 'flush', requestId, allOff: f.allOff })) {
      this.flushes.delete(requestId)
      this.unflushed = wasUnflushed
      this.waitingFlushes.push(f) // no host right now: wait for the next one
    }
  }

  private deliver(m: Outgoing): void {
    if (!isChannelMessage(m.bytes)) {
      // Never reaches the host: only complete channel voice messages (no SysEx, no system messages).
      this.deps.log.warn(`refused a MIDI message that is not a single channel message (status ${m.bytes[0] ?? 'none'})`)
      if (m.instanceId !== null) this.deps.failed(m.instanceId, 'MIDI message refused: only notes, control and program changes are sent.', 'error')
      return
    }
    if (this.status.host === 'unavailable') {
      this.reportDropped(m, this.status.error ?? 'MIDI is not available')
      return
    }
    this.record(m)
    if (this.status.host === 'ready' && this.queue.length === 0 && this.hand(m)) return
    this.queue.push(m)
    if (this.queue.length > MIDI_QUEUE_LIMIT) {
      const lost = this.queue.shift() as Outgoing
      this.reportDropped(lost, 'too many MIDI messages waited for the MIDI output to start')
    }
  }

  /** Give one message to the host. `replay`: a note-off main sends again after a host was lost. */
  private hand(m: Outgoing, replay = false): boolean {
    if (!this.deps.send({ kind: 'send', instanceId: m.instanceId, port: m.port, bytes: m.bytes, ...(replay ? { replay: true } : {}) })) return false
    this.unflushed = true
    const at = this.deps.timers.now()
    const seq = ++this.handSeq
    const ev = noteEvent(m.bytes)
    if (ev?.on === false) {
      // Only what this host could still lose: older offs were handled long ago.
      const keepFrom = at - LOST_HOST_WINDOW_MS
      if (this.offsHanded.length > 0 && (this.offsHanded[0] as Handed).at < keepFrom) this.offsHanded = this.offsHanded.filter((x) => x.at >= keepFrom)
      this.offsHanded.push({ ...m, seq, at })
    } else if (ev?.on === true) {
      const held = this.notesOn.get(m.port)?.get(ev.key)
      if (held !== undefined) held.handedAt = at
    }
    return true
  }

  /** Keep the ledger of notes on, per port, from every message main hands on. */
  private record(m: Outgoing): void {
    const ev = noteEvent(m.bytes)
    if (ev === null) return
    let notes = this.notesOn.get(m.port)
    if (ev.on) {
      if (!notes) this.notesOn.set(m.port, (notes = new Map<string, NoteOn>()))
      notes.set(ev.key, { instanceId: m.instanceId, handedAt: null })
    } else if (notes) {
      notes.delete(ev.key)
      if (notes.size === 0) this.notesOn.delete(m.port)
    }
  }

  /**
   * A new host replaced one that went away: what the old one was handed in the window it could
   * have swallowed it may never have gone out. Those note-offs are sent again, marked as replays
   * (before the queue, so a later note-on still wins); notes still meant to be on are not re-sent
   * (see the header), and only the cues whose note-on the lost host was handed in that window are
   * warned.
   */
  private resync(offs: readonly Handed[]): void {
    const from = this.lostAt - LOST_HOST_WINDOW_MS
    let replayed = 0
    for (const m of offs) {
      if (m.at < from) continue
      const ev = noteEvent(m.bytes)
      if (ev !== null && this.notesOn.get(m.port)?.has(ev.key) === true) continue // turned on again since
      this.hand(m, true) // tracked again: if this host goes too, its successor repeats them
      replayed++
    }
    if (replayed > 0) this.deps.log.info(`the MIDI host was replaced: sent ${replayed} note-off(s) again`)
    const warned = new Set<string>()
    for (const notes of this.notesOn.values()) {
      for (const n of notes.values()) {
        if (n.instanceId === null || n.handedAt === null || n.handedAt < from || warned.has(n.instanceId)) continue
        warned.add(n.instanceId)
        this.deps.failed(n.instanceId, 'The MIDI output restarted while this note was on; if its look is not on, fire the cue again.', 'warning')
      }
    }
  }

  private reportDropped(m: Outgoing, why: string): void {
    if (this.dropped++ % 100 === 0) this.deps.log.warn(`MIDI message not sent: ${why}`)
    if (m.instanceId !== null) this.deps.failed(m.instanceId, `MIDI message not sent: ${why}.`, 'error')
  }

  private drainQueue(): void {
    while (this.queue.length > 0 && this.status.host === 'ready') {
      const next = this.queue[0] as Outgoing
      if (!this.hand(next)) return
      this.queue.shift()
    }
  }
}
