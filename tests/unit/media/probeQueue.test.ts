// Probe requests to the audio window: queued until ready, resent after a lost window, one retry on
// timeout, bounded, matched by request id. Fake clock, no Electron.

import { beforeEach, describe, expect, it } from 'vitest'
import type { MediaProbeRequest } from '../../../src/shared/ipc'
import { PROBE_ATTEMPT_MS, PROBE_ATTEMPTS, ProbeQueue } from '../../../src/main/media/probeQueue'
import { FakeClock, silentLogger } from './fakes'

let clock: FakeClock
let q: ProbeQueue
let sent: MediaProbeRequest[]
const send = (req: MediaProbeRequest) => sent.push(req)
const answer = (req: MediaProbeRequest | undefined, durationMs: number | null = 3007) =>
  q.onResult({ requestId: req!.requestId, durationMs, width: null, height: null, error: null })

beforeEach(() => {
  clock = new FakeClock()
  q = new ProbeQueue(clock, silentLogger())
  sent = []
})

describe('probe queue', () => {
  it('documents its bounds: two attempts of 8 s', () => {
    expect(PROBE_ATTEMPT_MS).toBe(8_000)
    expect(PROBE_ATTEMPTS).toBe(2)
  })

  it('queues a probe until the audio window is ready, then sends it', async () => {
    const p = q.probe('cue-media://media/a', 'audio')
    clock.advance(3_000)
    expect(sent).toEqual([])
    q.ready(send)
    expect(sent).toMatchObject([{ url: 'cue-media://media/a', kind: 'audio' }])
    answer(sent[0])
    await expect(p).resolves.toEqual({ durationMs: 3007, width: null, height: null, error: null })
    expect(q.size()).toBe(0)
  })

  it('sends at once when the window is already ready', () => {
    q.ready(send)
    void q.probe('u', 'video')
    expect(sent).toHaveLength(1)
  })

  it('gives the renderer a full response window after it becomes ready late', async () => {
    const pending = q.probe('u', 'audio')
    clock.advance(PROBE_ATTEMPT_MS * PROBE_ATTEMPTS - 500)
    q.ready(send)
    clock.advance(7_000)
    expect(sent).toHaveLength(1)
    answer(sent[0])
    await expect(pending).resolves.toMatchObject({ durationMs: 3007 })
  })

  it('resends what a lost window never answered, once the next one is ready (and not before)', async () => {
    q.ready(send)
    const p = q.probe('u', 'audio')
    q.windowLost()
    void q.probe('v', 'audio') // asked while no window: queued
    expect(sent).toHaveLength(1)
    q.ready(send)
    expect(sent.map((r) => r.url)).toEqual(['u', 'u', 'v'])
    answer(sent[1])
    await expect(p).resolves.toMatchObject({ durationMs: 3007 })
  })

  it('retries once on timeout with a fresh request id; a late answer to the first attempt is ignored', async () => {
    q.ready(send)
    const p = q.probe('u', 'audio')
    clock.advance(PROBE_ATTEMPT_MS)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.requestId).not.toBe(sent[0]!.requestId)
    answer(sent[0], 1) // the first attempt's answer, too late: not accepted
    expect(q.size()).toBe(1)
    answer(sent[1], 3007)
    await expect(p).resolves.toMatchObject({ durationMs: 3007 })
  })

  it('gives up after the retry: nulls and an error, within attempts x attempt time, no timers left', async () => {
    const p = q.probe('u', 'audio') // never ready
    let settled = false
    void p.then(() => (settled = true))
    clock.advance(PROBE_ATTEMPT_MS * PROBE_ATTEMPTS - 1)
    await Promise.resolve()
    expect(settled).toBe(false)
    clock.advance(1)
    await expect(p).resolves.toEqual({ durationMs: null, width: null, height: null, error: 'Probing timed out (2 attempts of 8000 ms)' })
    expect(clock.pending()).toBe(0)
    expect(q.size()).toBe(0)
  })

  it('matches results by request id across concurrent probes, each accepted once', async () => {
    q.ready(send)
    const a = q.probe('a', 'audio')
    const b = q.probe('b', 'video')
    answer(sent[1], 2000)
    answer(sent[1], 9) // duplicate
    answer(sent[0], 1000)
    await expect(a).resolves.toMatchObject({ durationMs: 1000 })
    await expect(b).resolves.toMatchObject({ durationMs: 2000 })
  })

  it('a send that throws keeps the probe queued for the next window', async () => {
    q.ready(() => {
      throw new Error('window destroyed')
    })
    const p = q.probe('u', 'audio')
    q.windowLost()
    q.ready(send)
    answer(sent[0])
    await expect(p).resolves.toMatchObject({ durationMs: 3007 })
  })

  it('dispose settles everything', async () => {
    const p = q.probe('u', 'audio')
    q.dispose()
    await expect(p).resolves.toMatchObject({ error: 'Shutting down' })
    expect(clock.pending()).toBe(0)
    await expect(q.probe('v', 'audio')).resolves.toMatchObject({ error: 'Shutting down' })
  })
})
