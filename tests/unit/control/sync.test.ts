// Review blockers 1 and 11 and items 3, 5, 14: the working copy, main's ShowStore and the controller.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveMediaPath, ShowStore, toStoredMediaPath } from '../../../src/main/show'
import * as E from '../../../src/renderer/control/model/edits'
import { describeRejection } from '../../../src/renderer/control/model/rejection'
import { Controller } from '../../../src/renderer/control/state/controller'
import { ShowSession } from '../../../src/renderer/control/state/session'
import type { EngineStatus } from '../../../src/shared/engine'
import type { CueApi, ReplaceResult, ShowState } from '../../../src/shared/ipc'
import { parseShowJson } from '../../../src/shared/load'
import { findProblems } from '../../../src/shared/problems'
import { isMediaCue, type Show } from '../../../src/shared/schema'

const demo = (): Show => parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))
const stateOf = (show: Show, filePath: string | null = '/shows/demo.cueshow'): ShowState => ({ show, filePath, dirty: false, problems: findProblems(show) })
const rename = (name: string) => (s: Show) => E.updateCue(s, 'cue-house-music', (c) => ({ ...c, name }))
/** What the old "+ Enttec USB" made: an output main's schema rejects. */
const badEnttec = (s: Show): Show => ({
  ...s,
  lighting: { ...s.lighting, outputs: [...s.lighting.outputs, { id: 'enttec-1', name: 'Enttec USB', kind: 'enttec-pro', enabled: false, portPath: '', serialNumber: null }] },
})

/** A session wired to a real ShowStore, as main wires show.replace. */
function withStore() {
  const store = new ShowStore(demo())
  const replace = vi.fn(async (show: Show) => Promise.resolve(store.replace(show)))
  const session = new ShowSession(stateOf(store.current()), { replace })
  return { store, session, replace }
}

describe('a rejected show.replace (blocker 1)', () => {
  it('does not run Save after its final flush fails, and still permits Open', async () => {
    const { session } = withStore()
    session.edit(badEnttec)
    const invoke = vi.fn(() => Promise.resolve(undefined))
    await expect(session.fileAction('save', invoke)).rejects.toThrow('has not been applied')
    expect(invoke).not.toHaveBeenCalled()
    await session.fileAction('open', invoke)
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('restores the accepted snapshot after a grouped edit removes it from undo history', async () => {
    const { session } = withStore()
    session.edit(rename('Accepted'), 'same-edit')
    expect(await session.flush()).toBe(true)
    const accepted = session.show
    session.edit(badEnttec, 'same-edit')
    expect(session.store.get().history.past).not.toContain(accepted)
    expect(await session.flush()).toBe(false)
    expect(session.undoToAccepted()).toBe(true)
    expect(session.show).toBe(accepted)
  })

  it('flush reports it, later edits stay unapplied, and undo back to the last applied version recovers', async () => {
    const { store, session } = withStore()
    session.edit(rename('Applied'))
    expect(await session.flush()).toBe(true)
    expect(E.findCue(store.current(), 'cue-house-music')?.name).toBe('Applied')

    session.edit(badEnttec)
    expect(await session.flush()).toBe(false)
    expect(session.store.get().blocked).toBe(true)
    expect(session.store.get().syncError).toMatch(/portPath/)

    // Everything after it is rejected too: main keeps the old show.
    session.edit(rename('Never applied'))
    expect(await session.flush()).toBe(false)
    expect(E.findCue(store.current(), 'cue-house-music')?.name).toBe('Applied')
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('Never applied')

    expect(session.undoToAccepted()).toBe(true)
    expect(session.store.get().blocked).toBe(false)
    expect(session.store.get().syncError).toBeNull()
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('Applied')

    // The next replace is accepted.
    session.edit(rename('After recovery'))
    expect(await session.flush()).toBe(true)
    expect(E.findCue(store.current(), 'cue-house-music')?.name).toBe('After recovery')
  })

  it('names the offending field in plain words, from either error format main uses', () => {
    const show = badEnttec(demo())
    const store = new ShowStore(demo())
    const fromStore = store.replace(show)
    expect(fromStore.ok).toBe(false)
    const r1 = describeRejection(fromStore.ok ? '' : fromStore.error, show)
    expect(r1).toEqual({ where: 'Lighting output “Enttec USB”, USB port', reason: 'must not be empty' })
    const r2 = describeRejection('Invalid payload for show.replace: scenes.1.cues.2.timing.fadeInMs: Invalid input: expected number, received string', demo())
    expect(r2.where).toBe('Scene “Act One”, cue “11 Door chime”, fade in')
  })
})

describe('the controller refuses to act on a show main has not accepted (blocker 1b)', () => {
  function fakeApi(replace: (show: Show) => ReplaceResult | Promise<ReplaceResult>, playhead: EngineStatus['playhead'] = { sceneId: 'scene-preshow', cueId: 'cue-house-music' }) {
    const calls: string[] = []
    const status: EngineStatus = { playhead, instances: [], lightMaster: 1, blackout: false, errors: [] }
    const api = {
      platform: 'linux',
      send: () => undefined,
      on: () => () => undefined,
      invoke: vi.fn((channel: string, payload?: unknown) => {
        calls.push(channel)
        if (channel === 'show.replace') return Promise.resolve(replace(payload as Show))
        if (channel === 'transport.status') return Promise.resolve(status)
        if (channel === 'show.save' || channel === 'show.saveAs') return Promise.resolve({ ok: true, filePath: '/x.cueshow' })
        return Promise.resolve(undefined)
      }),
    } as unknown as CueApi
    return { api, calls }
  }

  it('GO, fire, standby, Save and Save As are refused; Fade all and Panic always go through', async () => {
    const store = new ShowStore(demo())
    const { api, calls } = fakeApi((show) => store.replace(show))
    const c = new Controller(api, stateOf(store.current()))
    c.connect()
    await Promise.resolve()
    c.change(badEnttec)
    await c.session.flush()
    calls.length = 0
    await c.go()
    await c.fire('cue-house-music')
    await c.setStandby('cue-bows')
    await c.save()
    await c.save(true)
    expect(calls.filter((ch) => !ch.startsWith('show.replace'))).toEqual([])
    expect(c.ui.get().toasts.some((t) => t.kind === 'error' && /not been applied/.test(t.text))).toBe(true)
    await c.fadeAll()
    await c.panic()
    expect(calls).toContain('transport.stopAll')
    expect(calls).toContain('transport.panic')

    // Recovered: GO goes through again.
    c.session.undoToAccepted()
    calls.length = 0
    await c.go()
    expect(calls).toContain('transport.go')
  })

  it.each(['panic', 'fadeAll'] as const)('%s cancels launches waiting on show.replace and allows a fresh launch', async (stop) => {
    const store = new ShowStore(demo())
    let acknowledge!: () => void
    const waiting = new Promise<void>((resolve) => { acknowledge = resolve })
    const { api, calls } = fakeApi(async (show) => {
      await waiting
      return store.replace(show)
    })
    const c = new Controller(api, stateOf(store.current()))
    c.connect()
    await vi.waitFor(() => expect(c.status.get().status).not.toBeNull())
    c.change((show) => ({ ...show, name: 'Edited show' }))
    const launches = [c.go(), c.fire('cue-house-music')]
    expect(calls).toContain('show.replace')
    await c[stop]()
    acknowledge()
    await Promise.all(launches)
    expect(calls).not.toContain('transport.go')
    expect(calls).not.toContain('transport.fire')

    await c.go()
    await c.fire('cue-house-music')
    expect(calls).toContain('transport.go')
    expect(calls).toContain('transport.fire')
  })

  it('the red bar’s undo keeps the selection to cues that exist; automatic standby stays quiet', async () => {
    // Standby parked in an empty scene: adding its first cue normally moves standby onto it.
    const empty = E.updateScene(demo(), 'scene-curtain', {})
    const withEmpty = { ...empty, scenes: empty.scenes.map((sc) => (sc.id === 'scene-curtain' ? { ...sc, cues: [] } : sc)) }
    const store = new ShowStore(withEmpty)
    let reject = false
    const { api, calls } = fakeApi((show) => (reject ? { ok: false, error: 'scenes.0.name: Too small' } : store.replace(show)), { sceneId: 'scene-curtain', cueId: null })
    const c = new Controller(api, stateOf(store.current()))
    c.connect()
    await vi.waitFor(() => expect(c.status.get().status).not.toBeNull())
    reject = true
    c.selectScene('scene-curtain')
    c.addCue('light')
    await c.session.flush()
    await new Promise((r) => setTimeout(r, 0))
    await c.session.flush()
    expect(c.ui.get().selection).toHaveLength(1)
    reject = false
    expect(c.undoToAccepted()).toBe(true)
    expect(c.ui.get().selection).toEqual([])
    expect(c.ui.get().focus).toBeNull()
    expect(calls.filter((ch) => ch === 'transport.setPlayhead')).toEqual([])
    expect(c.ui.get().toasts.filter((t) => t.kind === 'error' && /Set standby/.test(t.text))).toEqual([])
  })

  it('does not dispatch GO, Fire, or Standby after the show changes during a flush', async () => {
    let finish: (result: ReplaceResult) => void = () => undefined
    const { api, calls } = fakeApi(() => new Promise((resolve) => { finish = resolve }))
    const c = new Controller(api, stateOf(demo()))
    c.connect()
    await Promise.resolve()
    c.change(rename('Pending'))
    const transport = [c.go(), c.fire('cue-house-music'), c.setStandby('cue-bows')]
    c.session.onShowChanged({ ...stateOf(demo(), '/shows/other.cueshow'), cause: 'open' })
    finish({ ok: true })
    await Promise.all(transport)
    expect(calls.filter((ch) => ['transport.go', 'transport.fire', 'transport.setPlayhead'].includes(ch))).toEqual([])
    await c.fire('cue-house-music')
    expect(calls).toContain('transport.fire')
  })

  it.each(['new', 'open'] as const)('asks before discarding when the final %s flush rejects', async (kind) => {
    let finish: (result: ReplaceResult) => void = () => undefined
    const { api, calls } = fakeApi(() => new Promise((resolve) => { finish = resolve }))
    const c = new Controller(api, stateOf(demo()))
    c.change(badEnttec)
    const swapping = kind === 'new' ? c.newShow() : c.openShow()
    finish({ ok: false, error: 'Invalid output' })
    await swapping
    expect(calls).not.toContain(`show.${kind}`)
    const confirm = c.ui.get().confirm
    expect(confirm?.title).toBe('Drop the changes that were not applied?')
    confirm?.onConfirm()
    expect(calls).toContain(`show.${kind}`)
  })

  it('does not delete a scene from a newly opened copy of the same show', () => {
    const { api, calls } = fakeApi(() => ({ ok: true }))
    const c = new Controller(api, stateOf(demo()))
    c.deleteScene('scene-preshow')
    const confirmation = c.ui.get().confirm
    expect(confirmation).not.toBeNull()
    c.session.onShowChanged({ ...stateOf(demo(), '/shows/copy.cueshow'), cause: 'open' })
    confirmation?.onConfirm()
    expect(c.session.show.scenes.some((scene) => scene.id === 'scene-preshow')).toBe(true)
    expect(calls).not.toContain('show.replace')
  })

  it('New and Open are refused in Show mode (item 3)', async () => {
    const { api, calls } = fakeApi(() => ({ ok: true }))
    const c = new Controller(api, stateOf(demo()))
    c.setMode('show')
    await c.newShow()
    await c.openShow()
    expect(calls).not.toContain('show.new')
    expect(calls).not.toContain('show.open')
    c.setMode('edit')
    await c.newShow()
    await vi.waitFor(() => expect(calls).toContain('show.new'))
  })
})

describe('replies out of order (item 11)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('flush sends an edit debounced while an earlier replace is in flight', async () => {
    let finish: (result: ReplaceResult) => void = () => undefined
    const replace = vi.fn((_show: Show) => Promise.resolve<ReplaceResult>({ ok: true }))
    replace.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const session = new ShowSession(stateOf(demo()), { replace })
    session.edit(rename('First'))
    const flushing = session.flush()
    session.edit(rename('While waiting'), 'draft')
    finish({ ok: true })
    expect(await flushing).toBe(true)
    expect(replace).toHaveBeenCalledTimes(2)
    expect(E.findCue(replace.mock.calls[1]![0], 'cue-house-music')?.name).toBe('While waiting')
  })

  it('only the newest answer moves the acknowledged state', async () => {
    const resolvers: Array<(r: ReplaceResult) => void> = []
    const session = new ShowSession(stateOf(demo()), { replace: () => new Promise<ReplaceResult>((r) => resolvers.push(r)) })
    session.edit(rename('First'))
    session.edit(rename('Second'))
    expect(resolvers).toHaveLength(2)
    // Main answers the second first, then the (older) first.
    resolvers[1]?.({ ok: true })
    await Promise.resolve()
    resolvers[0]?.({ ok: true })
    await session.flush()
    expect(session.store.get().pending).toBe(false)
    expect(session.inSync()).toBe(true)
  })

  it('a late success for an older replace does not hide a newer rejection', async () => {
    const resolvers: Array<(r: ReplaceResult) => void> = []
    const session = new ShowSession(stateOf(demo()), { replace: () => new Promise<ReplaceResult>((r) => resolvers.push(r)) })
    session.edit(rename('Good'))
    session.edit(badEnttec)
    resolvers[1]?.({ ok: false, error: 'lighting.outputs.1.portPath: Too small' })
    await Promise.resolve()
    resolvers[0]?.({ ok: true })
    expect(await session.flush()).toBe(false)
    expect(session.store.get().syncError).toMatch(/portPath/)
    // Main accepted "Good", so undo back to it lands exactly on what main runs.
    expect(session.undoToAccepted()).toBe(true)
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('Good')
  })
})

describe('undo groups a drag by pointer-down to pointer-up (item 14)', () => {
  it('one gesture is one undo step however long it takes', () => {
    let now = 0
    const session = new ShowSession(stateOf(demo()), { replace: () => Promise.resolve({ ok: true }), now: () => now })
    session.beginGesture()
    for (let i = 1; i <= 5; i++) {
      now += 1_500 // slower than any time window
      session.edit((s) => E.patchTiming(s, ['cue-house-music'], { fadeInMs: i * 100 }), 'env:fadein')
    }
    session.endGesture()
    expect(session.store.get().history.past).toHaveLength(1)
    session.undo()
    expect(E.findCue(session.show, 'cue-house-music')?.timing.fadeInMs).toBe(500)
    // A second drag is its own step.
    session.redo()
    session.beginGesture()
    session.edit((s) => E.patchTiming(s, ['cue-house-music'], { fadeInMs: 900 }), 'env:fadein')
    session.endGesture()
    expect(session.store.get().history.past).toHaveLength(2)
  })
})

describe('Save As re-points every undo entry with main’s own rule (blocker 1, item 5)', () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cue-saveas-'))
    mkdirSync(join(tmp, 'a', 'media'), { recursive: true })
    mkdirSync(join(tmp, 'b'))
    writeFileSync(join(tmp, 'a', 'media', 'logo.png'), 'x')
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  /** A session wired to a real ShowStore exactly as main wires it: replace, show.changed, show.mapMediaPaths. */
  async function wired(delayReplace = false, delayMap = false) {
    const store = new ShowStore()
    await store.saveAs(join(tmp, 'a', 'show.cueshow'))
    store.replace(demo())
    await store.save()
    const queue: Array<() => void> = []
    const replace = (show: Show) =>
      delayReplace ? new Promise<ReplaceResult>((resolve) => queue.push(() => resolve(store.replace(show)))) : Promise.resolve(store.replace(show))
    // main's handler for show.mapMediaPaths (src/main/index.ts), on main's own helpers
    const maps: Array<() => void> = []
    const mapMediaPaths = (paths: string[], from: string | null, to: string) => {
      const mapped = Object.fromEntries(paths.map((p) => [p, ((abs) => (abs === null ? p : toStoredMediaPath(abs, to)))(resolveMediaPath(p, from))]))
      return delayMap ? new Promise<Record<string, string>>((resolve) => maps.push(() => resolve(mapped))) : Promise.resolve(mapped)
    }
    const session = new ShowSession(stateOf(store.current(), store.path()), { replace, mapMediaPaths })
    store.on('changed', (state, cause, moved) => session.onShowChanged(moved ? { ...state, cause, moved } : { ...state, cause }))
    const release = () => queue.splice(0).forEach((r) => r())
    const releaseMap = () => maps.splice(0).forEach((r) => r())
    return { store, session, release, releaseMap }
  }

  const logo = (s: Show) => {
    const c = E.findCue(s, 'cue-logo')
    return c && isMediaCue(c) ? (c.media?.path ?? null) : null
  }

  it('Undo after a rejected edit restores the accepted paths in the newly saved show', async () => {
    const { store, session, releaseMap } = await wired(false, true)
    session.edit(rename('Accepted before Save As'))
    expect(await session.flush()).toBe(true)
    const target = join(tmp, 'b', 'show.cueshow')
    await store.saveAs(target)
    session.edit(badEnttec)
    releaseMap()
    expect(await session.flush()).toBe(false)
    expect(session.undoToAccepted()).toBe(true)
    expect(session.show).toEqual(store.current())
    expect(session.store.get().canUndo).toBe(true)
    expect(resolveMediaPath(logo(session.show) as string, target)).toBe(join(tmp, 'a', 'media', 'logo.png'))
  })

  it('Undo repairs an old-path replace that landed during Save As before a rejected edit', async () => {
    const { store, session, release, releaseMap } = await wired(true, true)
    session.edit(rename('Sent before Save As'))
    const target = join(tmp, 'b', 'show.cueshow')
    await store.saveAs(target)
    release()
    expect(logo(store.current())).toBe('media/logo.png')
    session.edit(badEnttec)
    releaseMap()
    expect(await session.settled()).toBe(true)
    release()
    await vi.waitFor(() => expect(session.store.get().blocked).toBe(true))
    expect(session.undoToAccepted()).toBe(false)
    const flushing = session.flush()
    release()
    expect(await flushing).toBe(true)
    expect(session.show).toEqual(store.current())
    expect(resolveMediaPath(logo(store.current()) as string, target)).toBe(join(tmp, 'a', 'media', 'logo.png'))
  })

  it.each([false, true])('ignores a pending Save As mapping after opening a document (map fails: %s)', async (fails) => {
    const original = demo()
    const replace = vi.fn(() => Promise.resolve<ReplaceResult>({ ok: true }))
    let complete: (() => void) | undefined
    const mapMediaPaths = vi.fn(() => new Promise<Record<string, string>>((resolve, reject) => {
      complete = () => fails ? reject(new Error('mapping failed')) : resolve({ 'media/logo.png': '/old/logo.png' })
    }))
    const session = new ShowSession(stateOf(original, '/one/show.cueshow'), { replace, mapMediaPaths })
    session.onShowChanged({ ...stateOf(original, '/two/show.cueshow'), cause: 'saveAs', moved: { from: '/one/show.cueshow', to: '/two/show.cueshow' } })
    await Promise.resolve()
    const pending = session.settled()
    const opened = { ...original, name: 'Reopened' }
    session.onShowChanged({ ...stateOf(opened, '/opened/show.cueshow'), cause: 'open' })
    complete?.()
    await pending
    expect(session.show).toBe(opened)
    expect(session.store.get().filePath).toBe('/opened/show.cueshow')
    expect(replace).not.toHaveBeenCalled()
  })

  it('maps paths from the original file when a second Save As supersedes a pending map', async () => {
    const original = demo()
    const replace = vi.fn((_show: Show) => Promise.resolve<ReplaceResult>({ ok: true }))
    const mapMediaPaths = vi.fn((_paths: string[], _from: string | null, _to: string) => Promise.resolve({ 'media/logo.png': '/one/media/logo.png' }))
    let finishFirst: (() => void) | undefined
    mapMediaPaths.mockImplementationOnce(() => new Promise((resolve) => {
      finishFirst = () => resolve({ 'media/logo.png': '/wrong-first-result' })
    }))
    const session = new ShowSession(stateOf(original, '/one/show.cueshow'), { replace, mapMediaPaths })
    session.onShowChanged({ ...stateOf(original, '/two/show.cueshow'), cause: 'saveAs', moved: { from: '/one/show.cueshow', to: '/two/show.cueshow' } })
    await Promise.resolve()
    const first = session.settled()
    session.onShowChanged({ ...stateOf(original, '/three/show.cueshow'), cause: 'saveAs', moved: { from: '/two/show.cueshow', to: '/three/show.cueshow' } })
    expect(await session.settled()).toBe(true)
    finishFirst?.()
    await first
    expect(mapMediaPaths).toHaveBeenLastCalledWith(expect.any(Array), '/one/show.cueshow', '/three/show.cueshow')
    expect(logo(session.show)).toBe('/one/media/logo.png')
    expect(session.store.get().filePath).toBe('/three/show.cueshow')
    expect(replace).toHaveBeenCalledOnce()
  })

  it('keeps edits and history when Save As mapping fails, then retries against the original paths', async () => {
    const original = demo()
    const replace = vi.fn((_show: Show) => Promise.resolve<ReplaceResult>({ ok: true }))
    const mapMediaPaths = vi.fn((_paths: string[], _from: string | null, _to: string) => Promise.resolve({ 'media/logo.png': '/one/media/logo.png' }))
    let fail: (() => void) | undefined
    mapMediaPaths.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('mapping failed')) }))
    const session = new ShowSession(stateOf(original, '/one/show.cueshow'), { replace, mapMediaPaths })
    session.onShowChanged({ ...stateOf(original, '/two/show.cueshow'), cause: 'saveAs', moved: { from: '/one/show.cueshow', to: '/two/show.cueshow' } })
    await Promise.resolve()
    session.edit(rename('Edited while saving'))
    fail?.()
    expect(await session.settled()).toBe(false)
    expect(replace).not.toHaveBeenCalled()
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('Edited while saving')
    expect(session.store.get().blocked).toBe(true)
    expect(session.store.get().canUndo).toBe(true)
    expect(await session.flush()).toBe(false)
    expect(mapMediaPaths).toHaveBeenCalledOnce()
    expect(await session.flush({ retryMediaPaths: true })).toBe(true)
    expect(mapMediaPaths).toHaveBeenLastCalledWith(expect.any(Array), '/one/show.cueshow', '/two/show.cueshow')
    expect(logo(session.show)).toBe('/one/media/logo.png')
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('Edited while saving')
    expect(session.undo()).toBe(true)
    expect(logo(session.show)).toBe('/one/media/logo.png')
    expect(E.findCue(session.show, 'cue-house-music')?.name).toBe('House music')
  })

  it('a cue deleted before Save As comes back by undo pointing at the same file, and main saves that', async () => {
    const { store, session } = await wired()
    session.edit((s) => E.removeCues(s, ['cue-logo']))
    expect(await session.flush()).toBe(true)
    await store.saveAs(join(tmp, 'b', 'show.cueshow'))
    await session.settled()
    expect(session.store.get().canUndo).toBe(true)
    session.undo()
    expect(await session.flush()).toBe(true)
    const restored = logo(store.current()) as string
    // Not "media/logo.png" next to the new file: the same file as before.
    expect(restored).not.toBe('media/logo.png')
    expect(resolveMediaPath(restored, store.path())).toBe(join(tmp, 'a', 'media', 'logo.png'))
    expect(existsSync(resolveMediaPath(restored, store.path()) as string)).toBe(true)
    // Redo entries are re-pointed too.
    session.redo()
    session.undo()
    expect(logo(session.show)).toBe(restored)
  })

  it('a Save As echo arriving while one of our replaces is in flight still ends with every path re-pointed', async () => {
    const { store, session, release } = await wired(true)
    session.edit((s) => E.updateCue(s, 'cue-logo', (c) => ({ ...c, name: 'Logo (edited)' })))
    // The edit is in flight (old relative paths) when main saves into another folder.
    const save = store.saveAs(join(tmp, 'b', 'show.cueshow'))
    await save
    release() // main now applies the late replace, with the old relative path
    await new Promise((r) => setTimeout(r, 0))
    release() // ... and the session's corrected replace
    await session.settled()
    release()
    expect(await session.flush()).toBe(true)
    expect(E.findCue(store.current(), 'cue-logo')?.name).toBe('Logo (edited)')
    expect(resolveMediaPath(logo(store.current()) as string, store.path())).toBe(join(tmp, 'a', 'media', 'logo.png'))
    expect(resolveMediaPath(logo(session.show) as string, store.path())).toBe(join(tmp, 'a', 'media', 'logo.png'))
  })
})

describe('list keyboard from a fresh start', () => {
  it('End and PageDown work before any row has been focused', () => {
    const api = { platform: 'linux', send: () => undefined, on: () => () => undefined, invoke: () => Promise.resolve(undefined) } as unknown as CueApi
    const c = new Controller(api, stateOf(demo()))
    c.selectScene('scene-act1')
    c.moveFocus(1e6, false)
    expect(c.ui.get().focus).toBe('cue-blackout')
    c.selectScene('scene-preshow')
    c.selectScene('scene-act1')
    c.moveFocus(1, false)
    expect(c.ui.get().focus).toBe('cue-opening-clip')
    c.selectScene('scene-preshow')
    c.selectScene('scene-act1')
    c.moveFocus(-1, false)
    expect(c.ui.get().focus).toBe('cue-blackout')
  })
})

describe('a show main replaced without this window asking (opened from the OS)', () => {
  it('the window answers the marker in the step in which it takes the show: edits before it were for the previous show, edits after it for this one', async () => {
    const log: string[] = []
    const api = {
      platform: 'linux',
      send: (channel: string, payload: unknown) => void log.push(`${channel} ${JSON.stringify(payload)}`),
      on: () => () => undefined,
      invoke: (channel: string, payload?: unknown) => {
        if (channel === 'show.replace') log.push(`show.replace ${E.findCue(payload as Show, 'cue-house-music')?.name}`)
        return Promise.resolve(channel === 'show.replace' ? { ok: true } : undefined)
      },
    } as unknown as CueApi
    const c = new Controller(api, stateOf(demo()))
    c.session.edit(rename('For the previous show'))
    await c.session.flush()
    c.session.edit(rename('Dragged in the previous show, not sent yet'), 'drag') // debounced: still waiting to be sent

    const opened = { ...demo(), name: 'Opened from the OS' }
    c.showChanged({ ...stateOf(opened, '/shows/other.cueshow'), cause: 'open', replaced: 7 })
    expect(c.session.show.name).toBe('Opened from the OS')
    c.session.edit(rename('For the opened show'))
    await c.session.flush()

    expect(log).toEqual(['show.replace For the previous show', 'show.flushed {"requestId":7,"unapplied":false}', 'show.replace For the opened show'])
  })

  it('a change without a marker is not answered', () => {
    const send = vi.fn()
    const api = { platform: 'linux', send, on: () => () => undefined, invoke: () => Promise.resolve(undefined) } as unknown as CueApi
    const c = new Controller(api, stateOf(demo()))
    c.showChanged({ ...stateOf({ ...demo(), name: 'Opened in this window' }), cause: 'open' })
    expect(c.session.show.name).toBe('Opened in this window')
    expect(send).not.toHaveBeenCalled()
  })
})
