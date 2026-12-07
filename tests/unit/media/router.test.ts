import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAudioCue, createShow, createVideoCue } from '../../../src/shared/defaults'
import type { MediaCommand, MediaEvent } from '../../../src/shared/engine'
import type { AudioCue, MediaRef, Show, VideoCue } from '../../../src/shared/schema'
import type { DisplayGeometry } from '../../../src/main/media/placement'
import { PROBE_ATTEMPT_MS } from '../../../src/main/media/probeQueue'
import { AUDIO_KEY, LOAD_TIMEOUT_MS, MAX_QUEUE, MediaRouter, RECREATE_BASE_MS, UNRESPONSIVE_LIMIT_MS, outputKey } from '../../../src/main/media/router'
import { FakeClock, FakeWindow, silentLogger } from './fakes'

const ref = (path: string, kind: MediaRef['kind'] = 'audio'): MediaRef => ({ path, kind, durationMs: 1_000, width: null, height: null })
const primary: DisplayGeometry = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
const second: DisplayGeometry = { id: 2, primary: false, bounds: { x: 1920, y: 0, width: 1280, height: 720 }, workArea: { x: 1920, y: 0, width: 1280, height: 720 } }

let show: Show
let displays: DisplayGeometry[]
let clock: FakeClock
let windows: FakeWindow[]
let events: MediaEvent[]
let router: MediaRouter
let log: ReturnType<typeof silentLogger>

const audioCue = createAudioCue({ id: 'a1', media: ref('a.wav') })
const videoCue = (outputId: string, id = 'v1') => createVideoCue(outputId, { id, media: ref('v.webm', 'video') })
type Play = Extract<MediaCommand, { kind: 'play' }>
const play = (cue: AudioCue | VideoCue, instanceId: string, extra: Partial<Play> = {}): MediaCommand => ({
  kind: 'play',
  instanceId,
  cue,
  fadeInMs: 0,
  fadeInCurve: 'linear',
  lateByMs: 0,
  replaces: [],
  ...extra,
})
const win = (key: string) => windows.filter((w) => w.spec.key === key && !w.closed).at(-1) as FakeWindow
const readyAll = () => {
  for (const w of windows) if (!w.closed) w.events.ready()
}

beforeEach(() => {
  show = createShow()
  show.videoOutputs = [
    { id: 'o1', name: 'Main', displayId: null, fullscreen: false },
    { id: 'o2', name: 'Side', displayId: 2, fullscreen: true },
  ]
  show.scenes[0]!.cues.push(audioCue, videoCue('o1'))
  displays = [primary, second]
  clock = new FakeClock()
  windows = []
  events = []
  log = silentLogger()
  router = new MediaRouter({
    createWindow: (spec, ev) => {
      const w = new FakeWindow(spec, ev)
      windows.push(w)
      return w
    },
    displays: () => displays,
    show: () => show,
    urlFor: (r) => (r.path.startsWith('missing') ? null : `cue-media://media/${r.path}`),
    emit: (e) => events.push(e),
    log,
    clock,
  })
})

describe('media router: windows', () => {
  it('opens the audio window and one output window per video output, placed per display', () => {
    router.start()
    expect(windows.map((w) => w.spec.key)).toEqual([AUDIO_KEY, outputKey('o1'), outputKey('o2')])
    const o1 = win(outputKey('o1')).spec
    const o2 = win(outputKey('o2')).spec
    expect(o1.kind === 'output' && o1.placement.mode).toBe('windowed')
    expect(o2.kind === 'output' && o2.placement).toEqual({ mode: 'fullscreen', displayId: 2, bounds: second.bounds, missingDisplayId: null })
  })

  it('a fullscreen output whose display is not connected is a window on the primary (warned), and goes fullscreen there when the display appears', () => {
    displays = [primary]
    router.start()
    readyAll()
    const first = win(outputKey('o2'))
    expect(first.spec.kind === 'output' && first.spec.placement).toMatchObject({ mode: 'windowed', displayId: 1, missingDisplayId: 2 })
    expect(log.lines.some((l) => l.startsWith('warn display 2'))).toBe(true)
    // The display is plugged in (display-added -> reconcile). Idle: recreated frameless, fullscreen on it.
    displays = [primary, second]
    router.reconcile()
    expect(first.closed).toBe(true)
    const again = win(outputKey('o2'))
    expect(again.spec.kind === 'output' && again.spec.placement).toEqual({ mode: 'fullscreen', displayId: 2, bounds: second.bounds, missingDisplayId: null })
  })

  it('a busy output moves to its display in place when the display appears', () => {
    displays = [primary]
    router.start()
    readyAll()
    router.handle(play(videoCue('o2', 'v2'), 'busy'))
    const w = win(outputKey('o2'))
    displays = [primary, second]
    router.reconcile()
    expect(w.closed).toBe(false)
    expect(w.placements).toEqual([{ mode: 'fullscreen', displayId: 2, bounds: second.bounds, missingDisplayId: null }])
  })

  it('reconcile adds, removes and edits outputs without touching unaffected windows', () => {
    router.start()
    readyAll()
    const o1 = win(outputKey('o1'))
    const o2 = win(outputKey('o2'))
    router.handle(play(videoCue('o2', 'v2'), 'i2'))
    // rename o1, make o2 windowed (it is playing, so in place), add o3
    show = { ...show, videoOutputs: [{ ...show.videoOutputs[0]!, name: 'Main screen' }, { ...show.videoOutputs[1]!, fullscreen: false }, { id: 'o3', name: 'Third', displayId: null, fullscreen: false }] }
    router.reconcile()
    expect(win(outputKey('o1'))).toBe(o1)
    expect(o1.titles).toEqual(['Main screen - Cue Control output'])
    expect(o1.placements).toEqual([])
    expect(win(outputKey('o2'))).toBe(o2)
    expect(o2.placements.map((p) => p.mode)).toEqual(['windowed'])
    expect(win(outputKey('o3'))).toBeDefined()
    // remove o1: its window closes, nothing else does
    show = { ...show, videoOutputs: show.videoOutputs.slice(1) }
    router.reconcile()
    expect(o1.closed).toBe(true)
    expect(o2.closed).toBe(false)
    expect(win(AUDIO_KEY).closed).toBe(false)
  })

  it('an idle output whose mode changes is recreated (so it gets the right frame); a busy one moves in place', () => {
    router.start()
    readyAll()
    const o1 = win(outputKey('o1'))
    show = { ...show, videoOutputs: [{ ...show.videoOutputs[0]!, displayId: 2, fullscreen: true }, show.videoOutputs[1]!] }
    router.reconcile()
    expect(o1.closed).toBe(true)
    const again = win(outputKey('o1'))
    expect(again).not.toBe(o1)
    expect(again.spec.kind === 'output' && again.spec.placement.mode).toBe('fullscreen')
  })

  it('a removed output reports an error for what it was playing', () => {
    router.start()
    readyAll()
    router.handle(play(videoCue('o1'), 'i1'))
    show = { ...show, videoOutputs: show.videoOutputs.slice(1) }
    router.reconcile()
    clock.advance(0)
    expect(events).toEqual([{ kind: 'error', instanceId: 'i1', message: 'Video output "Main" was removed' }])
  })

  it('dispose closes every window and cancels every timer', () => {
    router.start()
    router.dispose()
    expect(windows.every((w) => w.closed)).toBe(true)
    expect(clock.pending()).toBe(0)
    router.handle(play(audioCue, 'late'))
    clock.advance(10_000)
    expect(events).toEqual([])
  })
})

describe('media router: commands', () => {
  beforeEach(() => {
    router.start()
    readyAll()
  })

  it('routes audio to the audio window and video to its output, with the cue-media URL', () => {
    router.handle(play(audioCue, 'a'))
    router.handle(play(videoCue('o1'), 'v'))
    router.handle({ kind: 'fade-out', instanceId: 'a', fadeOutMs: 100, curve: 'linear' })
    router.handle({ kind: 'stop', instanceId: 'v' })
    expect(win(AUDIO_KEY).kinds()).toEqual(['play:a', 'fade-out:a'])
    expect(win(outputKey('o1')).kinds()).toEqual(['play:v', 'stop:v'])
    expect(win(outputKey('o2')).sent).toEqual([])
    const p = win(AUDIO_KEY).sent[0]
    expect(p?.kind === 'play' && p.url).toBe('cue-media://media/a.wav')
  })

  it('fills in the show default audio device for a cue without its own', () => {
    show.settings.audioOutputDeviceId = 'dev-show'
    router.handle(play(audioCue, 'a'))
    router.handle(play({ ...audioCue, outputDeviceId: 'dev-cue' }, 'b'))
    const [a, b] = win(AUDIO_KEY).sent
    expect(a?.kind === 'play' && a.cue.type === 'audio' && a.cue.outputDeviceId).toBe('dev-show')
    expect(b?.kind === 'play' && b.cue.type === 'audio' && b.cue.outputDeviceId).toBe('dev-cue')
  })

  it('a video cue whose output does not exist, or media that cannot be served, becomes an error after the engine settles', () => {
    router.handle(play(videoCue('nope'), 'x'))
    router.handle(play(createAudioCue({ id: 'm', media: ref('missing.wav') }), 'y'))
    expect(events).toEqual([]) // never synchronously, inside the engine's flush
    clock.advance(0)
    expect(events).toEqual([
      { kind: 'error', instanceId: 'x', message: 'Video output "nope" does not exist' },
      { kind: 'error', instanceId: 'y', message: expect.stringContaining('cannot be played') },
    ])
    expect(win(AUDIO_KEY).sent).toEqual([])
  })

  it('fade-out and stop for unknown or finished instances are dropped', () => {
    router.handle(play(audioCue, 'a'))
    router.onPlayerEvent({ kind: 'ended', instanceId: 'a' }, AUDIO_KEY)
    router.handle({ kind: 'stop', instanceId: 'a' })
    router.handle({ kind: 'stop', instanceId: 'never' })
    expect(win(AUDIO_KEY).kinds()).toEqual(['play:a'])
    expect(router.liveIn(AUDIO_KEY)).toEqual([])
  })

  it('stop-all goes to every window', () => {
    router.handle(play(audioCue, 'a'))
    router.handle({ kind: 'stop-all' })
    for (const w of windows) expect(w.kinds().at(-1)).toBe('stop-all')
    expect(router.liveIn(AUDIO_KEY)).toEqual([])
  })

  it('preload resolves cue ids to each window its own items', () => {
    router.handle({ kind: 'preload', cueIds: ['a1', 'v1', 'unknown'] })
    const a = win(AUDIO_KEY).sent[0]
    const o1 = win(outputKey('o1')).sent[0]
    const o2 = win(outputKey('o2')).sent[0]
    expect(a?.kind === 'preload' && a.items.map((i) => [i.cueId, i.url])).toEqual([['a1', 'cue-media://media/a.wav']])
    expect(o1?.kind === 'preload' && o1.items.map((i) => i.cueId)).toEqual(['v1'])
    expect(o2?.kind === 'preload' && o2.items).toEqual([])
  })
})

describe('media router: player events (item 7)', () => {
  beforeEach(() => {
    router.start()
    readyAll()
    router.handle(play(audioCue, 'a'))
    router.handle(play(videoCue('o1'), 'v'))
  })

  it('forwards an event only from the window its instance was routed to', () => {
    expect(router.onPlayerEvent({ kind: 'started', instanceId: 'a', durationMs: 1_000 }, AUDIO_KEY)).toBe(true)
    expect(router.onPlayerEvent({ kind: 'started', instanceId: 'v', durationMs: 1_000 }, outputKey('o1'))).toBe(true)
    expect(events.map((e) => `${e.kind}:${e.instanceId}`)).toEqual(['started:a', 'started:v'])
  })

  it('drops events from another window, an unknown sender, or for an instance it does not know', () => {
    expect(router.onPlayerEvent({ kind: 'stopped', instanceId: 'a' }, outputKey('o1'))).toBe(false)
    expect(router.onPlayerEvent({ kind: 'error', instanceId: 'v', message: 'x' }, AUDIO_KEY)).toBe(false)
    expect(router.onPlayerEvent({ kind: 'ended', instanceId: 'v' }, outputKey('o2'))).toBe(false)
    expect(router.onPlayerEvent({ kind: 'ended', instanceId: 'a' }, null)).toBe(false)
    expect(router.onPlayerEvent({ kind: 'started', instanceId: 'never-played', durationMs: null }, AUDIO_KEY)).toBe(false)
    expect(events).toEqual([])
    expect(router.liveIn(AUDIO_KEY)).toEqual(['a'])
  })

  it('a terminal event ends routing for the instance: later events for it are dropped', () => {
    expect(router.onPlayerEvent({ kind: 'stopped', instanceId: 'a' }, AUDIO_KEY)).toBe(true)
    expect(router.onPlayerEvent({ kind: 'stopped', instanceId: 'a' }, AUDIO_KEY)).toBe(false)
    expect(router.onPlayerEvent({ kind: 'error', instanceId: 'a', message: 'late' }, AUDIO_KEY)).toBe(false)
    expect(events.map((e) => e.kind)).toEqual(['stopped'])
  })

  it('events for instances the router already failed (window lost) are dropped', () => {
    win(outputKey('o1')).events.gone('was closed')
    clock.advance(0)
    expect(events.map((e) => `${e.kind}:${e.instanceId}`)).toEqual(['error:v'])
    expect(router.onPlayerEvent({ kind: 'stopped', instanceId: 'v' }, outputKey('o1'))).toBe(false)
    expect(events).toHaveLength(1)
  })
})

describe('media router: loading, crashes and recovery', () => {
  it('fails queued cues and recreates a timed-out window even if closing it throws', () => {
    router.start()
    const first = win(AUDIO_KEY)
    vi.spyOn(first, 'close').mockImplementationOnce(() => { throw new Error('destroy failed') })
    router.handle(play(audioCue, 'a'))
    clock.advance(LOAD_TIMEOUT_MS)
    expect(events).toMatchObject([{ kind: 'error', instanceId: 'a' }])
    expect(log.lines.some((line) => line.includes('could not close the timed-out audio window'))).toBe(true)
    clock.advance(RECREATE_BASE_MS)
    expect(win(AUDIO_KEY)).not.toBe(first)
  })

  it.each(['placement', 'load timeout'])('gives a replacement its own hang watchdog after %s', (cause) => {
    router.start()
    const key = outputKey('o1')
    const first = win(key)
    if (cause === 'load timeout') clock.advance(LOAD_TIMEOUT_MS - 50)
    first.events.unresponsive()
    if (cause === 'placement') {
      show = { ...show, videoOutputs: [{ ...show.videoOutputs[0]!, displayId: 2, fullscreen: true }, show.videoOutputs[1]!] }
      router.reconcile()
    } else {
      clock.advance(50 + RECREATE_BASE_MS)
    }
    const replaced = win(key)
    expect(first.closed).toBe(true)
    expect(replaced).not.toBe(first)
    replaced.events.ready()
    replaced.events.unresponsive()
    clock.advance(UNRESPONSIVE_LIMIT_MS)
    expect(replaced.closed).toBe(true)
  })

  it.each([
    { kind: 'stop', instanceId: 'loop' },
    { kind: 'fade-out', instanceId: 'loop', fadeOutMs: 1000, curve: 'linear' },
    { kind: 'stop-all' },
  ] satisfies MediaCommand[])('closes an unreachable player when $kind fails', (command) => {
    router.start()
    readyAll()
    router.handle(play(createAudioCue({ ...audioCue, loop: true }), 'loop'))
    const player = win(AUDIO_KEY)
    vi.spyOn(player, 'send').mockImplementation(() => { throw new Error('IPC failed') })
    router.handle(command)
    clock.advance(0)
    expect(player.closed).toBe(true)
    expect(router.liveIn(AUDIO_KEY)).toEqual([])
    if (command.kind !== 'stop-all') expect(events).toMatchObject([{ kind: 'error', instanceId: 'loop' }])
    clock.advance(RECREATE_BASE_MS)
    expect(win(AUDIO_KEY)).not.toBe(player)
    expect(win(outputKey('o1')).closed).toBe(false)
  })

  it('item 8: a window unresponsive past the limit fails its cues and is recreated like a crash', () => {
    router.start()
    readyAll()
    router.handle(play(audioCue, 'a'))
    const first = win(AUDIO_KEY)
    first.events.unresponsive()
    clock.advance(UNRESPONSIVE_LIMIT_MS - 1)
    expect(events).toEqual([])
    clock.advance(1)
    clock.advance(0)
    expect(events).toEqual([{ kind: 'error', instanceId: 'a', message: `The audio window stopped responding for ${UNRESPONSIVE_LIMIT_MS / 1000} s` }])
    expect(first.closed).toBe(true)
    clock.advance(RECREATE_BASE_MS)
    expect(win(AUDIO_KEY)).not.toBe(first)
  })

  it('item 8: a window that recovers in time is left alone', () => {
    router.start()
    readyAll()
    router.handle(play(audioCue, 'a'))
    win(AUDIO_KEY).events.unresponsive()
    clock.advance(2_000)
    win(AUDIO_KEY).events.responsive()
    clock.advance(10_000)
    expect(events).toEqual([])
    expect(win(AUDIO_KEY).closed).toBe(false)
  })

  it('queues commands until the window has loaded, then delivers them in order with lateByMs grown by the wait', () => {
    router.start()
    router.handle({ kind: 'preload', cueIds: ['a1'] })
    router.handle(play(audioCue, 'a', { lateByMs: 10 }))
    router.handle({ kind: 'fade-out', instanceId: 'a', fadeOutMs: 50, curve: 'linear' })
    clock.advance(120)
    expect(win(AUDIO_KEY).sent).toEqual([])
    win(AUDIO_KEY).events.ready()
    expect(win(AUDIO_KEY).kinds()).toEqual(['preload', 'play:a', 'fade-out:a'])
    const p = win(AUDIO_KEY).sent[1]
    expect(p?.kind === 'play' && p.lateByMs).toBe(130)
  })

  it.each([false, true])('a Stop cancels a queued play when the queue is full (windows started: %s)', (started) => {
    if (started) router.start()
    for (let index = 0; index < MAX_QUEUE; index++) router.handle(play(audioCue, String(index)))
    router.handle({ kind: 'stop', instanceId: '0' })
    clock.advance(0)
    router.start()
    win(AUDIO_KEY).events.ready()
    expect(win(AUDIO_KEY).kinds()).toEqual(Array.from({ length: MAX_QUEUE - 1 }, (_, index) => `play:${index + 1}`))
    expect(events).toEqual([{ kind: 'stopped', instanceId: '0' }])
  })

  it('commands that arrive before the windows are opened are replayed when they open', () => {
    router.handle(play(audioCue, 'early', { lateByMs: 0 }))
    clock.advance(40)
    router.start()
    clock.advance(10)
    win(AUDIO_KEY).events.ready()
    const p = win(AUDIO_KEY).sent.find((c) => c.kind === 'play')
    expect(p?.kind === 'play' && [p.instanceId, p.lateByMs]).toEqual(['early', 50])
    expect(events).toEqual([])
  })

  it('a window that is closed or crashes reports an error for each live instance and is recreated with backoff', () => {
    router.start()
    readyAll()
    router.handle(play(videoCue('o1'), 'v'))
    router.handle(play(videoCue('o1', 'v2'), 'w'))
    const first = win(outputKey('o1'))
    first.events.gone('was closed')
    clock.advance(0)
    expect(events.map((e) => e.kind === 'error' && [e.instanceId, e.message])).toEqual([
      ['v', 'The output "Main" was closed'],
      ['w', 'The output "Main" was closed'],
    ])
    expect(first.closed).toBe(true)
    expect(windows.filter((w) => w.spec.key === outputKey('o1'))).toHaveLength(1)
    clock.advance(RECREATE_BASE_MS)
    const second = win(outputKey('o1'))
    expect(second).not.toBe(first)
    second.events.ready()
    router.handle(play(videoCue('o1'), 'v3'))
    expect(second.kinds()).toEqual(['play:v3'])
    // A window that keeps dying backs off: 200, 400, 800 ms ...
    second.events.gone('crashed (oom)')
    clock.advance(RECREATE_BASE_MS)
    expect(win(outputKey('o1'))).toBeUndefined()
    clock.advance(RECREATE_BASE_MS)
    expect(win(outputKey('o1'))).toBeDefined()
    // ... and its late events are ignored.
    first.events.ready()
    second.events.gone('was closed')
    expect(windows.filter((w) => w.spec.key === outputKey('o1') && !w.closed)).toHaveLength(1)
  })

  it('a page reload loses what it was playing; the window becomes ready again in place', () => {
    router.start()
    readyAll()
    router.handle(play(audioCue, 'a'))
    win(AUDIO_KEY).events.lost('page reloaded')
    clock.advance(0)
    expect(events).toEqual([{ kind: 'error', instanceId: 'a', message: 'The audio window reloaded (page reloaded)' }])
    router.handle(play(audioCue, 'b'))
    expect(win(AUDIO_KEY).kinds()).toEqual(['play:a'])
    win(AUDIO_KEY).events.ready()
    expect(win(AUDIO_KEY).kinds()).toEqual(['play:a', 'play:b'])
  })

  it('a window that never loads is treated as dead: queued plays fail and it is recreated', () => {
    router.start()
    router.handle(play(audioCue, 'a'))
    const first = win(AUDIO_KEY)
    clock.advance(LOAD_TIMEOUT_MS)
    expect(first.closed).toBe(true)
    expect(events).toEqual([{ kind: 'error', instanceId: 'a', message: 'The audio window did not load' }])
    clock.advance(RECREATE_BASE_MS)
    expect(win(AUDIO_KEY)).not.toBe(first)
  })
})

describe('media router: probing', () => {
  it('sends a probe to the audio window (once it is ready) and resolves with its answer', async () => {
    router.start()
    const pending = router.probe('cue-media://media/x', 'video')
    expect(win(AUDIO_KEY).probes).toEqual([])
    win(AUDIO_KEY).events.ready()
    const req = win(AUDIO_KEY).probes[0]
    expect(req).toMatchObject({ url: 'cue-media://media/x', kind: 'video' })
    router.onProbeResult({ requestId: req!.requestId, durationMs: 1234, width: 640, height: 360, error: null })
    await expect(pending).resolves.toEqual({ durationMs: 1234, width: 640, height: 360, error: null })
    // a stale or duplicate answer is ignored
    router.onProbeResult({ requestId: req!.requestId, durationMs: 1, width: null, height: null, error: null })
  })

  it('a probe asked for before the media windows are even opened is queued, not dropped (the pick-at-launch bug)', async () => {
    const pending = router.probe('cue-media://media/x', 'audio') // before start(): no audio window yet
    clock.advance(500)
    router.start()
    clock.advance(500)
    win(AUDIO_KEY).events.ready()
    const req = win(AUDIO_KEY).probes[0]
    expect(req).toBeDefined()
    router.onProbeResult({ requestId: req!.requestId, durationMs: 3007, width: null, height: null, error: null })
    await expect(pending).resolves.toMatchObject({ durationMs: 3007, error: null })
  })

  it('a probe sent to an audio window that then dies is sent again to its replacement (the pick-after-recreate bug)', async () => {
    router.start()
    readyAll()
    const pending = router.probe('cue-media://media/x', 'audio')
    const first = win(AUDIO_KEY)
    expect(first.probes).toHaveLength(1)
    first.events.gone('was closed') // the answer never comes
    clock.advance(RECREATE_BASE_MS)
    const second = win(AUDIO_KEY)
    expect(second).not.toBe(first)
    expect(second.probes).toHaveLength(0) // not before it is ready
    second.events.ready()
    expect(second.probes).toHaveLength(1)
    router.onProbeResult({ requestId: second.probes[0]!.requestId, durationMs: 3007, width: null, height: null, error: null })
    await expect(pending).resolves.toMatchObject({ durationMs: 3007 })
  })

  it('times out to nulls after one retry, bounded', async () => {
    router.start()
    readyAll()
    const pending = router.probe('cue-media://media/x', 'audio')
    clock.advance(PROBE_ATTEMPT_MS)
    expect(win(AUDIO_KEY).probes).toHaveLength(2) // retried with a fresh request id
    expect(win(AUDIO_KEY).probes[1]!.requestId).not.toBe(win(AUDIO_KEY).probes[0]!.requestId)
    clock.advance(PROBE_ATTEMPT_MS)
    await expect(pending).resolves.toMatchObject({ durationMs: null, width: null, height: null, error: expect.stringContaining('timed out') })
    expect(clock.pending()).toBe(0)
  })
})
