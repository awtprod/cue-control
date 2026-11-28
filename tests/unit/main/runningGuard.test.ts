// A running show (live cues) is never stopped by New, Open or an open from the OS without asking,
// even when it is saved; with unsaved changes too, it is one question. Cancel leaves everything running.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ShowStore } from '../../../src/main/show'
import { createShowActions, type StopRunningAnswer, type UnsavedAnswer } from '../../../src/main/showActions'
import { createShow } from '../../../src/shared/defaults'
import { serializeShow } from '../../../src/shared/load'

let dir: string
let next: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-running-guard-'))
  next = join(dir, 'next.cueshow')
  await writeFile(next, serializeShow(createShow('Next show')))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

interface Setup {
  running: boolean
  dirty: boolean
  stop?: StopRunningAnswer
  unsaved?: UnsavedAnswer
  savePath?: string | null
}

async function setup(o: Setup) {
  const current = join(dir, 'current.cueshow')
  await writeFile(current, serializeShow(createShow('Running show')))
  const store = new ShowStore()
  await store.open(current)
  if (o.dirty) expect(store.replace({ ...store.current(), name: 'Running show (edited)' }).ok).toBe(true)
  let instances = o.running ? ['cue-a', 'cue-b'] : []
  const events: string[] = []
  const actions = createShowActions({
    store,
    engine: {
      status: () => ({ instances }),
      stopAll: () => {
        events.push('stopAll')
        instances = []
      },
    },
    dialogs: {
      pickOpenPath: () => Promise.resolve(next),
      pickSavePath: () => Promise.resolve(o.savePath ?? null),
      confirmUnsaved: (name) => {
        events.push(`unsaved? ${name}`)
        return Promise.resolve(o.unsaved ?? 'cancel')
      },
      confirmStopRunning: ({ nextName, unsavedName }) => {
        events.push(`stop running? next=${nextName ?? '(new)'} unsaved=${unsavedName ?? '-'}`)
        return Promise.resolve(o.stop ?? 'cancel')
      },
      confirmDropUnapplied: () => Promise.reject(new Error('not closing in these tests')),
    },
  })
  return { store, events, actions, current, live: () => instances }
}

const replacements = {
  openPath: (a: Awaited<ReturnType<typeof setup>>['actions']) => a.openPath(next),
  open: (a: Awaited<ReturnType<typeof setup>>['actions']) => a.open(),
  newShow: (a: Awaited<ReturnType<typeof setup>>['actions']) => a.newShow(),
}
const nextNameFor = { openPath: 'Next show', open: 'Next show', newShow: '(new)' }
const resultName = { openPath: 'Next show', open: 'Next show', newShow: 'Untitled show' }

describe.each(Object.keys(replacements) as Array<keyof typeof replacements>)('%s', (how) => {
  it('clean and idle: no question', async () => {
    const t = await setup({ running: false, dirty: false })
    await replacements[how](t.actions)
    expect(t.events).toEqual(['stopAll'])
    expect(t.store.current().name).toBe(resultName[how])
  })

  it('clean and running: asks to stop; Cancel leaves the show and its cues running', async () => {
    const t = await setup({ running: true, dirty: false, stop: 'cancel' })
    const before = t.store.get()
    await replacements[how](t.actions)
    expect(t.events).toEqual([`stop running? next=${nextNameFor[how]} unsaved=-`])
    expect(t.store.get()).toEqual(before)
    expect(t.live()).toEqual(['cue-a', 'cue-b'])
  })

  it('clean and running: "Stop and open" stops, then replaces', async () => {
    const t = await setup({ running: true, dirty: false, stop: 'stop' })
    await replacements[how](t.actions)
    expect(t.events).toEqual([`stop running? next=${nextNameFor[how]} unsaved=-`, 'stopAll'])
    expect(t.store.current().name).toBe(resultName[how])
    expect(t.live()).toEqual([])
  })

  it('dirty and idle: the unsaved-changes question only', async () => {
    const t = await setup({ running: false, dirty: true, unsaved: 'discard' })
    await replacements[how](t.actions)
    expect(t.events).toEqual(['unsaved? Running show (edited)', 'stopAll'])
    expect(t.store.current().name).toBe(resultName[how])
  })

  it('dirty and running: ONE question that names the unsaved show; Cancel changes nothing', async () => {
    const t = await setup({ running: true, dirty: true, stop: 'cancel' })
    const before = t.store.get()
    await replacements[how](t.actions)
    expect(t.events).toEqual([`stop running? next=${nextNameFor[how]} unsaved=Running show (edited)`])
    expect(t.store.get()).toEqual(before)
    expect(t.store.isDirty()).toBe(true)
    expect(t.live()).toEqual(['cue-a', 'cue-b'])
  })

  it('dirty and running: "Save, stop and open" saves the running show first', async () => {
    const t = await setup({ running: true, dirty: true, stop: 'save-and-stop' })
    await replacements[how](t.actions)
    expect(t.events).toEqual([`stop running? next=${nextNameFor[how]} unsaved=Running show (edited)`, 'stopAll'])
    expect(JSON.parse(await readFile(t.current, 'utf8'))).toMatchObject({ name: 'Running show (edited)' })
    expect(t.store.current().name).toBe(resultName[how])
  })

  it('dirty and running: "Stop and open without saving" drops the edits', async () => {
    const t = await setup({ running: true, dirty: true, stop: 'stop' })
    await replacements[how](t.actions)
    expect(t.events).toEqual([`stop running? next=${nextNameFor[how]} unsaved=Running show (edited)`, 'stopAll'])
    expect(JSON.parse(await readFile(t.current, 'utf8'))).toMatchObject({ name: 'Running show' })
    expect(t.store.current().name).toBe(resultName[how])
  })
})

describe('while running', () => {
  it('a show file that fails validation is refused before asking, and nothing stops', async () => {
    await writeFile(next, '{"version": 1, "nope": true}')
    const t = await setup({ running: true, dirty: false, stop: 'stop' })
    const result = await t.actions.openPath(next)
    expect(result.ok).toBe(false)
    expect(t.events).toEqual([])
    expect(t.live()).toEqual(['cue-a', 'cue-b'])
  })
})
