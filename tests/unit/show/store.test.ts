import { mkdtemp, readdir, readFile, rm, stat, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAudioCue, createShow } from '../../../src/shared/defaults'
import { parseShowJson, serializeShow } from '../../../src/shared/load'
import { MAX_SHOW_FILE_BYTES, SaveSupersededError, ShowStore, ShowTooLargeError } from '../../../src/main/show'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-store-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function withMedia(path: string) {
  const show = createShow('Media show')
  show.scenes[0]!.cues.push(createAudioCue({ media: { path, kind: 'audio', durationMs: 1_000, width: null, height: null } }))
  return show
}

describe('ShowStore', () => {
  it('replace validates: a bad payload is rejected and the current show is untouched', () => {
    const store = new ShowStore()
    const before = store.get()
    const events: string[] = []
    store.on('changed', () => events.push('changed'))
    const bad = { ...before.show, version: 7 }
    const result = store.replace(bad)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toMatch(/Unsupported show file version 7/)
    expect(store.get()).toEqual(before)
    expect(events).toEqual([])
  })

  it('tracks dirty: replace with a change marks dirty, an identical payload does not, save clears it', async () => {
    const store = new ShowStore()
    const dirty: boolean[] = []
    store.on('dirty', (d) => dirty.push(d))
    expect(store.replace(structuredClone(store.current())).ok).toBe(true)
    expect(store.isDirty()).toBe(false)
    store.replace({ ...store.current(), name: 'Renamed' })
    expect(store.get().dirty).toBe(true)
    await store.saveAs(join(dir, 'a.cueshow'))
    expect(store.get().dirty).toBe(false)
    expect(dirty).toEqual([true, false])
  })

  it('save writes atomically, leaves no temp files, and the file reopens to the same show', async () => {
    const store = new ShowStore()
    store.replace({ ...store.current(), name: 'Saved' })
    const path = join(dir, 'show.cueshow')
    await store.saveAs(path)
    store.replace({ ...store.current(), name: 'Saved again' })
    await store.save()
    expect(await readdir(dir)).toEqual(['show.cueshow'])
    const reopened = new ShowStore()
    await reopened.open(path)
    expect(reopened.current()).toEqual(store.current())
    expect(reopened.path()).toBe(path)
  })

  it('a failed save leaves the previous file intact and the show still dirty', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return // permission bits do not bind here
    const store = new ShowStore()
    const path = join(dir, 'show.cueshow')
    await store.saveAs(path)
    const original = await readFile(path, 'utf8')
    store.replace({ ...store.current(), name: 'Unsaveable' })
    await chmod(dir, 0o500)
    try {
      await expect(store.save()).rejects.toThrow()
    } finally {
      await chmod(dir, 0o700)
    }
    expect(await readFile(path, 'utf8')).toBe(original)
    expect(store.isDirty()).toBe(true)
    expect(await readdir(dir)).toEqual(['show.cueshow'])
  })

  it('open refuses a broken file and keeps the current show', async () => {
    const store = new ShowStore()
    const before = store.get()
    const path = join(dir, 'bad.cueshow')
    await writeFile(path, JSON.stringify({ version: 99 }))
    await expect(store.open(path)).rejects.toThrow(/Unsupported show file version 99/)
    expect(store.get()).toEqual(before)
  })

  it('save without a path asks for Save As', async () => {
    await expect(new ShowStore().save()).rejects.toThrow(/Save As/)
  })

  it('saveAs into another folder re-points relative media paths at the same files', async () => {
    const path = join(dir, 'show.cueshow')
    await writeFile(path, serializeShow(withMedia('media/a.wav')))
    const store = new ShowStore()
    await store.open(path)
    await store.saveAs(join(dir, 'sub', '..', 'other.cueshow'))
    const cue = store.current().scenes[0]!.cues[0]
    expect(cue?.type === 'audio' && cue.media?.path).toBe('media/a.wav')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(dir, 'deeper'))
    await store.saveAs(join(dir, 'deeper', 'moved.cueshow'))
    const moved = store.current().scenes[0]!.cues[0]
    expect(moved?.type === 'audio' && moved.media?.path).toBe(join(dir, 'media', 'a.wav'))
  })

  it('a save that finishes after New does not give the new show the old path or mark it saved', async () => {
    let release: () => void = () => undefined
    const writes: string[] = []
    const store = new ShowStore(undefined, {
      writeFile: async (path) => {
        writes.push(path)
        await new Promise<void>((r) => (release = r))
      },
    })
    store.replace({ ...store.current(), name: 'Old show' })
    const saving = store.saveAs(join(dir, 'old.cueshow'))
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    store.newShow('New show')
    store.replace({ ...store.current(), name: 'New show, edited' })
    release()
    await saving
    expect(store.path()).toBeNull()
    expect(store.current().name).toBe('New show, edited')
    expect(store.isDirty()).toBe(true)
  })

  it('a save that finishes after Open does not overwrite the opened show\'s state', async () => {
    const other = join(dir, 'other.cueshow')
    await writeFile(other, serializeShow(withMedia('x.wav')))
    let release: () => void = () => undefined
    const store = new ShowStore(undefined, {
      writeFile: async () => {
        await new Promise<void>((r) => (release = r))
      },
    })
    store.replace({ ...store.current(), name: 'Unsaved' })
    const saving = store.saveAs(join(dir, 'old.cueshow'))
    await store.open(other)
    release()
    await saving
    expect(store.path()).toBe(other)
    expect(store.current().name).toBe('Media show')
    expect(store.isDirty()).toBe(false)
  })

  it('load validates without touching the current show; adopt swaps', async () => {
    const path = join(dir, 'x.cueshow')
    await writeFile(path, serializeShow(withMedia('x.wav')))
    const store = new ShowStore()
    const before = store.get()
    const loaded = await store.load(path)
    expect(store.get()).toEqual(before)
    store.adopt(loaded)
    expect(store.path()).toBe(path)
  })

  it('two saves queued back to back, then New: the queued one never writes the new show into the old file', async () => {
    const path = join(dir, 'old.cueshow')
    await writeFile(path, serializeShow(createShow('Old')))
    const writes: string[] = []
    const gates: Array<() => void> = []
    const store = new ShowStore(undefined, {
      writeFile: async (target, data) => {
        writes.push(`${target === path ? 'old' : target} <- ${(JSON.parse(data) as { name: string }).name}`)
        await new Promise<void>((r) => gates.push(r))
      },
    })
    await store.open(path)
    const first = store.save()
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    store.replace({ ...store.current(), name: 'Old edited' })
    const second = store.save()
    store.newShow('Brand new')
    gates.shift()?.()
    await first
    await expect(second).rejects.toThrow(SaveSupersededError)
    expect(writes).toEqual(['old <- Old'])
    expect(store.path()).toBeNull()
    expect(store.current().name).toBe('Brand new')
  })

  it('a queued save writes the show as it was when the save was requested', async () => {
    const path = join(dir, 'old.cueshow')
    await writeFile(path, serializeShow(createShow('Old')))
    const writes: string[] = []
    const gates: Array<() => void> = []
    const store = new ShowStore(undefined, {
      writeFile: async (_target, data) => {
        writes.push((JSON.parse(data) as { name: string }).name)
        await new Promise<void>((r) => gates.push(r))
      },
    })
    await store.open(path)
    store.replace({ ...store.current(), name: 'One' })
    const first = store.save()
    store.replace({ ...store.current(), name: 'Two' })
    const second = store.save()
    store.replace({ ...store.current(), name: 'Three' })
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    gates.shift()?.()
    await first
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    gates.shift()?.()
    await second
    expect(writes).toEqual(['One', 'Two'])
    expect(store.isDirty()).toBe(true) // 'Three' was never saved
  })

  it('two queued Save As into different folders: file and in-memory media paths both stay right, and the show is clean', async () => {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(dir, 'sub'))
    await mkdir(join(dir, 'other'))
    const path = join(dir, 'p.cueshow')
    await writeFile(path, serializeShow(withMedia('sub/m.wav')))
    const gates: Array<() => void> = []
    const store = new ShowStore(undefined, {
      writeFile: async (target, data) => {
        await new Promise<void>((r) => gates.push(r))
        await writeFile(target, data)
      },
    })
    await store.open(path)
    const first = store.saveAs(join(dir, 'sub', 'q.cueshow'))
    const second = store.saveAs(join(dir, 'other', 'r.cueshow'))
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    gates.shift()?.()
    await first
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    gates.shift()?.()
    await second
    const mediaOf = (show: { scenes: Array<{ cues: Array<{ type: string; media?: { path: string } | null }> }> }) =>
      show.scenes[0]?.cues[0]?.media?.path
    expect(mediaOf(parseShowJson(await readFile(join(dir, 'sub', 'q.cueshow'), 'utf8')))).toBe('m.wav')
    expect(mediaOf(parseShowJson(await readFile(join(dir, 'other', 'r.cueshow'), 'utf8')))).toBe(join(dir, 'sub', 'm.wav'))
    expect(store.path()).toBe(join(dir, 'other', 'r.cueshow'))
    expect(mediaOf(store.current())).toBe(join(dir, 'sub', 'm.wav'))
    expect(store.isDirty()).toBe(false)
  })
})

describe('a save never writes a file Open would refuse (16 MB)', () => {
  /** A valid show whose indented JSON is over the limit while its compact JSON is `compactBytes` or so. */
  function bigShow(noteBytes: number, cues = 4) {
    const show = createShow('Big show')
    for (let i = 0; i < cues; i++) show.scenes[0]!.cues.push(createAudioCue({ notes: 'n'.repeat(Math.ceil(noteBytes / cues)) }))
    return show
  }
  /** Many small cues: indentation makes the indented form much larger than the compact one. */
  function wideShow(cues: number) {
    const show = createShow('Wide show')
    for (let i = 0; i < cues; i++) show.scenes[0]!.cues.push(createAudioCue())
    return show
  }

  it('falls back to compact JSON when the indented form is too large, and the file opens again', async () => {
    const target = join(dir, 'wide.cueshow')
    let cues = 9_000
    let show = wideShow(cues)
    // Grow until indentation alone pushes the file past the limit.
    while (Buffer.byteLength(serializeShow(show)) <= MAX_SHOW_FILE_BYTES) show = wideShow((cues *= 2))
    expect(Buffer.byteLength(JSON.stringify(show))).toBeLessThan(MAX_SHOW_FILE_BYTES)

    const store = new ShowStore(show)
    await store.saveAs(target)
    expect((await stat(target)).size).toBeLessThanOrEqual(MAX_SHOW_FILE_BYTES)
    expect(store.isDirty()).toBe(false)
    const reopened = new ShowStore()
    await reopened.open(target)
    expect(reopened.current()).toEqual(store.current())
    expect(reopened.isDirty()).toBe(false)
  }, 60_000)

  it('re-saves a compact show exactly at the UTF-8 byte limit and refuses one extra byte', async () => {
    const target = join(dir, 'boundary.cueshow')
    const show = createShow('Café')
    show.name += 'x'.repeat(MAX_SHOW_FILE_BYTES - Buffer.byteLength(JSON.stringify(show)))
    await writeFile(target, JSON.stringify(show))
    const store = new ShowStore()
    await store.open(target)
    await store.save()
    expect((await stat(target)).size).toBe(MAX_SHOW_FILE_BYTES)
    await store.open(target)
    expect(store.current().name === show.name).toBe(true)
    expect(store.replace({ ...show, name: show.name + 'x' }).ok).toBe(true)
    await expect(store.save()).rejects.toBeInstanceOf(ShowTooLargeError)
    expect(store.isDirty()).toBe(true)
    expect((await stat(target)).size).toBe(MAX_SHOW_FILE_BYTES)
  })

  it('refuses a show that is too large even compact: nothing is written, the old file and the dirty flag stay', async () => {
    const target = join(dir, 'show.cueshow')
    const store = new ShowStore(createShow('Small show'))
    await store.saveAs(target)
    const onDisk = await readFile(target, 'utf8')

    expect(store.replace(bigShow(MAX_SHOW_FILE_BYTES)).ok).toBe(true)
    expect(store.isDirty()).toBe(true)
    await expect(store.save()).rejects.toThrow(/Not saved: the show would be 16\.\d MB on disk, and show files are at most 16 MB/)
    await expect(store.save()).rejects.toBeInstanceOf(ShowTooLargeError)
    expect(await readFile(target, 'utf8')).toBe(onDisk)
    expect(await readdir(dir)).toEqual(['show.cueshow']) // no temp file left either
    expect(store.isDirty()).toBe(true)
    expect(store.path()).toBe(target)

    // Save As is refused the same way and does not move the show to the new path.
    const other = join(dir, 'other.cueshow')
    await expect(store.saveAs(other)).rejects.toBeInstanceOf(ShowTooLargeError)
    expect(await readdir(dir)).toEqual(['show.cueshow'])
    expect(store.path()).toBe(target)

    // Made smaller again, it saves; the save queue was not poisoned by the refusals.
    expect(store.replace(createShow('Small again')).ok).toBe(true)
    await store.save()
    expect(store.isDirty()).toBe(false)
    expect(parseShowJson(await readFile(target, 'utf8')).name).toBe('Small again')
  }, 60_000)

  it('the size is checked before the writer is called', async () => {
    const writes: string[] = []
    const store = new ShowStore(bigShow(MAX_SHOW_FILE_BYTES), { writeFile: (path) => (writes.push(path), Promise.resolve()) })
    await expect(store.saveAs(join(dir, 'never.cueshow'))).rejects.toBeInstanceOf(ShowTooLargeError)
    expect(writes).toEqual([])
    expect(store.path()).toBeNull()
  }, 60_000)

  it('an existing compact file under the limit that an older version could only re-save too large still saves and reopens', async () => {
    // Persisted old data: written compact (by hand or another tool), opened, edited, saved.
    const target = join(dir, 'old.cueshow')
    let cues = 9_000
    let show = wideShow(cues)
    while (Buffer.byteLength(serializeShow(show)) <= MAX_SHOW_FILE_BYTES) show = wideShow((cues *= 2))
    await writeFile(target, JSON.stringify(show))
    const store = new ShowStore()
    await store.open(target)
    expect(store.replace({ ...store.current(), name: 'Edited old show' }).ok).toBe(true)
    await store.save()
    expect(store.isDirty()).toBe(false)
    const reopened = new ShowStore()
    await reopened.open(target)
    expect(reopened.current().name).toBe('Edited old show')
  }, 60_000)
})
