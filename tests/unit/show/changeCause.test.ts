// show.changed carries why it fired (DESIGN.md 6), so the control window never has to guess.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ShowStore } from '../../../src/main/show'
import { createAudioCue, createShow } from '../../../src/shared/defaults'
import type { ShowChangeCause } from '../../../src/shared/ipc'
import { serializeShow } from '../../../src/shared/load'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-cause-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('ShowStore change causes', () => {
  it('names replace, new, open, launch, save and saveAs', async () => {
    const store = new ShowStore()
    const causes: ShowChangeCause[] = []
    store.on('changed', (_state, cause) => causes.push(cause))

    store.replace({ ...store.current(), name: 'Edited' })
    store.newShow('Fresh')
    const file = join(dir, 'a.cueshow')
    const withMedia = createShow('With media')
    withMedia.scenes[0]?.cues.push(createAudioCue({ media: { path: 'media/a.wav', kind: 'audio', durationMs: 1_000, width: null, height: null } }))
    await writeFile(file, serializeShow(withMedia))
    await store.open(file)
    await store.open(file, 'launch')
    store.replace({ ...store.current(), name: 'Changed' })
    await store.save() // same path, nothing re-pointed: no changed event
    await store.saveAs(join(dir, 'elsewhere', '..', 'sub-b.cueshow')) // new path
    expect(causes).toEqual(['replace', 'new', 'open', 'launch', 'replace', 'saveAs'])
  })
})
