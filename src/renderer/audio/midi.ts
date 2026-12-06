// MIDI output host (DESIGN.md 4.7, 6), in the hidden audio window.
//
// Why here and not beside the Bluetooth bridge in the control window: Web MIDI needs no user
// gesture, so nothing ties it to the visible window; the audio window is our own hidden renderer
// that does nothing but output, so a busy operator UI (a large script being drawn) does not delay a
// cue's message; and at quit it is still open after the control window has closed, so main can
// have it turn every note off before the app exits.
//
// Ports are matched by name. The host reports the connected output ports on start, whenever one
// comes or goes (MIDIAccess `statechange`), and on request; it opens the ports the show wants as
// soon as they appear. It remembers the notes it turned on, so a flush (quitting) or the page
// going away turns them off again.
//
// Never SysEx: the permission Electron needs for Web MIDI also allows SysEx (DESIGN.md 6), so the
// host itself asks with `sysex: false`, refuses a MIDIAccess that has SysEx enabled anyway, and
// sends nothing but complete channel voice messages (status 0x80..0xEF).
//
// A message it cannot deliver is reported back (`midi.failed`, with the cue instance), so the cue
// shows the failure. A note-off for a note it had turned on, whose port has gone, is kept and sent
// as soon as that port is back: a look turned off while its interface was unplugged goes off then.

import type { MidiHostCommand, SendPayload } from '../../shared/ipc'
import { isChannelMessage, noteEvent } from '../../shared/midi'

export interface MidiHostDeps {
  /** `navigator.requestMIDIAccess`, never with SysEx. */
  requestAccess: () => Promise<MIDIAccess>
  report(state: SendPayload<'midi.state'>): void
  ack(requestId: number): void
  /** A message that could not be delivered (instanceId null for a test send). */
  failed(report: SendPayload<'midi.failed'>): void
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
}

const NOTE_ON = 0x90

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  return String(err)
}

export class MidiHost {
  private access: MIDIAccess | null = null
  /** Bumped by every (re)request, so an older request that settles late changes nothing. */
  private generation = 0
  private wanted = new Set<string>()
  /** Notes turned on and not yet off: port name -> "status,note" -> the on bytes. */
  private readonly held = new Map<string, Map<string, number[]>>()
  /** Note-offs whose port was gone, kept until it is back: port name -> note key -> bytes. */
  private readonly waiting = new Map<string, Map<string, { bytes: number[]; instanceId: string | null }>>()
  private disposed = false
  private readonly onStateChange = () => this.report(null)

  constructor(private readonly deps: MidiHostDeps) {}

  start(): Promise<void> {
    return this.open(null)
  }

  handle(cmd: MidiHostCommand): void {
    switch (cmd.kind) {
      case 'send':
        this.send(cmd.instanceId, cmd.port, cmd.bytes, cmd.replay === true)
        return
      case 'want':
        this.wanted = new Set(cmd.ports)
        this.openWanted()
        return
      case 'refresh':
        void this.open(cmd.refreshId)
        return
      case 'flush':
        if (cmd.allOff) this.allOff()
        this.deps.ack(cmd.requestId)
        return
    }
  }

  /** Turn off every note this page turned on (quitting, or the page going away). */
  allOff(): void {
    for (const [port, notes] of this.held) {
      const out = this.output(port)
      for (const on of notes.values()) {
        try {
          out?.send([on[0] as number, on[1] as number, 0])
        } catch (err) {
          this.deps.log('warn', `could not turn a note off on "${port}"`, err)
        }
      }
    }
    this.held.clear()
  }

  dispose(): void {
    if (this.disposed) return
    this.allOff()
    this.disposed = true
    this.access?.removeEventListener('statechange', this.onStateChange)
    this.access = null
  }

  /** Names of the connected output ports. */
  outputs(): string[] {
    const names: string[] = []
    this.access?.outputs.forEach((o) => {
      if (o.state === 'connected' && o.name !== null && o.name !== '') names.push(o.name)
    })
    return names
  }

  private async open(refreshId: number | null): Promise<void> {
    const generation = ++this.generation
    let access: MIDIAccess
    try {
      access = await this.deps.requestAccess()
    } catch (err) {
      if (generation !== this.generation || this.disposed) return
      this.access?.removeEventListener('statechange', this.onStateChange)
      this.access = null
      const why = errorText(err)
      this.deps.log('warn', `Web MIDI is not available: ${why}`)
      this.deps.report({ available: false, error: `MIDI is not available on this computer (${why}).`, outputs: [], refreshId, waitingOffs: this.waitingCounts() })
      return
    }
    if (generation !== this.generation || this.disposed) return
    if (access.sysexEnabled) {
      // Asked without SysEx and given it anyway: refuse to use it at all.
      this.access?.removeEventListener('statechange', this.onStateChange)
      this.access = null
      this.deps.log('error', 'Web MIDI came up with SysEx enabled; not using it')
      this.deps.report({ available: false, error: 'MIDI is not available: the system gave access with SysEx enabled, which Cue Control does not use.', outputs: [], refreshId, waitingOffs: this.waitingCounts() })
      return
    }
    if (access !== this.access) {
      this.access?.removeEventListener('statechange', this.onStateChange)
      this.access = access
      access.addEventListener('statechange', this.onStateChange)
    }
    this.report(refreshId)
  }

  private report(refreshId: number | null): void {
    if (this.disposed) return
    this.openWanted()
    this.sendWaiting()
    this.deps.report({ available: this.access !== null, error: null, outputs: this.outputs(), refreshId, waitingOffs: this.waitingCounts() })
  }

  private waitingCounts(): Array<{ port: string; count: number }> {
    return [...this.waiting].map(([port, offs]) => ({ port, count: offs.size }))
  }

  /** Ports that are back get the note-offs kept for them. */
  private sendWaiting(): void {
    for (const [port, offs] of [...this.waiting]) {
      const out = this.output(port)
      if (out === null) continue
      for (const [key, off] of [...offs]) {
        try {
          out.send(off.bytes)
        } catch (err) {
          this.deps.log('warn', `could not send a kept note-off to "${port}"`, err)
          continue
        }
        offs.delete(key)
        this.track(port, off.bytes)
        this.deps.log('info', `MIDI output "${port}" is back: sent a note-off kept for it`)
      }
      if (offs.size === 0) this.waiting.delete(port)
    }
  }

  /** The first connected output with this name. */
  private output(name: string): MIDIOutput | null {
    let found: MIDIOutput | null = null
    this.access?.outputs.forEach((o) => {
      if (found === null && o.state === 'connected' && o.name === name) found = o
    })
    return found
  }

  /** Open the ports the show uses as soon as they are there, so the first cue is not the one that opens them. */
  private openWanted(): void {
    for (const name of this.wanted) {
      const out = this.output(name)
      if (out === null || out.connection === 'open' || out.connection === 'pending') continue
      out.open().catch((err: unknown) => this.deps.log('warn', `could not open MIDI output "${name}"`, err))
    }
  }

  /** `replay`: a note-off main sends again after the host it first went to was lost (see service.ts). */
  private send(instanceId: string | null, port: string, bytes: number[], replay = false): void {
    if (!isChannelMessage(bytes)) {
      // Main never sends these; refuse anyway (status >= 0xF0 would be SysEx or a system message).
      this.deps.log('error', `refused a message that is not a single channel message (status ${bytes[0] ?? 'none'})`)
      this.deps.failed({ instanceId, port, message: 'MIDI message refused: only notes, control and program changes are sent.' })
      return
    }
    const note = noteEvent(bytes)
    const out = this.output(port)
    let error: string | null = null
    if (out === null) error = `MIDI output "${port}" is not connected`
    else {
      try {
        out.send(bytes)
      } catch (err) {
        error = `MIDI output "${port}" refused the message (${errorText(err)})`
      }
    }
    if (error === null) {
      this.track(port, bytes)
      if (note?.on === true) this.dropWaiting(port, note.key) // a newer note-on: the kept off is stale
      return
    }
    this.deps.log('warn', `${error}: message not sent`)
    if (note !== null && !note.on) {
      // An off for a note that never went on here has nothing to undo, unless main replays it: then
      // an earlier host turned the note on (or may have), and only this off can turn it off.
      if (!replay && this.held.get(port)?.has(note.key) !== true) return
      let offs = this.waiting.get(port)
      if (!offs) {
        offs = new Map()
        this.waiting.set(port, offs)
      }
      offs.set(note.key, { bytes: [...bytes], instanceId })
      this.deps.failed({ instanceId, port, message: `${error}: its note-off is kept and will be sent as soon as the port is back.` })
      this.report(null)
      return
    }
    this.deps.failed({ instanceId, port, message: `${error}: the message was not sent.` })
  }

  private dropWaiting(port: string, key: string): void {
    const offs = this.waiting.get(port)
    if (offs?.delete(key) === true && offs.size === 0) this.waiting.delete(port)
  }

  private track(port: string, bytes: number[]): void {
    const ev = noteEvent(bytes)
    if (ev === null) return
    const key = ev.key
    const on = ev.on
    let notes = this.held.get(port)
    if (on) {
      if (!notes) {
        notes = new Map<string, number[]>()
        this.held.set(port, notes)
      }
      notes.set(key, [NOTE_ON | ((bytes[0] ?? 0) & 0x0f), bytes[1] ?? 0])
    } else if (notes) {
      notes.delete(key)
      if (notes.size === 0) this.held.delete(port)
    }
  }
}
