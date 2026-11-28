import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as E from '../../../src/renderer/control/model/edits'
import { REPLACE_DEBOUNCE_MS, ShowSession, stableJson } from '../../../src/renderer/control/state/session'
import { createShow } from '../../../src/shared/defaults'
import type { ReplaceResult, ShowState } from '../../../src/shared/ipc'
import { parseShowJson } from '../../../src/shared/load'
import { findProblems } from '../../../src/shared/problems'
import type { Show } from '../../../src/shared/schema'

const demo = (): Show => parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))
const state = (show: Show, filePath: string | null = '/shows/demo.cueshow', dirty = false): ShowState => ({ show, filePath, dirty, problems: findProblems(show) })

function setup(result: (show: Show) => ReplaceResult | Promise<ReplaceResult> = () => ({ ok: true })) {
  const sent: Show[] = []
  const replace = vi.fn(async (show: Show) => {
    sent.push(show)
    return result(show)
  })
  const session = new ShowSession(state(demo()), { replace })
  return { session, sent, replace }
}

const rename = (name: string) => (s: Show) => E.updateCue(s, 'cue-house-music', (c) => ({ ...c, name }))

describe('ShowSession uses main’s change cause', () => {
  it('a replace echo never resets, even for a show with another id; open and new always do', () => {
    const { session } = setup()
    session.edit(rename('Mine'))
    const generation = session.generation
    session.onShowChanged({ ...state(structuredClone(session.show)), cause: 'replace' })
    expect(session.generation).toBe(generation)
    expect(session.store.get().canUndo).toBe(true)
    // Reopening the same file outside any file action the window started (e.g. from a menu).
    session.onShowChanged({ ...state(demo()), cause: 'open' })
    expect(session.generation).toBe(generation + 1)
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('House music')
    session.onShowChanged({ ...state(createShow('Fresh'), null), cause: 'new' })
    expect(session.show.name).toBe('Fresh')
    session.onShowChanged({ ...state(demo()), cause: 'launch' })
    expect(session.show.name).toBe('The Lighthouse Keeper (demo)')
  })
})

describe('ShowSession', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('sends one-off edits at once', async () => {
    const { session, sent } = setup()
    session.edit(rename('Typed'))
    expect(sent).toHaveLength(1)
    await session.flush()
    expect(session.store.get().pending).toBe(false)
  })

  it('applies dragged edits locally at once and sends one debounced replace', async () => {
    const { session, sent } = setup()
    session.edit(rename('A'), 'drag')
    session.edit(rename('B'), 'drag')
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('B')
    expect(session.store.get().pending).toBe(true)
    expect(sent).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(REPLACE_DEBOUNCE_MS + 1)
    expect(sent).toHaveLength(1)
    expect(E.findCue(sent[0] as Show, 'cue-house-music')?.name).toBe('B')
    expect(session.store.get().pending).toBe(false)
    expect(REPLACE_DEBOUNCE_MS).toBeLessThanOrEqual(150)
  })

  it('flush sends pending edits immediately and waits for main', async () => {
    let resolve: (r: ReplaceResult) => void = () => undefined
    const { session, sent } = setup(() => new Promise<ReplaceResult>((r) => (resolve = r)))
    session.edit(rename('Now'), 'drag')
    let flushed = false
    const p = session.flush().then(() => (flushed = true))
    expect(sent).toHaveLength(1)
    await Promise.resolve()
    expect(flushed).toBe(false)
    resolve({ ok: true })
    await p
    expect(flushed).toBe(true)
    expect(session.hasUnsent()).toBe(false)
  })

  it('surfaces a rejected replace and keeps the edit', async () => {
    const { session } = setup(() => ({ ok: false, error: 'Invalid payload for show.replace: scenes.0.id: id must not be empty' }))
    session.edit((s) => E.updateScene(s, 'scene-preshow', { name: 'X' }))
    await session.flush()
    expect(session.store.get().syncError).toMatch(/id must not be empty/)
    expect(session.store.get().pending).toBe(true)
    expect(session.show.scenes[0]?.name).toBe('X')
  })

  it('surfaces a replace that throws', async () => {
    const { session } = setup(() => Promise.reject(new Error('main went away')))
    session.edit(rename('Z'))
    await session.flush()
    expect(session.store.get().syncError).toBe('main went away')
  })

  it('undoes and redoes, and each undo is sent to main', async () => {
    const { session, sent } = setup()
    session.edit(rename('One'))
    session.edit(rename('Two'))
    expect(session.undo()).toBe(true)
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('One')
    await session.flush()
    expect(E.findCue(sent[sent.length - 1] as Show, 'cue-house-music')?.name).toBe('One')
    expect(session.redo()).toBe(true)
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('Two')
    expect(session.undo() && session.undo()).toBe(true)
    expect(session.undo()).toBe(false)
    expect(session.store.get().canRedo).toBe(true)
  })

  it('ignores the echo of its own replace but resets on New or Open', async () => {
    const { session } = setup()
    session.edit(rename('Edited'))
    await session.flush()
    const generation = session.generation
    // Main echoes the accepted show (an equal copy) and marks it dirty.
    session.onShowChanged(state(structuredClone(session.show), '/shows/demo.cueshow', true))
    expect(session.generation).toBe(generation)
    expect(session.store.get().canUndo).toBe(true)
    expect(session.store.get().mainDirty).toBe(true)

    const fresh = createShow('Fresh')
    await session.fileAction('new', async () => {
      session.onShowChanged(state(fresh, null))
      return Promise.resolve()
    })
    expect(session.generation).toBe(generation + 1)
    expect(session.show).toBe(fresh)
    expect(session.store.get().canUndo).toBe(false)
    expect(session.store.get().filePath).toBeNull()
  })

  it('reopening the same file (same show id) during Open resets too', async () => {
    const { session } = setup()
    session.edit(rename('Local'))
    const onDisk = demo()
    await session.fileAction('open', async () => {
      session.onShowChanged(state(onDisk))
      return Promise.resolve()
    })
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('House music')
    expect(session.store.get().canUndo).toBe(false)
  })

  it('a save that rewrote media paths adopts main’s copy; a plain save keeps history', async () => {
    const { session } = setup()
    session.edit(rename('Kept'))
    await session.fileAction('save', async () => {
      session.onShowChanged(state(structuredClone(session.show), '/elsewhere/demo.cueshow'))
      return Promise.resolve()
    })
    expect(session.store.get().canUndo).toBe(true)
    expect(session.store.get().filePath).toBe('/elsewhere/demo.cueshow')

    const rebased = E.updateCue(session.show, 'cue-house-music', (c) => (c.type === 'audio' && c.media ? { ...c, media: { ...c.media, path: '../demo/media/tone.ogg' } } : c))
    await session.fileAction('save', async () => {
      session.onShowChanged(state(rebased, '/other/demo.cueshow'))
      return Promise.resolve()
    })
    const cue = E.findCue(session.show, 'cue-house-music')
    expect(cue?.type === 'audio' && cue.media?.path).toBe('../demo/media/tone.ogg')
  })

  it('a show from a different document always resets, even outside a file action', () => {
    const { session } = setup()
    session.edit(rename('x'))
    session.onShowChanged(state(createShow('Elsewhere')))
    expect(session.show.name).toBe('Elsewhere')
    expect(session.store.get().canUndo).toBe(false)
  })

  it('stableJson ignores key order', () => {
    expect(stableJson({ a: 1, b: { c: 2, d: [1, { y: 1, x: 2 }] } })).toBe(stableJson({ b: { d: [1, { x: 2, y: 1 }], c: 2 }, a: 1 }))
  })

  it('keeps problems in step with the working copy', () => {
    const { session } = setup()
    expect(session.store.get().problems).toEqual([])
    session.edit((s) => E.updateCue(s, 'cue-house-music', (c) => (c.type === 'audio' ? { ...c, media: null } : c)))
    expect(session.store.get().problems.map((p) => p.message)).toEqual(['No media file.'])
  })
})
