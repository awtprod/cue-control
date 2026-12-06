import { describe, expect, it } from 'vitest'
import type { SendPayload } from '../../../src/shared/ipc'
import { MidiHost } from '../../../src/renderer/audio/midi'

/** Just enough of Web MIDI's MIDIAccess / MIDIOutput for the host. */
class FakeOutput {
  sent: number[][] = []
  connection: 'open' | 'closed' | 'pending' = 'closed'
  opened = 0
  /** Throws on send while listed as connected (unplugged between the statechange and the send). */
  broken = false
  constructor(
    readonly name: string,
    public state: 'connected' | 'disconnected' = 'connected',
  ) {}
  send(bytes: number[]) {
    if (this.state !== 'connected' || this.broken) throw new Error('InvalidStateError')
    this.connection = 'open'
    this.sent.push([...bytes])
  }
  open() {
    this.opened++
    this.connection = 'open'
    return Promise.resolve(this)
  }
}

class FakeAccess extends EventTarget {
  readonly ports = new Map<string, FakeOutput>()
  sysexEnabled = false
  get outputs() {
    return this.ports
  }
  add(o: FakeOutput) {
    this.ports.set(o.name, o)
    this.dispatchEvent(new Event('statechange'))
  }
  unplug(name: string) {
    const o = this.ports.get(name)
    if (o) o.state = 'disconnected'
    this.dispatchEvent(new Event('statechange'))
  }
  replug(name: string) {
    const o = this.ports.get(name)
    if (o) o.state = 'connected'
    this.dispatchEvent(new Event('statechange'))
  }
}

function rig(access: FakeAccess | Error = new FakeAccess()) {
  const reports: Array<SendPayload<'midi.state'>> = []
  const failures: Array<SendPayload<'midi.failed'>> = []
  const acks: number[] = []
  const host = new MidiHost({
    requestAccess: () => (access instanceof Error ? Promise.reject(access) : Promise.resolve(access as unknown as MIDIAccess)),
    report: (s) => reports.push(s),
    ack: (id) => acks.push(id),
    failed: (f) => failures.push(f),
    log: () => undefined,
  })
  return { host, reports, acks, failures }
}

async function withPort(name = 'Lights In') {
  const access = new FakeAccess()
  const out = new FakeOutput(name)
  access.ports.set(out.name, out)
  const r = rig(access)
  await r.host.start()
  return { ...r, access, out }
}

const send = (port: string, bytes: number[], instanceId: string | null = 'inst-1') => ({ kind: 'send' as const, instanceId, port, bytes })

describe('MIDI host (audio window)', () => {
  it('reports the connected output ports on start and whenever they change', async () => {
    const access = new FakeAccess()
    access.ports.set('Lights In', new FakeOutput('Lights In'))
    const r = rig(access)
    await r.host.start()
    expect(r.reports.at(-1)).toEqual({ available: true, error: null, outputs: ['Lights In'], refreshId: null, waitingOffs: [] })
    access.add(new FakeOutput('Loop B'))
    expect(r.reports.at(-1)?.outputs).toEqual(['Lights In', 'Loop B'])
    access.unplug('Lights In')
    expect(r.reports.at(-1)?.outputs).toEqual(['Loop B'])
  })

  it('reports Web MIDI unavailable when access is refused', async () => {
    const r = rig(new Error('Permission denied'))
    await r.host.start()
    expect(r.reports.at(-1)).toMatchObject({ available: false, error: 'MIDI is not available on this computer (Permission denied).', outputs: [] })
  })

  it('refuses a MIDIAccess that came with SysEx enabled', async () => {
    const access = new FakeAccess()
    access.sysexEnabled = true
    const out = new FakeOutput('Lights In')
    access.ports.set(out.name, out)
    const r = rig(access)
    await r.host.start()
    expect(r.reports.at(-1)).toMatchObject({ available: false, outputs: [] })
    expect(r.reports.at(-1)?.error).toMatch(/SysEx/)
    r.host.handle(send('Lights In', [0x90, 1, 127]))
    expect(out.sent).toEqual([])
  })

  it('never sends SysEx or any other message that is not one channel message', async () => {
    const r = await withPort()
    for (const bytes of [[0xf0, 0x7e, 0x7f, 0x06, 0x01, 0xf7], [0xff], [0xf8], [0x90, 1], [0x90, 200, 1], [0x40, 1, 1]]) r.host.handle(send('Lights In', bytes))
    expect(r.out.sent).toEqual([])
    expect(r.failures).toHaveLength(6)
    expect(r.failures[0]).toMatchObject({ instanceId: 'inst-1', port: 'Lights In' })
  })

  it('sends to the port with that name; a message for a port that is not there is reported with its cue', async () => {
    const r = await withPort()
    r.host.handle(send('Lights In', [0x90, 1, 127]))
    r.host.handle(send('Gone', [0xb0, 1, 127], 'inst-2'))
    expect(r.out.sent).toEqual([[0x90, 1, 127]])
    expect(r.failures).toEqual([{ instanceId: 'inst-2', port: 'Gone', message: 'MIDI output "Gone" is not connected: the message was not sent.' }])
  })

  it('opens wanted ports, and opens them again when they reappear', async () => {
    const access = new FakeAccess()
    const r = rig(access)
    await r.host.start()
    r.host.handle({ kind: 'want', ports: ['Lights In'] })
    const out = new FakeOutput('Lights In')
    access.add(out)
    expect(out.opened).toBe(1)
    access.unplug('Lights In')
    const again = new FakeOutput('Lights In')
    access.add(again)
    expect(again.opened).toBe(1)
  })

  it('a note-off whose port dropped is kept, reported, and sent when the port is back', async () => {
    const r = await withPort()
    r.host.handle(send('Lights In', [0x90, 5, 127], 'wash'))
    r.access.unplug('Lights In')
    r.host.handle(send('Lights In', [0x90, 5, 0], 'wash'))
    expect(r.failures).toEqual([{ instanceId: 'wash', port: 'Lights In', message: 'MIDI output "Lights In" is not connected: its note-off is kept and will be sent as soon as the port is back.' }])
    expect(r.reports.at(-1)?.waitingOffs).toEqual([{ port: 'Lights In', count: 1 }])
    r.access.replug('Lights In')
    expect(r.out.sent).toEqual([
      [0x90, 5, 127],
      [0x90, 5, 0],
    ])
    expect(r.reports.at(-1)?.waitingOffs).toEqual([])
    // Delivered, so nothing is left to turn off.
    r.out.sent = []
    r.host.handle({ kind: 'flush', requestId: 1, allOff: true })
    expect(r.out.sent).toEqual([])
  })

  it('a port that drops mid-send (send throws) keeps the off the same way', async () => {
    const r = await withPort()
    r.host.handle(send('Lights In', [0x92, 9, 100], 'a'))
    r.out.broken = true // gone without a statechange yet: the output is still listed
    r.host.handle(send('Lights In', [0x92, 9, 0], 'a'))
    expect(r.failures).toEqual([{ instanceId: 'a', port: 'Lights In', message: 'MIDI output "Lights In" refused the message (InvalidStateError): its note-off is kept and will be sent as soon as the port is back.' }])
    r.out.broken = false
    r.access.replug('Lights In')
    expect(r.out.sent.at(-1)).toEqual([0x92, 9, 0])
  })

  it('an off for a note it never turned on is not kept; a newer note-on replaces a kept off', async () => {
    const r = await withPort()
    r.access.unplug('Lights In')
    r.host.handle(send('Lights In', [0x90, 1, 127], 'on-failed'))
    r.host.handle(send('Lights In', [0x90, 1, 0], 'on-failed'))
    expect(r.failures.map((f) => f.message)).toEqual(['MIDI output "Lights In" is not connected: the message was not sent.'])
    expect(r.reports.at(-1)?.waitingOffs).toEqual([])
    r.access.replug('Lights In')
    expect(r.out.sent).toEqual([])
  })

  it('an off main replays after a lost host is kept for a missing port even though this host never turned the note on', async () => {
    const r = await withPort()
    r.access.unplug('Lights In')
    r.host.handle({ ...send('Lights In', [0x90, 7, 0], 'wash'), replay: true })
    expect(r.reports.at(-1)?.waitingOffs).toEqual([{ port: 'Lights In', count: 1 }])
    expect(r.failures).toHaveLength(1)
    r.access.replug('Lights In')
    expect(r.out.sent).toEqual([[0x90, 7, 0]])
    expect(r.reports.at(-1)?.waitingOffs).toEqual([])
  })

  it('a flush with allOff turns off every note still on, then acknowledges', async () => {
    const r = await withPort()
    r.host.handle(send('Lights In', [0x90, 1, 127]))
    r.host.handle(send('Lights In', [0x92, 7, 100]))
    r.host.handle(send('Lights In', [0x90, 1, 0])) // already off
    r.host.handle(send('Lights In', [0xb0, 1, 1]))
    r.out.sent = []
    r.host.handle({ kind: 'flush', requestId: 9, allOff: true })
    expect(r.out.sent).toEqual([[0x92, 7, 0]])
    expect(r.acks).toEqual([9])
    r.host.handle({ kind: 'flush', requestId: 10, allOff: true })
    expect(r.out.sent).toEqual([[0x92, 7, 0]])
  })

  it('going away (pagehide) turns its notes off too', async () => {
    const r = await withPort()
    r.host.handle(send('Lights In', [0x9f, 64, 1]))
    r.host.dispose()
    expect(r.out.sent.at(-1)).toEqual([0x9f, 64, 0])
  })

  it('refresh asks again and answers with the refresh id', async () => {
    const access = new FakeAccess()
    const r = rig(access)
    await r.host.start()
    access.ports.set('Late', new FakeOutput('Late'))
    r.host.handle({ kind: 'refresh', refreshId: 4 })
    await Promise.resolve()
    await Promise.resolve()
    expect(r.reports.at(-1)).toEqual({ available: true, error: null, outputs: ['Late'], refreshId: 4, waitingOffs: [] })
  })
})
