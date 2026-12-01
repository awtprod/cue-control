// A video output window (DESIGN.md 2, 4.5): stacked video/image layers driven by `media.command`,
// answered with `media.event`. All the decisions live in stack.ts; the DOM work in domLayer.ts.

import './styles.css'
import type { MediaEvent } from '../../shared/engine'
import type { RendererMediaCommand } from '../../shared/ipc'
import { DeviceContexts, listAudioOutputs, type ContextLike } from '../audio/devices'
import { createDomLayerFactory, PreloadPool } from './domLayer'
import { ShowAudioDevice } from './showDevice'
import { soundRoute } from './soundRoute'
import { OutputStack } from './stack'

type SinkContext = AudioContext & ContextLike & { sinkId?: unknown }

const params = new URLSearchParams(location.search)
const outputId = params.get('outputId') ?? 'unknown'
const testHooks = params.get('testHooks') === '1'
document.title = `Cue Control output ${outputId}`

const stage = document.getElementById('stage') ?? document.body
const log = (level: 'info' | 'warn' | 'error', message: string, err?: unknown) => {
  const line = `[output ${outputId}] ${message}`
  if (err === undefined) console[level](line)
  else console[level](line, err)
}

// Video soundtracks play on the show's audio output device, with the audio window's fallback
// rules: an unknown or unplugged device plays on the system default (and says so in the log).
const showDevice = new ShowAudioDevice(
  { get: () => window.cue.invoke('show.get'), onChanged: (fn) => window.cue.on('show.changed', fn) },
  (message, err) => log('warn', message, err),
)
const devices = new DeviceContexts<SinkContext>({
  create: () => new AudioContext({ latencyHint: 'interactive' }),
  listOutputs: listAudioOutputs,
  log,
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (h) => window.clearTimeout(h as number),
  // The picture carries on; its sound on that device is gone (the log says why).
  onLost: (_ctx, reason) => log('warn', `video sound output lost: ${reason}`),
})
// Warm the system default: it is the fallback when the show's device will not run, and a video
// must not wait for it to open.
devices.get(null).catch((err: unknown) => log('warn', 'the default audio device would not start', err))
const onDeviceChange = () => {
  devices.devicesChanged().catch((err: unknown) => log('warn', 'handling an audio device change failed', err))
}
navigator.mediaDevices?.addEventListener('devicechange', onDeviceChange)
const audioContext = () =>
  soundRoute<SinkContext>({
    devices,
    deviceId: () => showDevice.current(),
    log,
    now: () => performance.now(),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (h) => window.clearTimeout(h as number),
  })

const events: Array<MediaEvent & { at: number }> = []
const emit = (e: MediaEvent) => {
  if (testHooks) events.push({ ...e, at: performance.timeOrigin + performance.now() })
  window.cue.send('media.event', e)
}

const pool = new PreloadPool()
const stack = new OutputStack({
  create: createDomLayerFactory({ container: stage, audio: audioContext, pool, log }),
  emit,
  log,
})

const off = window.cue.on('media.command', (cmd: RendererMediaCommand) => {
  try {
    if (cmd.kind === 'preload') {
      pool.set(cmd.items.flatMap((i) => (i.cue.type === 'video' ? [{ cueId: i.cueId, url: i.url, cue: i.cue }] : [])))
      return
    }
    stack.handle(cmd)
  } catch (err) {
    log('error', `media.command ${cmd.kind} failed`, err)
    if (cmd.kind === 'play') emit({ kind: 'error', instanceId: cmd.instanceId, message: 'The output window could not play this cue' })
  }
})

window.addEventListener('pagehide', () => {
  off()
  stack.dispose()
  pool.clear()
  showDevice.dispose()
  navigator.mediaDevices?.removeEventListener('devicechange', onDeviceChange)
  devices.dispose()
})

if (testHooks) {
  // Present only when main runs with CUE_TEST_HOOKS=1 (passed as ?testHooks=1).
  Object.defineProperty(window, '__cueTest', {
    value: Object.freeze({
      layers: () =>
        stack.info().map((l) => {
          const box = stage.querySelector<HTMLElement>(`.layer[data-instance-id="${CSS.escape(l.instanceId)}"]`)
          return { ...l, opacity: box ? Number(getComputedStyle(box).opacity) : null, inDom: box !== null }
        }),
      events: () => events.slice(),
      contexts: () => devices.opened().map(({ key, ctx }) => ({ key, state: ctx.state, sinkId: typeof ctx.sinkId === 'string' ? ctx.sinkId : null })),
      positions: () =>
        Object.fromEntries(
          [...stage.querySelectorAll<HTMLElement>('.layer')].map((box) => [box.dataset['instanceId'] ?? '', box.querySelector('video')?.currentTime ?? null]),
        ),
      videoSinks: () =>
        Object.fromEntries([...stage.querySelectorAll<HTMLElement>('.layer')].map((box) => [box.dataset['instanceId'] ?? '', box.dataset['sinkId'] ?? null])),
    }),
  })
}
