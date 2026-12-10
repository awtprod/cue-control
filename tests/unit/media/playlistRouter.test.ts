// The media router and playlist cues: the folder is listed in main before the play goes out.
import { beforeEach, describe, expect, it } from 'vitest'
import { createPlaylistCue, createShow } from '../../../src/shared/defaults'
import type { MediaCommand, MediaEvent } from '../../../src/shared/engine'
import type { RendererMediaCommand } from '../../../src/shared/ipc'
import type { PlaylistTrack } from '../../../src/shared/playlist'
import type { PlaylistCue, Show } from '../../../src/shared/schema'
import { AUDIO_KEY, MediaRouter } from '../../../src/main/media/router'
import { FakeClock, FakeWindow, silentLogger } from './fakes'

type Listing = { ok: true; tracks: PlaylistTrack[] } | { ok: false; error: string }

let show: Show
let clock: FakeClock
let windows: FakeWindow[]
let events: MediaEvent[]
let router: MediaRouter
let pending: Array<{ folder: string; resolve: (r: Listing) => void }>

const cue = createPlaylistCue({ id: 'p1', folder: 'music' })
const play = (c: PlaylistCue, instanceId: string, lateByMs = 0): MediaCommand => ({ kind: 'play', instanceId, cue: c, fadeInMs: 0, fadeInCurve: 'linear', lateByMs, replaces: [] })
const tracks: PlaylistTrack[] = [
  { name: 'a.mp3', url: 'cue-media://media/a' },
  { name: 'b.mp3', url: 'cue-media://media/b' },
]
const audioWin = () => windows.find((w) => w.spec.key === AUDIO_KEY && !w.closed) as FakeWindow
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

beforeEach(() => {
  show = createShow()
  show.settings.audioOutputDeviceId = 'show-device'
  show.scenes[0]!.cues.push(cue)
  clock = new FakeClock()
  windows = []
  events = []
  pending = []
  router = new MediaRouter({
    createWindow: (spec, ev) => {
      const w = new FakeWindow(spec, ev)
      windows.push(w)
      return w
    },
    displays: () => [],
    show: () => show,
    urlFor: () => null,
    playlistTracks: (folder) => new Promise<Listing>((resolve) => pending.push({ folder, resolve })),
    emit: (e) => events.push(e),
    log: silentLogger(),
    clock,
  })
  router.start()
  for (const w of windows) w.events.ready()
})

describe('media router: playlists', () => {
  it('lists the folder, then sends the play with the tracks and the show device; a slow listing does not count as late', async () => {
    router.handle(play(cue, 'i1', 10))
    expect(pending.map((p) => p.folder)).toEqual(['music'])
    expect(audioWin().sent).toEqual([])
    // A folder that takes 2 s to list: the playlist never seeks, so the wait must not make it
    // "late" (that would shorten its fade-in, DESIGN.md 4.8).
    clock.advance(2_000)
    pending[0]!.resolve({ ok: true, tracks })
    await flush()
    const sent = audioWin().sent[0] as Extract<RendererMediaCommand, { kind: 'play' }>
    expect(sent).toMatchObject({ kind: 'play', instanceId: 'i1', url: null, tracks, lateByMs: 10 })
    expect(sent.cue).toMatchObject({ type: 'playlist', outputDeviceId: 'show-device' })
    // Events from the audio window reach the engine; a skip is routed there.
    expect(router.onPlayerEvent({ kind: 'track', instanceId: 'i1', index: 0, count: 2, name: 'a.mp3' }, AUDIO_KEY)).toBe(true)
    router.handle({ kind: 'skip', instanceId: 'i1' })
    expect(audioWin().kinds()).toEqual(['play:i1', 'skip:i1'])
  })

  it('a stop or fade-out while the folder is being read ends it at once and the play never goes out', async () => {
    router.handle(play(cue, 'i1'))
    router.handle({ kind: 'skip', instanceId: 'i1' }) // moot: nothing plays yet
    router.handle({ kind: 'fade-out', instanceId: 'i1', fadeOutMs: 1_000, curve: 'linear' })
    clock.advance(1)
    expect(events).toEqual([{ kind: 'stopped', instanceId: 'i1' }])
    pending[0]!.resolve({ ok: true, tracks })
    await flush()
    expect(audioWin().sent).toEqual([])
  })

  it('a folder that cannot be read, or holds no audio, fails the cue', async () => {
    router.handle(play(cue, 'i1'))
    router.handle(play(cue, 'i2'))
    pending[0]!.resolve({ ok: false, error: 'Folder not found' })
    pending[1]!.resolve({ ok: true, tracks: [] })
    await flush()
    clock.advance(1)
    expect(events).toEqual([
      { kind: 'error', instanceId: 'i1', message: 'Playlist folder: Folder not found' },
      { kind: 'error', instanceId: 'i2', message: 'The playlist folder has no audio files: music' },
    ])
    expect(audioWin().sent).toEqual([])
  })

  it('a playlist with no folder fails without reading anything', () => {
    router.handle(play(createPlaylistCue({ folder: null }), 'i1'))
    clock.advance(1)
    expect(events).toEqual([{ kind: 'error', instanceId: 'i1', message: 'No folder chosen' }])
    expect(pending).toEqual([])
  })

  it('the audio window dying while the folder is read fails the cue once; the late listing is dropped', async () => {
    router.handle(play(cue, 'i1'))
    audioWin().events.gone('crashed (test)')
    clock.advance(1)
    expect(events.map((e) => e.kind)).toEqual(['error'])
    pending[0]!.resolve({ ok: true, tracks })
    await flush()
    expect(windows.flatMap((w) => w.sent)).toEqual([])
  })
})
