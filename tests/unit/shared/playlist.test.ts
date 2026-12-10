// Playlist cues in the show model (DESIGN.md 3): defaults, load and save, problems, track order.
import { describe, expect, it } from 'vitest'
import { createPlaylistCue, createShow } from '../../../src/shared/defaults'
import { parseShow, serializeShow } from '../../../src/shared/load'
import { compareTrackNames, crossfadeBetween, effectiveCrossfadeMs, msUntilNextTrack, shuffledOrder, TrackSequence } from '../../../src/shared/playlist'
import { findProblems } from '../../../src/shared/problems'
import { cuePath, withCuePath, type PlaylistCue, type Show } from '../../../src/shared/schema'

/** A small seeded generator (mulberry32), so shuffles are repeatable. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

function showWith(...cues: PlaylistCue[]): Show {
  const show = createShow('Playlists')
  show.scenes[0]!.cues.push(...cues)
  return show
}

describe('playlist cue model', () => {
  it('a new playlist cue has the documented defaults', () => {
    const p = createPlaylistCue()
    expect(p).toMatchObject({ type: 'playlist', name: 'Playlist', folder: null, order: 'shuffle', loop: true, crossfadeMs: 3_000, volumeDb: 0, outputDeviceId: null, release: { on: 'next-go' } })
    expect([p.timing.fadeInMs, p.timing.fadeOutMs, p.timing.fadeOutCurve, p.timing.durationMs]).toEqual([0, 3_000, 's-curve', null])
  })

  it('save and load keep every field', () => {
    const p = createPlaylistCue({ folder: 'music/pre-show', order: 'name', loop: false, crossfadeMs: 1_500, volumeDb: -6, outputDeviceId: 'dev-1' })
    const show = showWith(p)
    const back = parseShow(JSON.parse(serializeShow(show)))
    expect(back).toEqual(show)
    expect(back.scenes[0]!.cues[0]).toEqual(p)
  })

  it('a hand-written playlist cue with only the basics loads with defaults; numbers are clamped', () => {
    const raw = JSON.parse(serializeShow(createShow('x'))) as { scenes: Array<{ cues: unknown[] }> }
    raw.scenes[0]!.cues.push(
      { id: 'p1', type: 'playlist', start: { trigger: 'go' }, timing: {}, release: { on: 'next-go' } },
      { id: 'p2', type: 'playlist', start: { trigger: 'go' }, timing: {}, release: { on: 'none' }, folder: '/m', crossfadeMs: 999_999, volumeDb: -500 },
    )
    const show = parseShow(raw)
    expect(show.scenes[0]!.cues[0]).toMatchObject({ type: 'playlist', folder: null, order: 'shuffle', loop: true, crossfadeMs: 3_000, volumeDb: 0, outputDeviceId: null })
    expect(show.scenes[0]!.cues[1]).toMatchObject({ folder: '/m', crossfadeMs: 60_000, volumeDb: -60 })
  })

  it('an unknown order is refused like any bad field', () => {
    const raw = JSON.parse(serializeShow(createShow('x'))) as { scenes: Array<{ cues: unknown[] }> }
    raw.scenes[0]!.cues.push({ id: 'p', type: 'playlist', start: { trigger: 'go' }, timing: {}, release: { on: 'none' }, order: 'random' })
    expect(() => parseShow(raw)).toThrow()
  })

  it('cuePath / withCuePath treat the folder like a media path', () => {
    const p = createPlaylistCue({ folder: 'music' })
    expect(cuePath(p)).toBe('music')
    expect(withCuePath(p, '/abs/music')).toMatchObject({ folder: '/abs/music' })
    const none = createPlaylistCue()
    expect(cuePath(none)).toBeNull()
    expect(withCuePath(none, '/x')).toBe(none)
  })
})

describe('playlist problems', () => {
  it('no folder chosen is an error, whatever main knows', () => {
    const p = createPlaylistCue({ id: 'p' })
    expect(findProblems(showWith(p))).toEqual([expect.objectContaining({ cueId: 'p', severity: 'error', message: 'No folder chosen.' })])
  })

  it('a missing folder and a folder with no audio files are errors once main has listed them', () => {
    const a = createPlaylistCue({ id: 'a', folder: 'gone' })
    const b = createPlaylistCue({ id: 'b', folder: 'empty' })
    const c = createPlaylistCue({ id: 'c', folder: 'music' })
    const show = showWith(a, b, c)
    // Main's copy (no listings): nothing to say about folders it has not read.
    expect(findProblems(show)).toEqual([])
    const problems = findProblems(show, { playlists: { a: { error: 'Folder not found' }, b: { tracks: 0 }, c: { tracks: 12 } } })
    expect(problems.map((p) => [p.cueId, p.severity, p.message])).toEqual([
      ['a', 'error', 'Folder not found.'],
      ['b', 'error', 'The folder has no audio files to play.'],
    ])
  })
})

describe('track order', () => {
  it('name order is natural: 2 before 10, case ignored', () => {
    const names = ['10 Finale.mp3', '2 Song.mp3', 'b.wav', 'A.flac', '1 Intro.mp3']
    expect([...names].sort(compareTrackNames)).toEqual(['1 Intro.mp3', '2 Song.mp3', '10 Finale.mp3', 'A.flac', 'b.wav'])
  })

  it('shuffle with an injected random source is a deterministic permutation', () => {
    const a = shuffledOrder(10, seeded(42))
    const b = shuffledOrder(10, seeded(42))
    expect(a).toEqual(b)
    expect([...a].sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(shuffledOrder(10, seeded(7))).not.toEqual(a)
  })

  it('name order plays 0..n-1, and again when looping', () => {
    const seq = new TrackSequence(3, 'name', true, seeded(1))
    expect(Array.from({ length: 7 }, () => seq.next())).toEqual([0, 1, 2, 0, 1, 2, 0])
  })

  it('without loop the sequence ends after one pass', () => {
    const seq = new TrackSequence(3, 'shuffle', false, seeded(3))
    const got = [seq.next(), seq.next(), seq.next()]
    expect([...got].sort()).toEqual([0, 1, 2])
    expect(seq.peek()).toBeNull()
    expect(seq.next()).toBeNull()
  })

  it('shuffle never repeats a track before the folder is exhausted, and never plays one twice in a row across a loop', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const n = 2 + (seed % 6)
      const seq = new TrackSequence(n, 'shuffle', true, seeded(seed))
      const played: number[] = []
      for (let i = 0; i < n * 6; i++) {
        const t = seq.next() as number
        seq.started(t) // every track plays (the player says so once it starts)
        played.push(t)
      }
      for (let pass = 0; pass < 6; pass++) {
        expect(new Set(played.slice(pass * n, pass * n + n)).size).toBe(n)
      }
      for (let i = 1; i < played.length; i++) expect(played[i]).not.toBe(played[i - 1])
    }
  })

  it('a track that fails to open does not count as played: the next pass avoids the one that did play last', () => {
    // Two tracks; every draw keeps the natural order [0, 1] unless "avoid first" swaps it.
    const seq = new TrackSequence(2, 'shuffle', true, () => 0.9)
    expect(seq.next()).toBe(0)
    seq.started(0)
    expect(seq.next()).toBe(1) // ...which fails to open: never started
    // Track 0 was the last one heard, so the next pass must not open with it.
    expect(seq.next()).toBe(1)
  })

  it('peek shows the next track without moving (the player preloads exactly that one)', () => {
    const seq = new TrackSequence(4, 'shuffle', true, seeded(9))
    seq.next()
    const next = seq.peek()
    expect(seq.peek()).toBe(next)
    expect(seq.next()).toBe(next)
    expect(seq.positionInPass).toBe(1)
  })

  it('a single track loops on itself (there is nothing else to play)', () => {
    const seq = new TrackSequence(1, 'shuffle', true, seeded(5))
    expect([seq.next(), seq.next(), seq.next()]).toEqual([0, 0, 0])
  })

  it('an empty folder plays nothing', () => {
    expect(new TrackSequence(0, 'name', true, seeded(1)).next()).toBeNull()
  })
})

describe('crossfade timing', () => {
  it('the crossfade is capped at half the outgoing track', () => {
    expect(effectiveCrossfadeMs(3_000, 60_000)).toBe(3_000)
    expect(effectiveCrossfadeMs(3_000, 4_000)).toBe(2_000)
    expect(effectiveCrossfadeMs(3_000, null)).toBe(3_000)
    expect(effectiveCrossfadeMs(-5, 10_000)).toBe(0)
  })

  it('between two tracks the crossfade is capped by what is left of the outgoing one and by half of the incoming one', () => {
    expect(crossfadeBetween(3_000, 50_000, 60_000)).toBe(3_000)
    expect(crossfadeBetween(3_000, 50_000, 2_000)).toBe(1_000) // a 2 s track fades in over 1 s at most
    expect(crossfadeBetween(3_000, 1_500, 60_000)).toBe(1_500) // the outgoing one has 1.5 s left
    expect(crossfadeBetween(3_000, 1_500, 2_000)).toBe(1_000)
    expect(crossfadeBetween(3_000, null, null)).toBe(3_000)
    expect(crossfadeBetween(3_000, 0, 60_000)).toBe(0)
    expect(crossfadeBetween(0, 50_000, 60_000)).toBe(0)
  })

  it('the next track starts crossfadeMs before the end, or a lead before it when back to back', () => {
    expect(msUntilNextTrack(0, 60_000, 3_000)).toBe(57_000)
    expect(msUntilNextTrack(56_000, 60_000, 3_000)).toBe(1_000)
    expect(msUntilNextTrack(59_000, 60_000, 3_000)).toBe(0)
    expect(msUntilNextTrack(0, 60_000, 0, 40)).toBe(59_960)
    expect(msUntilNextTrack(0, null, 3_000)).toBeNull()
  })
})
