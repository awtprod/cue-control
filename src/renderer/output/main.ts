// A video output window (DESIGN.md 2, 4.5): stacked video/image layers driven by `media.command`,
// answered with `media.event`. All the decisions live in stack.ts; the DOM work in domLayer.ts.

import './styles.css'
import type { MediaEvent } from '../../shared/engine'
import type { RendererMediaCommand } from '../../shared/ipc'
import { createDomLayerFactory, PreloadPool } from './domLayer'
import { OutputStack } from './stack'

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

let audio: AudioContext | null = null
function audioContext(): AudioContext | null {
  if (audio !== null) return audio
  try {
    audio = new AudioContext({ latencyHint: 'interactive' })
    audio.resume().catch((err: unknown) => log('warn', 'the output AudioContext would not start', err))
  } catch (err) {
    log('warn', 'Web Audio is unavailable; videos play muted', err)
    audio = null
  }
  return audio
}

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
    if (cmd.kind === 'play') audioContext() // created before the layer needs it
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
  audio?.close().catch((err: unknown) => log('warn', 'closing the AudioContext failed', err))
  audio = null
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
      audioState: () => audio?.state ?? null,
    }),
  })
}
