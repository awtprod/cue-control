// The hidden audio window (DESIGN.md 2): plays audio cues with Web Audio and probes files the
// operator picks. Listens to `media.command` / `media.probe`, answers `media.event` / `media.probeResult`.
// It also hosts the MIDI output (midi.ts): `midi.command` in, `midi.state` / `midi.ack` out.

import type { MediaEvent } from '../../shared/engine'
import { MidiHost } from './midi'
import { AudioPlayer } from './player'
import { probeMedia } from './probe'

const testHooks = new URLSearchParams(location.search).get('testHooks') === '1'
document.title = 'Cue Control audio'

const log = (level: 'info' | 'warn' | 'error', message: string, err?: unknown) => {
  const line = `[audio] ${message}`
  if (err === undefined) console[level](line)
  else console[level](line, err)
}

const events: Array<MediaEvent & { at: number }> = []
const player = new AudioPlayer({
  emit: (e) => {
    if (testHooks) events.push({ ...e, at: performance.timeOrigin + performance.now() })
    window.cue.send('media.event', e)
  },
  log,
  analysers: testHooks,
})

const commands: Array<{ kind: string; instanceId: string | null; at: number }> = []
const offCommand = window.cue.on('media.command', (cmd) => {
  if (testHooks) commands.push({ kind: cmd.kind, instanceId: 'instanceId' in cmd ? cmd.instanceId : null, at: performance.timeOrigin + performance.now() })
  try {
    player.handle(cmd)
  } catch (err) {
    log('error', `media.command ${cmd.kind} failed`, err)
    if (cmd.kind === 'play') window.cue.send('media.event', { kind: 'error', instanceId: cmd.instanceId, message: 'The audio window could not play this cue' })
  }
})

const offProbe = window.cue.on('media.probe', (req) => {
  probeMedia(req.url, req.kind).then(
    (r) => window.cue.send('media.probeResult', { requestId: req.requestId, ...r }),
    (err: unknown) => {
      log('error', 'probe failed', err)
      window.cue.send('media.probeResult', { requestId: req.requestId, durationMs: null, width: null, height: null, error: String(err) })
    },
  )
})

const midi = new MidiHost({
  // Never SysEx. Electron's permission for Web MIDI also covers SysEx, so this is where it is kept
  // out: asked for without it, refused if granted anyway, and only channel messages are sent (midi.ts).
  requestAccess: () => navigator.requestMIDIAccess({ sysex: false }),
  report: (state) => window.cue.send('midi.state', state),
  ack: (requestId) => window.cue.send('midi.ack', { requestId }),
  failed: (report) => window.cue.send('midi.failed', report),
  log: (level, message, err) => log(level, `midi: ${message}`, err),
})
const offMidi = window.cue.on('midi.command', (cmd) => {
  try {
    midi.handle(cmd)
  } catch (err) {
    log('error', `midi.command ${cmd.kind} failed`, err)
  }
})
void midi.start()

window.addEventListener('pagehide', () => {
  offCommand()
  offProbe()
  offMidi()
  midi.dispose() // turns off every note this page turned on
  player.dispose()
})

let trace: Promise<Array<{ at: number; now: Record<string, number> }>> | null = null

if (testHooks) {
  // Present only when main runs with CUE_TEST_HOOKS=1 (passed as ?testHooks=1).
  Object.defineProperty(window, '__cueTest', {
    value: Object.freeze({
      levels: (windowSamples?: number) => player.levels(windowSamples),
      commands: () => commands.slice(),
      // Sample one instance every 5 ms inside the page (no IPC jitter): RMS over the analyser's whole
      // 2048-sample window (~43 ms, lags) and over its last 480 samples (10 ms: the level "now").
      trace: (instanceId: string, ms: number) =>
        new Promise<Array<{ at: number; rms: number | null; now: number | null }>>((resolve) => {
          const out: Array<{ at: number; rms: number | null; now: number | null }> = []
          const end = performance.now() + Math.min(ms, 10_000)
          const tick = () => {
            out.push({ at: performance.timeOrigin + performance.now(), rms: player.levels()[instanceId] ?? null, now: player.levels(480)[instanceId] ?? null })
            if (performance.now() < end) window.setTimeout(tick, 5)
            else resolve(out)
          }
          tick()
        }),
      // Every voice's level "now" (last 480 samples) every 5 ms, from before a GO: a test can then
      // find when a voice became audible without racing the status polls that tell it its id.
      // traceStart returns once the first sample is taken; traceResult resolves when `ms` is over.
      traceStart: (ms: number) => {
        const out: Array<{ at: number; now: Record<string, number> }> = []
        const end = performance.now() + Math.min(ms, 10_000)
        trace = new Promise((resolve) => {
          const tick = () => {
            out.push({ at: performance.timeOrigin + performance.now(), now: player.levels(480) })
            if (performance.now() < end) window.setTimeout(tick, 5)
            else resolve(out)
          }
          tick()
        })
        return out.length
      },
      traceResult: () => trace ?? Promise.resolve([]),
      voices: () => {
        const at = performance.timeOrigin + performance.now()
        return player.voicesInfo().map((v) => ({ ...v, at }))
      },
      contexts: () => player.contextsInfo(),
      playlists: () => player.playlistsInfo(),
      buffered: () => player.bufferedUrls(),
      bufferedBytes: () => player.bufferedBytes(),
      events: () => events.slice(),
      devices: async () => (await navigator.mediaDevices.enumerateDevices()).map((d) => ({ kind: d.kind, deviceId: d.deviceId, label: d.label })),
    }),
  })
}
