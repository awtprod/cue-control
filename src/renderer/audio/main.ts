// The hidden audio window (DESIGN.md 2): plays audio cues with Web Audio and probes files the
// operator picks. Listens to `media.command` / `media.probe`, answers `media.event` / `media.probeResult`.

import type { MediaEvent } from '../../shared/engine'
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

const offCommand = window.cue.on('media.command', (cmd) => {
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

window.addEventListener('pagehide', () => {
  offCommand()
  offProbe()
  player.dispose()
})

if (testHooks) {
  // Present only when main runs with CUE_TEST_HOOKS=1 (passed as ?testHooks=1).
  Object.defineProperty(window, '__cueTest', {
    value: Object.freeze({
      levels: () => player.levels(),
      voices: () => player.voicesInfo(),
      contexts: () => player.contextsInfo(),
      buffered: () => player.bufferedUrls(),
      events: () => events.slice(),
      devices: async () => (await navigator.mediaDevices.enumerateDevices()).map((d) => ({ kind: d.kind, deviceId: d.deviceId, label: d.label })),
    }),
  })
}
