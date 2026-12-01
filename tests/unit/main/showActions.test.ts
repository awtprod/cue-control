import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createShowActions, type ShowActionsEngine, type ShowDialogs, type UnsavedAnswer } from '../../../src/main/showActions'
import { ShowStore } from '../../../src/main/show'
import { createShow } from '../../../src/shared/defaults'
import { serializeShow } from '../../../src/shared/load'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-actions-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function setup(answers: { unsaved?: UnsavedAnswer; open?: string | null; save?: string | null } = {}) {
  const store = new ShowStore(createShow('Running show'))
  const log: string[] = []
  const asked: string[] = []
  const engine: ShowActionsEngine = { stopAll: () => log.push(`stopAll while "${store.current().name}" is current`), status: () => ({ instances: [] }) }
  const dialogs: ShowDialogs = {
    pickOpenPath: () => Promise.resolve(answers.open ?? null),
    pickSavePath: () => Promise.resolve(answers.save ?? null),
    confirmUnsaved: (name) => {
      asked.push(name)
      return Promise.resolve(answers.unsaved ?? 'cancel')
    },
    confirmStopRunning: () => Promise.reject(new Error('nothing is running in these tests')),
    confirmDropUnapplied: () => Promise.reject(new Error('not closing in these tests')),
  }
  return { store, log, asked, dialogs, engine, actions: createShowActions({ store, engine, dialogs }) }
}

describe('show actions', () => {
  it.each(['dialog', 'OS'] as const)('keeps the edits just saved when opening the same file from %s', async (source) => {
    const path = join(dir, 'running.cueshow')
    await writeFile(path, serializeShow(createShow('On disk')))
    const { store, dialogs, engine, actions } = setup({ open: path })
    await store.open(path)
    store.replace({ ...store.current(), name: 'Edited' })
    dialogs.confirmStopRunning = () => Promise.resolve('save-and-stop')
    engine.status = () => ({ instances: [{}] })

    const result = await (source === 'dialog' ? actions.open() : actions.openPath(path))
    expect(result.ok).toBe(true)
    expect(store.current().name).toBe('Edited')
    expect(store.isDirty()).toBe(false)
  })

  it('open: a file that fails to parse leaves the running show untouched and stops nothing', async () => {
    const bad = join(dir, 'bad.cueshow')
    await writeFile(bad, '{"version": 3}')
    const { store, log, actions } = setup({ open: bad })
    const before = store.get()
    const result = await actions.open()
    expect(result).toEqual({ ok: false, canceled: false, error: expect.stringContaining('Unsupported show file version 3') })
    expect(store.get()).toEqual(before)
    expect(log).toEqual([])
  })

  it('open: validates first, then stops the old show, then swaps', async () => {
    const good = join(dir, 'good.cueshow')
    await writeFile(good, serializeShow(createShow('Next show')))
    const { store, log, actions } = setup({ open: good })
    const result = await actions.open()
    expect(result.ok).toBe(true)
    expect(log).toEqual(['stopAll while "Running show" is current'])
    expect(store.current().name).toBe('Next show')
  })

  it('asks before dropping unsaved changes when playback ends in the Open dialog', async () => {
    const good = join(dir, 'good.cueshow')
    await writeFile(good, serializeShow(createShow('Next show')))
    const { store, log, asked, dialogs, engine, actions } = setup({ unsaved: 'cancel' })
    store.replace({ ...store.current(), name: 'Edited' })
    let running = true
    engine.status = () => ({ instances: running ? [{}] : [] })
    dialogs.pickOpenPath = () => {
      running = false
      return Promise.resolve(good)
    }

    expect(await actions.open()).toEqual({ ok: false, canceled: true })
    expect(asked).toEqual(['Edited'])
    expect(store.current().name).toBe('Edited')
    expect(store.isDirty()).toBe(true)
    expect(log).toEqual([])
  })

  it('a clean show is replaced without asking', async () => {
    const { asked, actions, store } = setup()
    await actions.newShow()
    expect(asked).toEqual([])
    expect(store.current().name).toBe('Untitled show')
  })

  it('unsaved changes + Cancel: New and Open do nothing', async () => {
    const { store, log, asked, actions } = setup({ unsaved: 'cancel', open: join(dir, 'never.cueshow') })
    store.replace({ ...store.current(), name: 'Edited' })
    await actions.newShow()
    expect(await actions.open()).toEqual({ ok: false, canceled: true })
    expect(store.current().name).toBe('Edited')
    expect(log).toEqual([])
    expect(asked).toEqual(['Edited', 'Edited'])
    expect(await actions.confirmDiscard()).toBe(false)
  })

  it('unsaved changes + Don\'t Save: the edits are dropped', async () => {
    const { store, actions } = setup({ unsaved: 'discard' })
    store.replace({ ...store.current(), name: 'Edited' })
    await actions.newShow()
    expect(store.current().name).toBe('Untitled show')
    expect(store.isDirty()).toBe(false)
  })

  it('unsaved changes + Save: an untitled show asks where, saves, then proceeds; cancelling the save dialog cancels', async () => {
    const target = join(dir, 'kept')
    const { store, actions } = setup({ unsaved: 'save', save: target })
    store.replace({ ...store.current(), name: 'Edited' })
    expect(await actions.confirmDiscard()).toBe(true)
    expect(JSON.parse(await readFile(`${target}.cueshow`, 'utf8'))).toMatchObject({ name: 'Edited' })

    const second = setup({ unsaved: 'save', save: null })
    second.store.replace({ ...second.store.current(), name: 'Edited too' })
    await second.actions.newShow()
    expect(second.store.current().name).toBe('Edited too')
  })
})
