import { describe, expect, it } from 'vitest'
import type { SendPayload } from '../../../src/shared/ipc'
import { MidiHost } from '../../../src/renderer/audio/midi'

/** Just enough of Web MIDI's MIDIAccess / MIDIOutput for the host. */
class FakeOutput {
  sent: number[][] = []
  connection: 'open' | 'closed' | 'pending' = 'closed'
  opened = 0
  constructor(
    readonly name: string,
    public state: 'connected' | 'disconnected' = 'connected',
  ) {}
  send(bytes: number[]) {
    if (this.state !== 'connected') throw new Error('InvalidStateError')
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
}

function rig(access: FakeAccess | Error = new FakeAccess()) {
  const reports: Array<SendPayload<'midi.state'>> = []
  const acks: number[] = []
  const host = new MidiHost({
    requestAccess: () => (access instanceof Error ? Promise.reject(access) : Promise.resolve(access as unknown as MIDIAccess)),
    report: (s) => reports.push(s),
    ack: (id) => acks.push(id),
    log: () => undefined,
  })
  return { host, reports, acks }
}

describe('MIDI host (audio window)', () => {
  it('reports the connected output ports on start and whenever they change', async () => {
    const access = new FakeAccess()
    access.ports.set('Lights In', new FakeOutput('Lights In'))
    const r = rig(access)
    await r.host.start()
    expect(r.reports.at(-1)).toEqual({ available: true, error: null, outputs: ['Lights In'], refreshId: null })
    access.add(new FakeOutput('Loop B'))
    expect(r.reports.at(-1)?.outputs).toEqual(['Lights In', 'Loop B'])
    access.unplug('Lights In')
    expect(r.reports.at(-1)?.outputs).toEqual(['Loop B'])
  })

  it('reports Web MIDI unavailable when access is refused', async () => {
    const r = rig(new Error('Permission denied'))
    await r.host.start()
    expect(r.reports.at(-1)).toEqual({ available: false, error: 'MIDI is not available on this computer (Permission denied).', outputs: [], refreshId: null })
  })

  it('sends to the port with that name, drops messages for a port that is not there', async () => {
    const access = new FakeAccess()
    const out = new FakeOutput('Lights In')
    access.ports.set(out.name, out)
    const r = rig(access)
    await r.host.start()
    r.host.handle({ kind: 'send', port: 'Lights In', bytes: [0x90, 1, 127] })
    r.host.handle({ kind: 'send', port: 'Gone', bytes: [0x90, 1, 127] })
    expect(out.sent).toEqual([[0x90, 1, 127]])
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

  it('a flush with allOff turns off every note still on, then acknowledges', async () => {
    const access = new FakeAccess()
    const out = new FakeOutput('Lights In')
    access.ports.set(out.name, out)
    const r = rig(access)
    await r.host.start()
    r.host.handle({ kind: 'send', port: 'Lights In', bytes: [0x90, 1, 127] })
    r.host.handle({ kind: 'send', port: 'Lights In', bytes: [0x92, 7, 100] })
    r.host.handle({ kind: 'send', port: 'Lights In', bytes: [0x90, 1, 0] }) // already off
    r.host.handle({ kind: 'send', port: 'Lights In', bytes: [0xb0, 1, 1] })
    out.sent = []
    r.host.handle({ kind: 'flush', requestId: 9, allOff: true })
    expect(out.sent).toEqual([[0x92, 7, 0]])
    expect(r.acks).toEqual([9])
    r.host.handle({ kind: 'flush', requestId: 10, allOff: true })
    expect(out.sent).toEqual([[0x92, 7, 0]])
  })

  it('going away (pagehide) turns its notes off too', async () => {
    const access = new FakeAccess()
    const out = new FakeOutput('Lights In')
    access.ports.set(out.name, out)
    const r = rig(access)
    await r.host.start()
    r.host.handle({ kind: 'send', port: 'Lights In', bytes: [0x9f, 64, 1] })
    r.host.dispose()
    expect(out.sent.at(-1)).toEqual([0x9f, 64, 0])
  })

  it('refresh asks again and answers with the refresh id', async () => {
    const access = new FakeAccess()
    const r = rig(access)
    await r.host.start()
    access.ports.set('Late', new FakeOutput('Late'))
    r.host.handle({ kind: 'refresh', refreshId: 4 })
    await Promise.resolve()
    await Promise.resolve()
    expect(r.reports.at(-1)).toEqual({ available: true, error: null, outputs: ['Late'], refreshId: 4 })
  })
})
