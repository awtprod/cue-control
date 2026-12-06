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

import type { MidiHostCommand, SendPayload } from '../../shared/ipc'

export interface MidiHostDeps {
  /** `navigator.requestMIDIAccess`, never with SysEx. */
  requestAccess: () => Promise<MIDIAccess>
  report(state: SendPayload<'midi.state'>): void
  ack(requestId: number): void
  log(level: 'info' | 'warn' | 'error', message: string, err?: unknown): void
}

const NOTE_ON = 0x90
const NOTE_OFF = 0x80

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
  private disposed = false
  private readonly onStateChange = () => this.report(null)

  constructor(private readonly deps: MidiHostDeps) {}

  start(): Promise<void> {
    return this.open(null)
  }

  handle(cmd: MidiHostCommand): void {
    switch (cmd.kind) {
      case 'send':
        this.send(cmd.port, cmd.bytes)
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
      this.deps.report({ available: false, error: `MIDI is not available on this computer (${why}).`, outputs: [], refreshId })
      return
    }
    if (generation !== this.generation || this.disposed) return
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
    this.deps.report({ available: this.access !== null, error: null, outputs: this.outputs(), refreshId })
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

  private send(port: string, bytes: number[]): void {
    const out = this.output(port)
    if (out === null) {
      this.deps.log('warn', `MIDI output "${port}" is not connected: message dropped`)
      return
    }
    try {
      out.send(bytes)
    } catch (err) {
      this.deps.log('warn', `could not send to MIDI output "${port}"`, err)
      return
    }
    this.track(port, bytes)
  }

  private track(port: string, bytes: number[]): void {
    const status = (bytes[0] ?? 0) & 0xf0
    if (status !== NOTE_ON && status !== NOTE_OFF) return
    const key = `${(bytes[0] ?? 0) & 0x0f},${bytes[1] ?? 0}`
    const on = status === NOTE_ON && (bytes[2] ?? 0) > 0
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
