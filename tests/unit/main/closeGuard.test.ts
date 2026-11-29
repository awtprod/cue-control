// Closing the control window: at most ONE question, covering whatever applies (a running show, unsaved
// changes, edits that were never applied). A running show is never stopped by closing without asking.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ShowStore } from '../../../src/main/show'
import { createShowActions, UNAPPLIED_NOTE, UNCONFIRMED_NOTE, type StopRunningAnswer, type UnsavedAnswer } from '../../../src/main/showActions'
import { createShow } from '../../../src/shared/defaults'
import { serializeShow } from '../../../src/shared/load'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-close-guard-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function setup(o: { running: boolean; dirty: boolean; stop?: StopRunningAnswer; unsaved?: UnsavedAnswer; drop?: boolean }) {
  const current = join(dir, 'current.cueshow')
  await writeFile(current, serializeShow(createShow('Running show')))
  const store = new ShowStore()
  await store.open(current)
  if (o.dirty) expect(store.replace({ ...store.current(), name: 'Running show (edited)' }).ok).toBe(true)
  let instances = o.running ? ['cue-a'] : []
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
      pickOpenPath: () => Promise.reject(new Error('closing never opens')),
      pickSavePath: () => Promise.resolve(null),
      confirmUnsaved: (name, detail) => {
        events.push(`unsaved? ${name}${detail === undefined ? '' : ` | ${detail}`}`)
        return Promise.resolve(o.unsaved ?? 'cancel')
      },
      confirmStopRunning: ({ nextName, unsavedName, closing, note }) => {
        events.push(`stop running? closing=${String(closing)} next=${nextName ?? '-'} unsaved=${unsavedName ?? '-'}${note === undefined ? '' : ' +note'}`)
        return Promise.resolve(o.stop ?? 'cancel')
      },
      confirmDropUnapplied: (note) => {
        events.push(note === UNCONFIRMED_NOTE ? 'drop unconfirmed?' : `drop unapplied? ${note === UNAPPLIED_NOTE}`)
        return Promise.resolve(o.drop ?? false)
      },
    },
  })
  return { store, events, actions, current, live: () => instances }
}

describe('closing while idle', () => {
  it('clean: no question', async () => {
    const t = await setup({ running: false, dirty: false })
    expect(await t.actions.confirmClose({ unapplied: false })).toBe(true)
    expect(t.events).toEqual([])
  })

  it('dirty: the unsaved-changes question only', async () => {
    const t = await setup({ running: false, dirty: true, unsaved: 'discard' })
    expect(await t.actions.confirmClose({ unapplied: false })).toBe(true)
    expect(t.events).toEqual(['unsaved? Running show (edited)'])
  })

  it('dirty with refused edits: ONE question that says some edits cannot be saved', async () => {
    const t = await setup({ running: false, dirty: true, unsaved: 'cancel' })
    expect(await t.actions.confirmClose({ unapplied: true })).toBe(false)
    expect(t.events).toEqual([`unsaved? Running show (edited) | ${UNAPPLIED_NOTE} Save the rest before closing?`])
  })

  it('saved with refused edits: "close without them?", Cancel by default', async () => {
    const t = await setup({ running: false, dirty: false })
    expect(await t.actions.confirmClose({ unapplied: true })).toBe(false)
    expect(t.events).toEqual(['drop unapplied? true'])
  })
})

describe('closing while running', () => {
  it('clean: asks to stop; Cancel keeps everything running', async () => {
    const t = await setup({ running: true, dirty: false, stop: 'cancel' })
    expect(await t.actions.confirmClose({ unapplied: false })).toBe(false)
    expect(t.events).toEqual(['stop running? closing=true next=- unsaved=-'])
    expect(t.live()).toEqual(['cue-a'])
  })

  it('clean: "Stop and close" stops every cue', async () => {
    const t = await setup({ running: true, dirty: false, stop: 'stop' })
    expect(await t.actions.confirmClose({ unapplied: false })).toBe(true)
    expect(t.events).toEqual(['stop running? closing=true next=- unsaved=-', 'stopAll'])
  })

  it('dirty and refused edits: still ONE question, naming the unsaved show and the refused edits', async () => {
    const t = await setup({ running: true, dirty: true, stop: 'cancel' })
    expect(await t.actions.confirmClose({ unapplied: true })).toBe(false)
    expect(t.events).toEqual(['stop running? closing=true next=- unsaved=Running show (edited) +note'])
    expect(t.store.isDirty()).toBe(true)
    expect(t.live()).toEqual(['cue-a'])
  })

  it('saved with refused edits: one question, not a second "close without them?"', async () => {
    const t = await setup({ running: true, dirty: false, stop: 'stop' })
    expect(await t.actions.confirmClose({ unapplied: true })).toBe(true)
    expect(t.events).toEqual(['stop running? closing=true next=- unsaved=- +note', 'stopAll'])
  })

  it('"Save, stop and close" saves first', async () => {
    const t = await setup({ running: true, dirty: true, stop: 'save-and-stop' })
    expect(await t.actions.confirmClose({ unapplied: false })).toBe(true)
    expect(t.events).toEqual(['stop running? closing=true next=- unsaved=Running show (edited)', 'stopAll'])
    expect(JSON.parse(await readFile(t.current, 'utf8'))).toMatchObject({ name: 'Running show (edited)' })
  })

  it('"Stop and close without saving" leaves the file as it was', async () => {
    const t = await setup({ running: true, dirty: true, stop: 'stop' })
    expect(await t.actions.confirmClose({ unapplied: false })).toBe(true)
    expect(JSON.parse(await readFile(t.current, 'utf8'))).toMatchObject({ name: 'Running show' })
  })
})

describe('closing when the window did not confirm its pending edits in time', () => {
  it('saved and idle: asks instead of closing; Cancel (the default) keeps the window', async () => {
    const t = await setup({ running: false, dirty: false })
    expect(await t.actions.confirmClose({ unconfirmed: true })).toBe(false)
    expect(t.events).toEqual(['drop unconfirmed?'])
  })

  it('saved and idle: closes only when the operator says to drop them', async () => {
    const t = await setup({ running: false, dirty: false, drop: true })
    expect(await t.actions.confirmClose({ unconfirmed: true })).toBe(true)
    expect(t.events).toEqual(['drop unconfirmed?'])
  })

  it('dirty: ONE question that says the latest changes may be missing', async () => {
    const t = await setup({ running: false, dirty: true, unsaved: 'cancel' })
    expect(await t.actions.confirmClose({ unconfirmed: true })).toBe(false)
    expect(t.events).toEqual([`unsaved? Running show (edited) | ${UNCONFIRMED_NOTE} Save the rest before closing?`])
  })

  it('running: the stop question carries the note', async () => {
    const t = await setup({ running: true, dirty: false, stop: 'cancel' })
    expect(await t.actions.confirmClose({ unconfirmed: true })).toBe(false)
    expect(t.events).toEqual(['stop running? closing=true next=- unsaved=- +note'])
    expect(t.live()).toEqual(['cue-a'])
  })
})
