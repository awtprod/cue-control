// The audio window's probe of one file, with a fake media element: header lengths, lengths only
// known from the end of the file (Ogg and friends), errors and the bound.

import { describe, expect, it } from 'vitest'
import { probeTimed, type ProbeElement } from '../../../src/renderer/audio/probe'
import { FakeClock } from './fakes'

class FakeMedia extends EventTarget implements ProbeElement {
  preload = ''
  muted = false
  duration = Number.NaN
  videoWidth = 0
  videoHeight = 0
  seekedTo: number | null = null
  released = false
  private _src = ''
  constructor(private readonly onSrc: (el: FakeMedia) => void) {
    super()
  }
  get src() {
    return this._src
  }
  set src(v: string) {
    this._src = v
    this.onSrc(this)
  }
  get currentTime() {
    return this.seekedTo ?? 0
  }
  set currentTime(v: number) {
    this.seekedTo = v
    this.onSeek?.(this)
  }
  onSeek: ((el: FakeMedia) => void) | null = null
  removeAttribute() {
    this.released = true
  }
  load() {}
  fire(type: string) {
    this.dispatchEvent(new Event(type))
  }
}

function run(setup: (el: FakeMedia) => void, onSeek: ((el: FakeMedia) => void) | null = null, clock = new FakeClock()) {
  let made: FakeMedia | null = null
  const p = probeTimed('cue-media://media/x', 'audio', {
    createElement: () => {
      made = new FakeMedia(setup)
      made.onSeek = onSeek
      return made
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    timeoutMs: 7_000,
  })
  return { p, el: () => made as unknown as FakeMedia, clock }
}

describe('probing one file', () => {
  it('reads a length the header carries at loadedmetadata (no seek)', async () => {
    const r = run((el) => {
      el.duration = 2.0
      el.videoWidth = 160
      el.videoHeight = 90
      el.fire('loadedmetadata')
    })
    await expect(r.p).resolves.toEqual({ durationMs: 2000, width: 160, height: 90, error: null })
    expect(r.el().seekedTo).toBeNull()
    expect(r.el().released).toBe(true)
  })

  it('a length not in the header (Infinity at loadedmetadata) is read by seeking past the end', async () => {
    const r = run(
      (el) => {
        el.duration = Infinity
        el.fire('loadedmetadata')
      },
      (el) => {
        el.duration = 3.0065 // known once the end has been read
        el.fire('durationchange')
      },
    )
    await expect(r.p).resolves.toEqual({ durationMs: 3007, width: null, height: null, error: null })
    expect(r.el().seekedTo).toBeGreaterThan(1e100)
  })

  it('NaN at loadedmetadata, length arriving only with the seek: still read', async () => {
    const r = run(
      (el) => el.fire('loadedmetadata'),
      (el) => {
        el.duration = 6.007
        el.fire('seeked')
      },
    )
    await expect(r.p).resolves.toMatchObject({ durationMs: 6007, error: null })
  })

  it('never guesses: a length that stays unknown after the seek is null, with the reason', async () => {
    const r = run(
      (el) => {
        el.duration = Infinity
        el.fire('loadedmetadata')
      },
      (el) => el.fire('seeked'),
    )
    await expect(r.p).resolves.toMatchObject({ durationMs: null, error: 'the file does not say how long it is' })
  })

  it('a zero length is not a length', async () => {
    const r = run(
      (el) => {
        el.duration = 0
        el.fire('loadedmetadata')
      },
      (el) => el.fire('seeked'),
    )
    await expect(r.p).resolves.toMatchObject({ durationMs: null })
  })

  it('an unreadable file is an error; a silent one times out (bounded) and is released', async () => {
    const bad = run((el) => el.fire('error'))
    await expect(bad.p).resolves.toMatchObject({ durationMs: null, error: 'not a playable audio file' })
    const silent = run(() => undefined)
    silent.clock.advance(7_000)
    await expect(silent.p).resolves.toMatchObject({ durationMs: null, error: 'timed out' })
    expect(silent.el().released).toBe(true)
    expect(silent.clock.pending()).toBe(0)
  })
})
