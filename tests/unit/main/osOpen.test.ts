// Show files handed over by the OS (file association): argument parsing and the guarded open path.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { absoluteShowPath, isRemotePath, isShowFileName, showFileFromOsArgs, showPathFromArgs } from '../../../src/main/args'
import { ShowStore } from '../../../src/main/show'
import { createShowActions, UNAPPLIED_NOTE, UNCONFIRMED_NOTE, type UnsavedAnswer } from '../../../src/main/showActions'
import { createShow } from '../../../src/shared/defaults'
import { serializeShow } from '../../../src/shared/load'

describe('show files from the OS', () => {
  it('takes a .cueshow argument (Windows file association), ignoring switches and argv[0]', () => {
    const win = String.raw`C:\Users\me\Shows\Opening night.cueshow`
    expect(showFileFromOsArgs([String.raw`C:\Program\Cue Control.exe`, win])).toBe(win)
    expect(showFileFromOsArgs(['/opt/Cue Control/cue-control', '--no-sandbox', '--user-data-dir=/x', '/home/me/a.CUESHOW'])).toBe('/home/me/a.CUESHOW')
    expect(showFileFromOsArgs(['x.cueshow'])).toBeNull() // the executable itself
    expect(showFileFromOsArgs(['app', 'notes.txt', '--flag=a.cueshow', '-x.cueshow'])).toBeNull()
  })

  it('takes a file:// URL (Linux desktop entries pass %U) and refuses other URLs', () => {
    const p = resolve('/tmp/my show.cueshow')
    expect(showFileFromOsArgs(['app', pathToFileURL(p).href])).toBe(p)
    expect(showFileFromOsArgs(['app', 'https://example.com/a.cueshow'])).toBeNull()
    expect(showFileFromOsArgs(['app', 'smb://host/share/a.cueshow'])).toBeNull()
  })

  it('--show wins over an OS argument, which wins over CUE_SHOW', () => {
    expect(showPathFromArgs(['app', 'a.cueshow', '--show', 'b.cueshow'], { CUE_SHOW: 'c.cueshow' })).toBe('b.cueshow')
    expect(showPathFromArgs(['app', 'a.cueshow'], { CUE_SHOW: 'c.cueshow' })).toBe('a.cueshow')
  })

  it('only .cueshow names count; relative paths resolve against the launching directory', () => {
    expect(isShowFileName('/a/b.cueshow')).toBe(true)
    expect(isShowFileName('/a/b.cueshow.exe')).toBe(false)
    expect(absoluteShowPath('s/a.cueshow', resolve('/work'))).toBe(resolve('/work', 's/a.cueshow'))
    expect(absoluteShowPath(resolve('/abs/a.cueshow'), resolve('/work'))).toBe(resolve('/abs/a.cueshow'))
  })
})

describe('openPath', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cue-os-open-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function setup(unsaved: UnsavedAnswer, drop = false) {
    const store = new ShowStore(createShow('Running show'))
    const log: string[] = []
    const actions = createShowActions({
      store,
      engine: { stopAll: () => log.push('stopAll'), status: () => ({ instances: [] }) },
      dialogs: {
        pickOpenPath: () => Promise.reject(new Error('openPath must not show the open dialog')),
        pickSavePath: () => Promise.resolve(null),
        confirmUnsaved: (_name, detail) => {
          log.push(detail === undefined ? 'asked' : `asked | ${detail}`)
          return Promise.resolve(unsaved)
        },
        confirmStopRunning: () => Promise.reject(new Error('nothing is running in these tests')),
        confirmDropUnapplied: (note, opening) => {
          log.push(`open ${opening ?? '?'} without them? ${note === UNCONFIRMED_NOTE ? 'unconfirmed' : note === UNAPPLIED_NOTE ? 'unapplied' : note}`)
          return Promise.resolve(drop)
        },
      },
    })
    return { store, log, actions }
  }

  it('validates the file before replacing anything; a bad file leaves the running show alone', async () => {
    const bad = join(dir, 'bad.cueshow')
    await writeFile(bad, '{"not": "a show"}')
    const { store, log, actions } = setup('cancel')
    const before = store.get()
    const result = await actions.openPath(bad)
    expect(result.ok).toBe(false)
    expect(store.get()).toEqual(before)
    expect(log).toEqual([])
  })

  it('opens a valid show without a dialog when nothing is unsaved', async () => {
    const good = join(dir, 'good.cueshow')
    await writeFile(good, serializeShow(createShow('From the OS')))
    const { store, log, actions } = setup('cancel')
    const result = await actions.openPath(good)
    expect(result.ok).toBe(true)
    expect(store.current().name).toBe('From the OS')
    expect(store.path()).toBe(good)
    expect(log).toEqual(['stopAll'])
  })

  it('asks about unsaved changes first; Cancel keeps the running show', async () => {
    const good = join(dir, 'good.cueshow')
    await writeFile(good, serializeShow(createShow('From the OS')))
    const { store, log, actions } = setup('cancel')
    const edited = { ...store.current(), name: 'Edited' }
    expect(store.replace(edited).ok).toBe(true)
    expect(await actions.openPath(good)).toEqual({ ok: false, canceled: true })
    expect(store.current().name).toBe('Edited')
    expect(log).toEqual(['asked'])
  })
})

describe('openPath when the control window still holds edits', () => {
  let dir: string
  let good: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cue-os-open-edits-'))
    good = join(dir, 'good.cueshow')
    await writeFile(good, serializeShow(createShow('From the OS')))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function setup(o: { unsaved?: UnsavedAnswer; drop?: boolean; running?: boolean }) {
    const store = new ShowStore(createShow('Current show'))
    const log: string[] = []
    const actions = createShowActions({
      store,
      engine: { stopAll: () => log.push('stopAll'), status: () => ({ instances: o.running === true ? ['cue-a'] : [] }) },
      dialogs: {
        pickOpenPath: () => Promise.reject(new Error('openPath must not show the open dialog')),
        pickSavePath: () => Promise.resolve(null),
        confirmUnsaved: (_name, detail) => {
          log.push(`unsaved? ${detail ?? '-'}`)
          return Promise.resolve(o.unsaved ?? 'cancel')
        },
        confirmStopRunning: ({ nextName, note }) => {
          log.push(`stop running? next=${nextName ?? '-'} note=${note ?? '-'}`)
          return Promise.resolve('cancel')
        },
        confirmDropUnapplied: (note, opening) => {
          log.push(`open "${opening ?? '?'}" without them? ${note}`)
          return Promise.resolve(o.drop ?? false)
        },
      },
    })
    return { store, log, actions }
  }

  it('unconfirmed edits on a saved, idle show: asks, and Cancel keeps the current show', async () => {
    const { store, log, actions } = setup({})
    expect(await actions.openPath(good, { unconfirmed: true })).toEqual({ ok: false, canceled: true })
    expect(store.current().name).toBe('Current show')
    expect(log).toEqual([`open "From the OS" without them? ${UNCONFIRMED_NOTE}`])
  })

  it('refused edits on a saved, idle show: asks; the operator may open without them', async () => {
    const { store, log, actions } = setup({ drop: true })
    expect((await actions.openPath(good, { unapplied: true })).ok).toBe(true)
    expect(store.current().name).toBe('From the OS')
    expect(log).toEqual([`open "From the OS" without them? ${UNAPPLIED_NOTE}`, 'stopAll'])
  })

  it('a dirty show: still ONE question, which says some changes are missing', async () => {
    const { store, log, actions } = setup({ unsaved: 'cancel' })
    expect(store.replace({ ...store.current(), name: 'Edited' }).ok).toBe(true)
    expect(await actions.openPath(good, { unconfirmed: true })).toEqual({ ok: false, canceled: true })
    expect(store.current().name).toBe('Edited')
    expect(log).toEqual([`unsaved? ${UNCONFIRMED_NOTE} Save the rest first?`])
  })

  it('a running show: the stop question carries the note', async () => {
    const { store, log, actions } = setup({ running: true })
    expect(await actions.openPath(good, { unconfirmed: true })).toEqual({ ok: false, canceled: true })
    expect(store.current().name).toBe('Current show')
    expect(log).toEqual([`stop running? next=From the OS note=${UNCONFIRMED_NOTE}`])
  })

  it('a bad file is refused before any question, whatever the window holds', async () => {
    const bad = join(dir, 'bad.cueshow')
    await writeFile(bad, '{"not": "a show"}')
    const { log, actions } = setup({})
    expect((await actions.openPath(bad, { unconfirmed: true })).ok).toBe(false)
    expect(log).toEqual([])
  })
})

describe('--demo', () => {
  it('opens the bundled demo unless --show names another show', () => {
    expect(showPathFromArgs(['app', '--demo'], { CUE_SHOW: 'c.cueshow' }, '/res/examples/demo.cueshow')).toBe('/res/examples/demo.cueshow')
    expect(showPathFromArgs(['app', '--demo', '--show', 'b.cueshow'], {}, '/res/examples/demo.cueshow')).toBe('b.cueshow')
    expect(showPathFromArgs(['app', '--demo'], {})).toBeNull()
  })
})

describe('shows on other machines are refused when the OS hands them over', () => {
  it('a file:// URL with a host (Windows would turn it into a UNC path and authenticate to the host)', () => {
    expect(showFileFromOsArgs(['app', 'file://fileserver/share/show.cueshow'])).toBeNull()
    expect(showFileFromOsArgs(['app', 'file://192.0.2.7/c$/show.cueshow'])).toBeNull()
    expect(showFileFromOsArgs(['app', 'FILE://fileserver/share/show.cueshow'])).toBeNull()
  })

  it('a local file:// URL, with no host or "localhost", is accepted', () => {
    const local = resolve(tmpdir(), 'local show.cueshow')
    const url = pathToFileURL(local).href // file:///...
    expect(showFileFromOsArgs(['app', url])).toBe(fileURLToPath(url))
    expect(showFileFromOsArgs(['app', url.replace(/^file:\/\//, 'file://localhost')])).toBe(fileURLToPath(url))
  })

  it('UNC and device paths, with either slash', () => {
    for (const p of [String.raw`\\fileserver\share\show.cueshow`, '//fileserver/share/show.cueshow', String.raw`\\?\UNC\fileserver\share\show.cueshow`, String.raw`\/fileserver/share/show.cueshow`]) {
      expect(isRemotePath(p), p).toBe(true)
      expect(showFileFromOsArgs(['app', p]), p).toBeNull()
    }
    expect(isRemotePath(String.raw`C:\Shows\a.cueshow`)).toBe(false)
    expect(isRemotePath('/home/me/a.cueshow')).toBe(false)
    expect(isRemotePath('relative/a.cueshow')).toBe(false)
  })
})
