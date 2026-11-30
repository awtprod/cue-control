import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startSimulatedPlayer } from '../../../src/main/media/simulatedPlayer'
import { createLogger } from '../../../src/main/logger'
import { createAudioCue } from '../../../src/shared/defaults'
import type { MediaCommand, MediaEvent } from '../../../src/shared/engine'

let dir: string
let events: MediaEvent[]
let send: (cmd: MediaCommand) => void
let dispose: () => void

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-sim-'))
  await writeFile(join(dir, 'a.wav'), 'x')
  events = []
  dispose = startSimulatedPlayer({
    onCommand: (l) => {
      send = l
      return () => undefined
    },
    emit: (e) => events.push(e),
    paths: { resolve: (p) => join(dir, p), toStored: (p) => p, settled: () => Promise.resolve() },
    log: createLogger('test'),
  })
})
afterEach(async () => {
  dispose()
  await rm(dir, { recursive: true, force: true })
})

const cue = (path: string, durationMs: number | null) =>
  createAudioCue({ media: { path, kind: 'audio', durationMs, width: null, height: null } })

describe('simulated media player', () => {
  it('answers play with started (probed duration) and ended at the natural end', async () => {
    send({ kind: 'play', instanceId: 'i1', cue: cue('a.wav', 60), fadeInMs: 0, fadeInCurve: 'linear', lateByMs: 0, replaces: [] })
    await vi.waitFor(() => expect(events.map((e) => e.kind)).toEqual(['started', 'ended']), { timeout: 2_000 })
    expect(events[0]).toEqual({ kind: 'started', instanceId: 'i1', durationMs: 60 })
  })

  it('reports stopped after a fade-out, and never ended', async () => {
    send({ kind: 'play', instanceId: 'i2', cue: cue('a.wav', 10_000), fadeInMs: 0, fadeInCurve: 'linear', lateByMs: 0, replaces: [] })
    await vi.waitFor(() => expect(events.map((e) => e.kind)).toEqual(['started']))
    send({ kind: 'fade-out', instanceId: 'i2', fadeOutMs: 30, curve: 'linear' })
    await vi.waitFor(() => expect(events.map((e) => e.kind)).toEqual(['started', 'stopped']))
  })

  it('reports an error for a missing file', async () => {
    send({ kind: 'play', instanceId: 'i3', cue: cue('missing.wav', 100), fadeInMs: 0, fadeInCurve: 'linear', lateByMs: 0, replaces: [] })
    await vi.waitFor(() => expect(events).toEqual([{ kind: 'error', instanceId: 'i3', message: 'Media file not found' }]))
  })

  it('layer-0 handoff: the replaced layer is frozen and reported stopped once the new fade-in is done', async () => {
    send({ kind: 'play', instanceId: 'A', cue: cue('a.wav', 80), fadeInMs: 0, fadeInCurve: 'linear', lateByMs: 0, replaces: [] })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    const sent = Date.now()
    send({ kind: 'play', instanceId: 'B', cue: cue('a.wav', 10_000), fadeInMs: 150, fadeInCurve: 'linear', lateByMs: 0, replaces: ['A'] })
    await vi.waitFor(() => expect(events.map((e) => `${e.kind}:${e.instanceId}`)).toEqual(['started:A', 'started:B', 'stopped:A']), { timeout: 2_000 })
    expect(Date.now() - sent).toBeGreaterThanOrEqual(140) // not before the fade-in; A's own 80 ms end was frozen
  })

  it('layer-0 handoff is cancelled when the new layer is faded out first', async () => {
    send({ kind: 'play', instanceId: 'A', cue: cue('a.wav', 10_000), fadeInMs: 0, fadeInCurve: 'linear', lateByMs: 0, replaces: [] })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    send({ kind: 'play', instanceId: 'B', cue: cue('a.wav', 10_000), fadeInMs: 100, fadeInCurve: 'linear', lateByMs: 0, replaces: ['A'] })
    await vi.waitFor(() => expect(events).toHaveLength(2))
    send({ kind: 'fade-out', instanceId: 'B', fadeOutMs: 0, curve: 'linear' })
    await new Promise((r) => setTimeout(r, 250))
    expect(events.map((e) => `${e.kind}:${e.instanceId}`)).toEqual(['started:A', 'started:B', 'stopped:B'])
  })

  it('a late start (> 50 ms) is played from where it should be', async () => {
    const sent = Date.now()
    send({ kind: 'play', instanceId: 'L', cue: cue('a.wav', 400), fadeInMs: 0, fadeInCurve: 'linear', lateByMs: 300, replaces: [] })
    await vi.waitFor(() => expect(events.map((e) => e.kind)).toEqual(['started', 'ended']), { timeout: 2_000 })
    expect(Date.now() - sent).toBeLessThan(350)
  })
})
