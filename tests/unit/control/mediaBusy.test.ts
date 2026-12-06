// Media actions that wait on main (media.pick, media.reprobe: up to 16 s for a slow file) show their
// control busy, ignore a second press of that control until the first settles, and block nothing
// else. "Read length again" adopts a re-read ref as one undo step, or says why it still failed.

import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ShowStore } from '../../../src/main/show'
import * as E from '../../../src/renderer/control/model/edits'
import { Controller } from '../../../src/renderer/control/state/controller'
import type { EngineStatus } from '../../../src/shared/engine'
import type { CueApi, ReprobeResult, ShowState } from '../../../src/shared/ipc'
import { parseShowJson } from '../../../src/shared/load'
import { findProblems } from '../../../src/shared/problems'
import { isMediaCue, type MediaRef, type Show } from '../../../src/shared/schema'

const demo = (): Show => parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))
const stateOf = (show: Show): ShowState => ({ show, filePath: '/shows/demo.cueshow', dirty: false, problems: findProblems(show) })
const UNKNOWN: MediaRef = { path: 'media/tone.ogg', kind: 'audio', durationMs: null, width: null, height: null }
/** The demo with House music's length unknown, as a file probed before the probe fix would be. */
const withUnknownLength = (): Show => E.updateCue(demo(), 'cue-house-music', (c) => (c.type === 'light' ? c : { ...c, media: UNKNOWN }))

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

function setup(show: Show) {
  const store = new ShowStore(show)
  const calls: Array<{ channel: string; payload: unknown }> = []
  const pending: Record<string, Array<(v: unknown) => void>> = {}
  const status: EngineStatus = { playhead: { sceneId: 'scene-preshow', cueId: 'cue-house-music' }, instances: [], lightMaster: 1, blackout: false, errors: [] }
  const api = {
    platform: 'linux',
    send: () => undefined,
    on: () => () => undefined,
    invoke: vi.fn((channel: string, payload?: unknown) => {
      calls.push({ channel, payload })
      if (channel === 'show.replace') return Promise.resolve(store.replace(payload as Show))
      if (channel === 'transport.status') return Promise.resolve(status)
      if (channel === 'show.mapMediaPaths') {
        const { paths, from, to } = payload as { paths: string[]; from: string | null; to: string }
        return Promise.resolve(Object.fromEntries(paths.map((path) => {
          const abs = posix.isAbsolute(path) ? path : posix.resolve(posix.dirname(from ?? '/shows/demo.cueshow'), path)
          const relative = posix.relative(posix.dirname(to), abs)
          return [path, relative.startsWith('..') ? abs : relative]
        })))
      }
      if (channel === 'media.check') return Promise.resolve({ missing: [] })
      if (channel === 'media.pick' || channel === 'media.reprobe') {
        const d = deferred<unknown>()
        ;(pending[channel] ??= []).push(d.resolve)
        return d.promise
      }
      return Promise.resolve(undefined)
    }),
  } as unknown as CueApi
  const c = new Controller(api, stateOf(store.current()))
  c.connect()
  const answer = (channel: 'media.pick' | 'media.reprobe', value: unknown) => {
    const next = pending[channel]?.shift()
    if (!next) throw new Error(`no ${channel} waiting`)
    next(value)
  }
  const count = (channel: string) => calls.filter((x) => x.channel === channel).length
  const media = () => {
    const q = c.session.show.scenes.flatMap((s) => s.cues).find((x) => x.id === 'cue-house-music')
    return q && isMediaCue(q) ? q.media : null
  }
  return { c, store, answer, count, media, waiting: (ch: string) => pending[ch]?.length ?? 0 }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('a media action in flight', () => {
  it('shows its control busy, ignores a second press, and leaves GO working', async () => {
    const t = setup(withUnknownLength())
    await vi.waitFor(() => expect(t.c.status.get().status).not.toBeNull())
    const first = t.c.replaceMedia('cue-house-music', 'audio')
    await vi.waitFor(() => expect(t.waiting('media.pick')).toBe(1))
    expect(t.c.mediaBusy('cue:cue-house-music')).toBe(true)
    // A second press of the same control (and "Read length again", the same cue's file) is ignored.
    await t.c.replaceMedia('cue-house-music', 'audio')
    await t.c.reprobeMedia('cue-house-music')
    expect(t.count('media.pick')).toBe(1)
    expect(t.count('media.reprobe')).toBe(0)
    // Everything else goes on: GO, and the add buttons are a different control.
    await t.c.go()
    expect(t.count('transport.go')).toBe(1)
    expect(t.c.mediaBusy('add')).toBe(false)

    t.answer('media.pick', { path: '/shows/media/other.ogg', kind: 'audio', durationMs: 4000, width: null, height: null })
    await first
    expect(t.c.mediaBusy('cue:cue-house-music')).toBe(false)
    expect(t.media()?.path).toBe('media/other.ogg')
    // Settled: the control works again.
    void t.c.replaceMedia('cue-house-music', 'audio')
    await vi.waitFor(() => expect(t.count('media.pick')).toBe(2))
  })

  it('keeps the chosen file when Save As moves the show during the pick', async () => {
    const t = setup(demo())
    const replace = t.c.replaceMedia('cue-house-music', 'audio')
    await vi.waitFor(() => expect(t.waiting('media.pick')).toBe(1))
    t.c.session.onShowChanged({
      ...stateOf(t.c.session.show),
      filePath: '/elsewhere/demo.cueshow',
      cause: 'saveAs',
      moved: { from: '/shows/demo.cueshow', to: '/elsewhere/demo.cueshow' },
    })
    t.answer('media.pick', { ...UNKNOWN, path: '/shows/media/other.ogg', durationMs: 4_000 })
    await replace
    expect(t.count('show.mapMediaPaths')).toBe(2)
    expect(t.media()?.path).toBe('/shows/media/other.ogg')
  })

  it.each([false, true])('adds no cue when Save As blocks the picker (after mapping: %s)', async (afterMapping) => {
    const t = setup(demo())
    const settled = vi.spyOn(t.c.session, 'settled').mockResolvedValue(false)
    if (afterMapping) settled.mockResolvedValueOnce(true)
    const before = t.c.session.show
    t.c.addCue('audio')
    await vi.waitFor(() => expect(t.waiting('media.pick')).toBe(1))
    t.answer('media.pick', { ...UNKNOWN, path: '/shows/media/other.ogg', durationMs: 4_000 })
    await vi.waitFor(() => expect(t.c.mediaBusy('add')).toBe(false))
    expect(t.count('show.mapMediaPaths')).toBe(afterMapping ? 1 : 0)
    expect(t.c.session.show).toBe(before)
  })

  it('adding a cue with a file: one picker at a time from the add buttons; a light cue still adds', async () => {
    const t = setup(demo())
    t.c.selectScene('scene-preshow')
    t.c.addCue('audio')
    await vi.waitFor(() => expect(t.waiting('media.pick')).toBe(1))
    expect(t.c.mediaBusy('add')).toBe(true)
    t.c.addCue('video')
    await settle()
    expect(t.count('media.pick')).toBe(1)
    const before = t.c.session.show.scenes.find((s) => s.id === 'scene-preshow')?.cues.length ?? 0
    t.c.addCue('light')
    expect(t.c.session.show.scenes.find((s) => s.id === 'scene-preshow')?.cues.length).toBe(before + 1)
    t.answer('media.pick', null) // cancelled
    await vi.waitFor(() => expect(t.c.mediaBusy('add')).toBe(false))
  })
})

describe('Read length again (media.reprobe)', () => {
  it('adopts a ref that now has its length, as one undo step', async () => {
    const t = setup(withUnknownLength())
    const done = t.c.reprobeMedia('cue-house-music')
    await vi.waitFor(() => expect(t.waiting('media.reprobe')).toBe(1))
    expect(t.c.mediaBusy('cue:cue-house-music')).toBe(true)
    t.answer('media.reprobe', { ok: true, ref: { ...UNKNOWN, durationMs: 3010 }, error: null } satisfies ReprobeResult)
    await done
    expect(t.media()?.durationMs).toBe(3010)
    expect(t.c.ui.get().mediaReadErrors).toEqual({})
    t.c.undo()
    expect(t.media()).toEqual(UNKNOWN)
    t.c.redo()
    expect(t.media()?.durationMs).toBe(3010)
  })

  it('still unknown: no edit, and the reason is kept for the inspector', async () => {
    const t = setup(withUnknownLength())
    const done = t.c.reprobeMedia('cue-house-music')
    await vi.waitFor(() => expect(t.waiting('media.reprobe')).toBe(1))
    t.answer('media.reprobe', { ok: true, ref: UNKNOWN, error: 'Timed out reading the file' } satisfies ReprobeResult)
    await done
    expect(t.media()).toEqual(UNKNOWN)
    expect(t.c.session.store.get().canUndo).toBe(false)
    expect(t.c.ui.get().mediaReadErrors['cue-house-music']).toEqual({ path: 'media/tone.ogg', error: 'Timed out reading the file' })
  })

  it('a refusal from main (no file in the loaded show, untitled show) is shown, not thrown', async () => {
    const t = setup(withUnknownLength())
    const done = t.c.reprobeMedia('cue-house-music')
    await vi.waitFor(() => expect(t.waiting('media.reprobe')).toBe(1))
    t.answer('media.reprobe', { ok: false, error: 'Save the show first: its media path is relative to the show file' } satisfies ReprobeResult)
    await done
    expect(t.c.ui.get().mediaReadErrors['cue-house-music']?.error).toMatch(/Save the show first/)
  })

  it('an answer for a file the cue no longer has is dropped', async () => {
    const t = setup(withUnknownLength())
    const done = t.c.reprobeMedia('cue-house-music')
    await vi.waitFor(() => expect(t.waiting('media.reprobe')).toBe(1))
    t.c.setMedia('cue-house-music', { path: 'media/other.ogg', kind: 'audio', durationMs: 5000, width: null, height: null })
    t.answer('media.reprobe', { ok: true, ref: { ...UNKNOWN, durationMs: 3010 }, error: null } satisfies ReprobeResult)
    await done
    expect(t.media()?.path).toBe('media/other.ogg')
    expect(t.media()?.durationMs).toBe(5000)
  })

  it('discards a probe result after reopening the same show', async () => {
    const t = setup(withUnknownLength())
    const done = t.c.reprobeMedia('cue-house-music')
    await vi.waitFor(() => expect(t.waiting('media.reprobe')).toBe(1))
    t.c.session.onShowChanged({ ...stateOf(withUnknownLength()), cause: 'open' })
    t.answer('media.reprobe', { ok: true, ref: { ...UNKNOWN, durationMs: 3010 }, error: null } satisfies ReprobeResult)
    await done
    expect(t.media()).toEqual(UNKNOWN)
    expect(t.c.mediaBusy('cue:cue-house-music')).toBe(false)
  })
})

describe('cutting while media paths settle', () => {
  it.each(['same show', 'reopened show'])('cuts only the original selection in the %s', async (scenario) => {
    const { c } = setup(demo())
    await vi.waitFor(() => expect(c.status.get().status).not.toBeNull())
    const rebase = deferred<boolean>()
    vi.spyOn(c.session, 'settled').mockReturnValue(rebase.promise)
    c.selectScene('scene-preshow')
    c.select('cue-house-music')
    const cutting = c.copySelection(true)
    if (scenario === 'reopened show') c.session.onShowChanged({ ...stateOf(demo()), cause: 'open' })
    c.select('cue-preshow-wash')
    rebase.resolve(true)
    await cutting
    expect(E.findCue(c.session.show, 'cue-preshow-wash')).not.toBeNull()
    expect(c.selectedIds()).toEqual(['cue-preshow-wash'])
    if (scenario === 'same show') {
      expect(E.findCue(c.session.show, 'cue-house-music')).toBeNull()
      await c.paste()
      expect(c.session.show.scenes[0]?.cues.some((cue) => cue.name === 'House music')).toBe(true)
    } else {
      expect(E.findCue(c.session.show, 'cue-house-music')).not.toBeNull()
    }
  })
})

describe('pasting while media paths settle', () => {
  it.each(['copy', 'cut'])('keeps the original paste position after a pending %s', async (action) => {
    const { c } = setup(demo())
    await vi.waitFor(() => expect(c.status.get().status).not.toBeNull())
    c.select('cue-preshow-wash')
    const rebase = deferred<boolean>()
    vi.spyOn(c.session, 'settled').mockReturnValue(rebase.promise)

    const cut = action === 'cut'
    const copying = c.copySelection(cut)
    const pasting = c.paste()
    c.select('cue-logo')
    rebase.resolve(true)
    await Promise.all([copying, pasting])

    const names = c.scene?.cues.map((cue) => cue.name)
    expect(names).toEqual(cut ? ['House music', 'Pre-show wash', 'Logo'] : ['House music', 'Pre-show wash', 'Pre-show wash', 'Logo'])
    expect(E.findCue(c.session.show, 'cue-preshow-wash') !== null).toBe(!cut)
  })

  it('cancels Paste when the visible scene changes during the wait', async () => {
    const { c } = setup(demo())
    await vi.waitFor(() => expect(c.status.get().status).not.toBeNull())
    c.select('cue-house-music')
    await c.copySelection()

    const before = c.session.show
    const rebase = deferred<boolean>()
    vi.spyOn(c.session, 'settled').mockReturnValue(rebase.promise)
    const pasting = c.paste()
    c.selectScene('scene-act1')
    rebase.resolve(true)
    await pasting

    expect(c.session.show).toEqual(before)
  })

  it.each([false, true])('pastes the pending copy with an existing clipboard: %s', async (hasClipboard) => {
    const { c } = setup(demo())
    await vi.waitFor(() => expect(c.status.get().status).not.toBeNull())
    c.selectScene('scene-preshow')
    if (hasClipboard) {
      c.select('cue-preshow-wash')
      await c.copySelection()
    }
    const rebase = deferred<boolean>()
    vi.spyOn(c.session, 'settled').mockReturnValue(rebase.promise)
    c.select('cue-house-music')
    const copying = c.copySelection()
    const pasting = c.paste()
    rebase.resolve(true)
    await Promise.all([copying, pasting])

    const cues = c.session.show.scenes[0]?.cues ?? []
    expect(cues.filter((cue) => cue.name === 'House music')).toHaveLength(2)
    expect(cues.filter((cue) => cue.id === 'cue-preshow-wash')).toHaveLength(1)
    expect(cues).toHaveLength(4)
  })
})
