import { describe, expect, it } from 'vitest'
import type { MidiHostCommand, MidiStatus } from '../../../src/shared/ipc'
import { MIDI_QUEUE_LIMIT, MIDI_REFRESH_TIMEOUT_MS, MidiService, wantedMidiPorts } from '../../../src/main/midi/service'
import { createMidiCue, createShow } from '../../../src/shared/defaults'

function fakeTimers() {
  let now = 0
  const pending: Array<{ at: number; fn: () => void; id: number }> = []
  let seq = 0
  return {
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

function rig(opts: { connected?: boolean; unavailable?: string | null; port?: string | null } = {}) {
  const sent: MidiHostCommand[] = []
  const published: MidiStatus[] = []
  const warnings: string[] = []
  let connected = opts.connected ?? true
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
      timers,
      log: { info: () => undefined, warn: (m) => warnings.push(m) },
    },
    opts.unavailable ?? null,
  )
  return { service, sent, published, warnings, timers, setConnected: (v: boolean) => (connected = v) }
}

const ready = (outputs: string[] = ['Lights In'], refreshId: number | null = null) => ({ available: true, error: null, outputs, refreshId })
const send = (port: string, bytes: number[]) => ({ kind: 'send' as const, instanceId: 'i', port, bytes })

describe('MIDI service (main side)', () => {
  it('queues the engine\'s messages until the host window reports, then sends them in order', () => {
    const r = rig()
    expect(r.service.current().host).toBe('starting')
    r.service.engineCommand(send('Lights In', [0x90, 1, 127]))
    r.service.engineCommand(send('Lights In', [0x90, 1, 0]))
    expect(r.sent).toEqual([])
    r.service.setWanted(['Lights In'])
    r.service.hostState(ready())
    expect(r.sent).toEqual([
      { kind: 'want', ports: ['Lights In'] },
      { kind: 'send', port: 'Lights In', bytes: [0x90, 1, 127] },
      { kind: 'send', port: 'Lights In', bytes: [0x90, 1, 0] },
    ])
    expect(r.published.at(-1)).toEqual({ host: 'ready', error: null, outputs: ['Lights In'] })
    r.service.engineCommand(send('Lights In', [0xb0, 7, 1]))
    expect(r.sent.at(-1)).toEqual({ kind: 'send', port: 'Lights In', bytes: [0xb0, 7, 1] })
  })

  it('the queue is bounded: the oldest messages go first', () => {
    const r = rig()
    for (let i = 0; i < MIDI_QUEUE_LIMIT + 10; i++) r.service.engineCommand(send('P', [0xb0, 1, i % 128]))
    r.service.hostState(ready(['P']))
    const sends = r.sent.filter((c) => c.kind === 'send')
    expect(sends).toHaveLength(MIDI_QUEUE_LIMIT)
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it('a host that goes away (reload, crash) is waited for again; nothing is lost', () => {
    const r = rig()
    r.service.hostState(ready())
    r.service.hostGone()
    expect(r.service.current().host).toBe('starting')
    r.service.engineCommand(send('Lights In', [0x90, 2, 127]))
    expect(r.sent.filter((c) => c.kind === 'send')).toEqual([])
    r.service.hostState(ready())
    expect(r.sent.filter((c) => c.kind === 'send')).toEqual([{ kind: 'send', port: 'Lights In', bytes: [0x90, 2, 127] }])
  })

  it('with no host window in this run, MIDI is unavailable and nothing queues', () => {
    const r = rig({ unavailable: 'no audio window' })
    expect(r.service.current()).toEqual({ host: 'unavailable', error: 'no audio window', outputs: [] })
    r.service.engineCommand(send('P', [0x90, 1, 1]))
    r.service.hostGone()
    expect(r.service.current().host).toBe('unavailable')
    expect(r.sent).toEqual([])
  })

  it('test sends: refused without an output, while starting, or to a port that is not connected', () => {
    const none = rig({ port: null })
    none.service.hostState(ready())
    expect(none.service.test({ kind: 'note', channel: 1, note: 1, velocity: 127 }, null, false)).toEqual({ ok: false, error: expect.stringMatching(/No MIDI output/) })
    const r = rig()
    const msg = { kind: 'note' as const, channel: 1, note: 5, velocity: 127 }
    expect(r.service.test(msg, null, false).ok).toBe(false)
    r.service.hostState(ready(['Lights In']))
    expect(r.service.test(msg, 'Elsewhere', false)).toEqual({ ok: false, error: 'MIDI output "Elsewhere" is not connected.' })
    expect(r.service.test({ kind: 'program-change', channel: 1, program: 1 }, null, true).ok).toBe(false)
    expect(r.service.test(msg, null, false)).toEqual({ ok: true, port: 'Lights In', message: 'Sent Note 5 (F-1) ch 1 to "Lights In".' })
    expect(r.service.test(msg, null, true).ok).toBe(true)
    expect(r.sent.filter((c) => c.kind === 'send')).toEqual([
      { kind: 'send', port: 'Lights In', bytes: [0x90, 5, 127] },
      { kind: 'send', port: 'Lights In', bytes: [0x90, 5, 0] },
    ])
  })

  it('refresh asks the host and answers with its report, or the current state after a timeout', async () => {
    const r = rig()
    r.service.hostState(ready([]))
    const p = r.service.refresh()
    const cmd = r.sent.at(-1)
    expect(cmd?.kind).toBe('refresh')
    r.service.hostState(ready(['New port'], cmd?.kind === 'refresh' ? cmd.refreshId : null))
    await expect(p).resolves.toEqual({ host: 'ready', error: null, outputs: ['New port'] })
    const late = r.service.refresh()
    r.timers.advance(MIDI_REFRESH_TIMEOUT_MS)
    await expect(late).resolves.toEqual({ host: 'ready', error: null, outputs: ['New port'] })
  })

  it('needs a flush before quitting only when something was sent since the last one; the flush turns notes off', async () => {
    const r = rig()
    r.service.hostState(ready())
    expect(r.service.needsFlush()).toBe(false)
    r.service.engineCommand(send('Lights In', [0x90, 1, 127]))
    expect(r.service.needsFlush()).toBe(true)
    const done = r.service.flush(true, 1_000)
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

  it('a Web MIDI the host could not open reports why', () => {
    const r = rig()
    r.service.hostState({ available: false, error: 'MIDI is not available on this computer (denied).', outputs: [], refreshId: null })
    expect(r.service.current()).toEqual({ host: 'unavailable', error: 'MIDI is not available on this computer (denied).', outputs: [] })
    expect(r.service.test({ kind: 'note', channel: 1, note: 1, velocity: 1 }, null, false)).toEqual({ ok: false, error: 'MIDI is not available on this computer (denied).' })
  })

  it('wanted ports: the show default and every cue override, once each', () => {
    const show = createShow()
    show.settings.midiOutputName = 'A'
    show.scenes[0]!.cues.push(createMidiCue({ outputName: 'B' }), createMidiCue({ outputName: 'A' }), createMidiCue())
    expect(wantedMidiPorts(show).sort()).toEqual(['A', 'B'])
  })
})
