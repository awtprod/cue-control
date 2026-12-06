import { describe, expect, it } from 'vitest'
import type { MidiHostCommand, MidiStatus } from '../../../src/shared/ipc'
import { LOST_HOST_WINDOW_MS, MIDI_QUEUE_LIMIT, MIDI_REFRESH_TIMEOUT_MS, MidiService, wantedMidiPorts } from '../../../src/main/midi/service'
import { MidiHost } from '../../../src/renderer/audio/midi'
import { invokeRequestSchemas } from '../../../src/shared/ipc'
import { createMidiCue, createShow } from '../../../src/shared/defaults'

function fakeTimers() {
  let now = 0
  const pending: Array<{ at: number; fn: () => void; id: number }> = []
  let seq = 0
  return {
    now: () => now,
    setTimeout(fn: () => void, ms: number) {
      const id = ++seq
      pending.push({ at: now + ms, fn, id })
      return id
    },
    clearTimeout(h: unknown) {
      const i = pending.findIndex((p) => p.id === h)
      if (i >= 0) pending.splice(i, 1)
    },
    advance(ms: number) {
      now += ms
      for (const p of pending.filter((x) => x.at <= now)) {
        pending.splice(pending.indexOf(p), 1)
        p.fn()
      }
    },
  }
}

function rig(opts: { unavailable?: string | null; port?: string | null } = {}) {
  const sent: MidiHostCommand[] = []
  const published: MidiStatus[] = []
  const warnings: string[] = []
  const failed: Array<{ instanceId: string; message: string; severity: 'error' | 'warning' }> = []
  let connected = true
  const timers = fakeTimers()
  const service = new MidiService(
    {
      send: (cmd) => {
        if (!connected) return false
        sent.push(cmd)
        return true
      },
      publish: (s) => published.push(s),
      defaultPort: () => (opts.port === undefined ? 'Lights In' : opts.port),
      failed: (instanceId, message, severity) => failed.push({ instanceId, message, severity }),
      timers,
      log: { info: () => undefined, warn: (m) => warnings.push(m) },
    },
    opts.unavailable ?? null,
  )
  const sends = () => sent.flatMap((c) => (c.kind === 'send' ? [`${c.instanceId ?? '-'}:${c.port}:${c.bytes.join(',')}`] : []))
  return { service, sent, sends, published, warnings, failed, timers, setConnected: (v: boolean) => (connected = v) }
}

const ready = (outputs: string[] = ['Lights In'], refreshId: number | null = null) => ({ available: true, error: null, outputs, refreshId })
const send = (port: string, bytes: number[], instanceId: string | null = 'i') => ({ kind: 'send' as const, instanceId, port, bytes })

describe('MIDI service (main side)', () => {
  it('queues the engine\'s messages until the host window reports, then sends them in order', () => {
    const r = rig()
    expect(r.service.current().host).toBe('starting')
    r.service.engineCommand(send('Lights In', [0x90, 1, 127]))
    r.service.engineCommand(send('Lights In', [0x90, 1, 0]))
    expect(r.sent).toEqual([])
    r.service.setWanted(['Lights In'])
    r.service.hostState(ready())
    expect(r.sent[0]).toEqual({ kind: 'want', ports: ['Lights In'] })
    expect(r.sends()).toEqual(['i:Lights In:144,1,127', 'i:Lights In:144,1,0'])
    expect(r.published.at(-1)).toEqual({ host: 'ready', error: null, outputs: ['Lights In'], waitingOffs: [] })
    r.service.engineCommand(send('Lights In', [0xb0, 7, 1]))
    expect(r.sends().at(-1)).toBe('i:Lights In:176,7,1')
  })

  it('refuses SysEx and anything else that is not one channel message, and reports it for the cue', () => {
    const r = rig()
    r.service.hostState(ready())
    for (const bytes of [[0xf0, 1, 0xf7], [0xfe], [0x90, 1], [0x90, 1, 128]]) r.service.engineCommand(send('Lights In', bytes, 'bad'))
    expect(r.sends()).toEqual([])
    expect(r.failed).toHaveLength(4)
    expect(r.failed[0]).toEqual({ instanceId: 'bad', message: 'MIDI message refused: only notes, control and program changes are sent.', severity: 'error' })
  })

  it('the queue is bounded: the oldest messages go first, each reported for its cue', () => {
    const r = rig()
    for (let i = 0; i < MIDI_QUEUE_LIMIT + 10; i++) r.service.engineCommand(send('P', [0xb0, 1, i % 128], `inst-${i}`))
    expect(r.failed.map((f) => f.instanceId)).toEqual(Array.from({ length: 10 }, (_, i) => `inst-${i}`))
    r.service.hostState(ready(['P']))
    expect(r.sends()).toHaveLength(MIDI_QUEUE_LIMIT)
  })

  it('with no host window in this run, MIDI is unavailable: nothing queues and each message is reported for its cue', () => {
    const r = rig({ unavailable: 'no audio window' })
    expect(r.service.current()).toEqual({ host: 'unavailable', error: 'no audio window', outputs: [], waitingOffs: [] })
    r.service.engineCommand(send('P', [0x90, 1, 1], 'wash'))
    r.service.hostGone()
    expect(r.service.current().host).toBe('unavailable')
    expect(r.sent).toEqual([])
    expect(r.failed).toEqual([{ instanceId: 'wash', message: 'MIDI message not sent: no audio window.', severity: 'error' }])
  })

  it('a host that reports Web MIDI unavailable: queued messages are reported for their cues', () => {
    const r = rig()
    r.service.engineCommand(send('P', [0x90, 1, 1], 'early'))
    r.service.hostState({ available: false, error: 'MIDI is not available on this computer (denied).', outputs: [], refreshId: null })
    expect(r.failed).toEqual([{ instanceId: 'early', message: 'MIDI message not sent: MIDI is not available on this computer (denied)..', severity: 'error' }])
  })

  it('a host that hangs and is replaced: the replacement first gets every note-off the lost host was handed, then the queue; held notes are warned, not re-sent', () => {
    const r = rig()
    r.service.hostState(ready(['Lights In']))
    r.service.engineCommand(send('Lights In', [0x90, 1, 127], 'red'))
    r.service.engineCommand(send('Lights In', [0x90, 2, 127], 'blue'))
    // The window hangs: these are "accepted" but never reach the port.
    r.service.engineCommand(send('Lights In', [0x90, 1, 0], 'red'))
    r.service.engineCommand(send('Lights In', [0x90, 3, 127], 'green'))
    r.service.hostGone() // the router recreates it
    r.service.engineCommand(send('Lights In', [0x90, 3, 0], 'green')) // queued while starting
    r.sent.length = 0
    r.service.hostState(ready(['Lights In']))
    expect(r.sends()).toEqual(['red:Lights In:144,1,0', 'green:Lights In:144,3,0'])
    expect(r.failed).toEqual([{ instanceId: 'blue', message: 'The MIDI output restarted while this note was on; if its look is not on, fire the cue again.', severity: 'warning' }])
    // If the replacement goes too, its successor repeats every off that one was handed.
    r.service.hostGone()
    r.sent.length = 0
    r.service.hostState(ready(['Lights In']))
    expect(r.sends()).toEqual(['red:Lights In:144,1,0', 'green:Lights In:144,3,0'])
  })

  it('the first host to come up gets no resync', () => {
    const r = rig()
    r.service.engineCommand(send('Lights In', [0x90, 1, 0], 'x'))
    r.service.hostState(ready(['Lights In']))
    expect(r.sends()).toEqual(['x:Lights In:144,1,0'])
    expect(r.failed).toEqual([])
  })

  it('a note turned on again after its off was lost is not turned off by the resync', () => {
    const r = rig()
    r.service.hostState(ready())
    r.service.engineCommand(send('Lights In', [0x90, 1, 127], 'a'))
    r.service.engineCommand(send('Lights In', [0x90, 1, 0], 'a'))
    r.service.hostGone()
    r.service.engineCommand(send('Lights In', [0x90, 1, 127], 'b'))
    r.sent.length = 0
    r.service.hostState(ready())
    expect(r.sends()).toEqual(['b:Lights In:144,1,127'])
  })

  it('test sends: refused without an output, while starting, or to a port that is not connected', () => {
    const none = rig({ port: null })
    none.service.hostState(ready())
    expect(none.service.test({ kind: 'note', channel: 1, note: 1, velocity: 127 }, null, false)).toEqual({ ok: false, error: expect.stringMatching(/No MIDI output/) as string })
    const r = rig()
    const msg = { kind: 'note' as const, channel: 1, note: 5, velocity: 127 }
    expect(r.service.test(msg, null, false).ok).toBe(false)
    r.service.hostState(ready(['Lights In']))
    expect(r.service.test(msg, 'Elsewhere', false)).toEqual({ ok: false, error: 'MIDI output "Elsewhere" is not connected.' })
    expect(r.service.test({ kind: 'program-change', channel: 1, program: 1 }, null, true).ok).toBe(false)
    expect(r.service.test(msg, null, false)).toEqual({ ok: true, port: 'Lights In', message: 'Sent Note 5 (F-1) ch 1 to "Lights In".' })
    expect(r.service.test(msg, null, true).ok).toBe(true)
    expect(r.sends()).toEqual(['-:Lights In:144,5,127', '-:Lights In:144,5,0'])
  })

  it('refresh asks the host and answers with its report, or the current state after a timeout', async () => {
    const r = rig()
    r.service.hostState(ready([]))
    const p = r.service.refresh()
    const cmd = r.sent.at(-1)
    expect(cmd?.kind).toBe('refresh')
    r.service.hostState(ready(['New port'], cmd?.kind === 'refresh' ? cmd.refreshId : null))
    await expect(p).resolves.toEqual({ host: 'ready', error: null, outputs: ['New port'], waitingOffs: [] })
    const late = r.service.refresh()
    r.timers.advance(MIDI_REFRESH_TIMEOUT_MS)
    await expect(late).resolves.toEqual({ host: 'ready', error: null, outputs: ['New port'], waitingOffs: [] })
  })

  it('passes on the note-offs the host is keeping for a port that is gone', () => {
    const r = rig()
    r.service.hostState({ ...ready([]), waitingOffs: [{ port: 'Lights In', count: 2 }] })
    expect(r.published.at(-1)?.waitingOffs).toEqual([{ port: 'Lights In', count: 2 }])
  })

  it('a flush with allOff turns off every note main has turned on (from its own ledger), then waits for the host', async () => {
    const r = rig()
    r.service.hostState(ready())
    expect(r.service.needsFlush()).toBe(false)
    r.service.engineCommand(send('Lights In', [0x92, 7, 127], 'held'))
    r.service.engineCommand(send('Other', [0x90, 1, 127], 'held2'))
    expect(r.service.needsFlush()).toBe(true)
    r.sent.length = 0
    const done = r.service.flush(true, 1_000)
    expect(r.sends()).toEqual(['-:Lights In:146,7,0', '-:Other:144,1,0'])
    const cmd = r.sent.at(-1)
    expect(cmd).toEqual({ kind: 'flush', requestId: expect.any(Number) as number, allOff: true })
    r.service.ack(cmd?.kind === 'flush' ? cmd.requestId : -1)
    await expect(done).resolves.toBe(true)
    expect(r.service.needsFlush()).toBe(false)
    r.service.engineCommand(send('Lights In', [0x90, 1, 0]))
    const timedOut = r.service.flush(true, 1_000)
    r.timers.advance(1_000)
    await expect(timedOut).resolves.toBe(false)
  })

  it('quitting while the host is being recreated: the flush waits for the new host (within its limit) instead of dropping the queue', async () => {
    const r = rig()
    r.service.hostState(ready())
    r.service.engineCommand(send('Lights In', [0x90, 4, 127], 'a'))
    r.service.hostGone()
    r.service.engineCommand(send('Lights In', [0x90, 4, 0], 'a'))
    expect(r.service.needsFlush()).toBe(true)
    const done = r.service.flush(true, 1_000)
    r.timers.advance(300)
    r.sent.length = 0
    r.service.hostState(ready())
    expect(r.sends()).toEqual(['a:Lights In:144,4,0'])
    const cmd = r.sent.at(-1)
    expect(cmd?.kind).toBe('flush')
    r.service.ack(cmd?.kind === 'flush' ? cmd.requestId : -1)
    await expect(done).resolves.toBe(true)
  })

  it('a flush for a host that never comes back gives up at its limit', async () => {
    const r = rig()
    r.service.hostState(ready())
    r.service.engineCommand(send('Lights In', [0x90, 4, 127], 'a'))
    r.service.hostGone()
    const done = r.service.flush(true, 1_000)
    r.timers.advance(1_000)
    await expect(done).resolves.toBe(false)
  })

  it('wanted ports: the show default and every cue override, once each', () => {
    const show = createShow()
    show.settings.midiOutputName = 'A'
    show.scenes[0]!.cues.push(createMidiCue({ outputName: 'B' }), createMidiCue({ outputName: 'A' }), createMidiCue())
    expect(wantedMidiPorts(show).sort()).toEqual(['A', 'B'])
  })

  it('a host replacement replays only the note-offs the lost host could have swallowed, not the whole show', () => {
    const r = rig()
    r.service.hostState(ready())
    // A long show: 2,000 on/off pairs, long before anything goes wrong.
    for (let i = 0; i < 2_000; i++) {
      r.service.engineCommand(send('Lights In', [0x90, i % 128, 127], `old-${i}`))
      r.service.engineCommand(send('Lights In', [0x90, i % 128, 0], `old-${i}`))
      if (i % 100 === 0) r.timers.advance(1_000)
    }
    r.timers.advance(60_000)
    // The host hangs: these two offs may never have gone out.
    r.service.engineCommand(send('Lights In', [0x90, 1, 127], 'late'))
    r.service.engineCommand(send('Lights In', [0x90, 1, 0], 'late'))
    r.timers.advance(LOST_HOST_WINDOW_MS - 2_000) // the media slice gives up on it
    r.service.hostGone()
    r.sent.length = 0
    r.service.hostState(ready())
    expect(r.sends()).toEqual(['late:Lights In:144,1,0'])
    expect(r.sent.find((c) => c.kind === 'send')).toMatchObject({ replay: true })
  })

  it('a flush the host confirmed proves everything before it went out: nothing of that is replayed', async () => {
    const r = rig()
    r.service.hostState(ready())
    r.service.engineCommand(send('Lights In', [0x90, 1, 127], 'a'))
    r.service.engineCommand(send('Lights In', [0x90, 1, 0], 'a'))
    const flushed = r.service.flush(false, 1_000)
    const cmd = r.sent.at(-1)
    r.service.ack(cmd?.kind === 'flush' ? cmd.requestId : -1)
    await expect(flushed).resolves.toBe(true)
    r.service.engineCommand(send('Lights In', [0x90, 2, 127], 'b'))
    r.service.engineCommand(send('Lights In', [0x90, 2, 0], 'b'))
    r.service.hostGone()
    r.sent.length = 0
    r.service.hostState(ready())
    expect(r.sends()).toEqual(['b:Lights In:144,2,0'])
  })

  it('warns only cues whose note-on the lost host was handed: not one still queued, not one delivered long before', () => {
    const r = rig()
    r.service.hostState(ready())
    r.service.engineCommand(send('Lights In', [0x90, 1, 127], 'long-held'))
    r.timers.advance(60_000)
    r.service.engineCommand(send('Lights In', [0x90, 2, 127], 'just-before'))
    r.timers.advance(3_000)
    r.service.hostGone()
    r.service.engineCommand(send('Lights In', [0x90, 3, 127], 'go-during-recreate')) // queued
    r.timers.advance(500)
    r.sent.length = 0
    r.service.hostState(ready())
    expect(r.failed).toEqual([{ instanceId: 'just-before', message: 'The MIDI output restarted while this note was on; if its look is not on, fire the cue again.', severity: 'warning' }])
    expect(r.sends()).toEqual(['go-during-recreate:Lights In:144,3,127'])
  })

  it('end to end with real hosts: an off host A kept for an unplugged port survives A being lost, and reaches the port when it is back', async () => {
    const access = new FakeAccess()
    const out = new FakeOutput('Lights In')
    access.ports.set(out.name, out)
    const timers = fakeTimers()
    let host: MidiHost | null = null
    const failed: string[] = []
    const service: MidiService = new MidiService({
      send: (cmd) => {
        if (host === null) return false
        host.handle(cmd)
        return true
      },
      publish: () => undefined,
      defaultPort: () => 'Lights In',
      failed: (id, m) => failed.push(`${id}: ${m}`),
      timers,
      log: { info: () => undefined, warn: () => undefined },
    })
    const newHost = async () => {
      const h = new MidiHost({
        requestAccess: () => Promise.resolve(access as unknown as MIDIAccess),
        report: (st) => {
          if (host === h) service.hostState({ ...st, refreshId: st.refreshId ?? null })
        },
        ack: (id) => service.ack(id),
        failed: (f) => failed.push(`${f.instanceId ?? '-'}: ${f.message}`),
        log: () => undefined,
      })
      host = h
      await h.start()
      return h
    }
    const hostA = await newHost()
    service.engineCommand(send('Lights In', [0x90, 7, 127], 'wash'))
    access.unplug('Lights In')
    service.engineCommand(send('Lights In', [0x90, 7, 0], 'wash')) // host A keeps it
    expect(service.current().waitingOffs).toEqual([{ port: 'Lights In', count: 1 }])
    // Host A crashes before the port is back (its page is gone: no more events, its kept off with
    // it); the media slice recreates the window.
    host = null
    hostA.dispose()
    service.hostGone()
    timers.advance(1_000)
    await newHost() // host B: never turned note 7 on, but main replays the off
    expect(service.current().waitingOffs).toEqual([{ port: 'Lights In', count: 1 }])
    access.replug('Lights In')
    expect(out.sent).toEqual([
      [0x90, 7, 127],
      [0x90, 7, 0],
    ])
    expect(service.current().waitingOffs).toEqual([])
  })

  it('midi.test refuses values out of range instead of clamping them (show files still clamp on load)', () => {
    const schema = invokeRequestSchemas['midi.test']
    expect(schema.safeParse({ message: { kind: 'note', channel: 1, note: 240, velocity: 247 }, outputName: null }).success).toBe(false)
    expect(schema.safeParse({ message: { kind: 'note', channel: 0, note: 1, velocity: 1 }, outputName: null }).success).toBe(false)
    expect(schema.safeParse({ message: { kind: 'note', channel: 1, note: 1.5, velocity: 1 }, outputName: null }).success).toBe(false)
    expect(schema.safeParse({ message: { kind: 'control-change', channel: 1, controller: 1, value: 128 }, outputName: null }).success).toBe(false)
    expect(schema.safeParse({ message: { kind: 'program-change', channel: 17, program: 0 }, outputName: null }).success).toBe(false)
    const ok = schema.safeParse({ message: { kind: 'note', channel: 16, note: 127, velocity: 1 }, outputName: null })
    expect(ok.success && ok.data).toEqual({ message: { kind: 'note', channel: 16, note: 127, velocity: 1 }, outputName: null, off: false })
  })
})

/** Just enough of Web MIDI for the end-to-end-with-real-hosts test above. */
class FakeOutput {
  sent: number[][] = []
  connection = 'closed'
  constructor(
    readonly name: string,
    public state: 'connected' | 'disconnected' = 'connected',
  ) {}
  send(bytes: number[]) {
    if (this.state !== 'connected') throw new Error('InvalidStateError')
    this.sent.push([...bytes])
  }
  open() {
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
