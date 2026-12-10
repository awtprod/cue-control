// Serving playlist tracks on a volume where Node's native realpath fails (some Windows virtual and
// RAM-disk volumes answer EISDIR): a plain file in the folder must still be served, and only a
// symbolic link is ever resolved (DESIGN.md 4.8).
import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const realpathCalls = vi.hoisted(() => ({ paths: [] as string[] }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    realpath: (path: string) => {
      realpathCalls.paths.push(path)
      return Promise.reject(Object.assign(new Error(`EISDIR: illegal operation on a directory, realpath '${path}'`), { code: 'EISDIR' }))
    },
  }
})

const { handleMediaRequest, MediaRegistry, playlistTrackPath } = await import('../../../src/main/mediaProtocol')
const { createPlaylistCue, createShow } = await import('../../../src/shared/defaults')

let dir: string
const folder = () => join(dir, 'music')

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-playlist-serve-'))
  await mkdir(folder())
  await writeFile(join(folder(), 'track.mp3'), 'audio bytes')
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})
beforeEach(() => {
  realpathCalls.paths.length = 0
})

describe('playlist tracks where realpath does not work', () => {
  it('a plain file is served without calling realpath', async () => {
    const registry = new MediaRegistry()
    const show = createShow()
    show.scenes[0]!.cues.push(createPlaylistCue({ id: 'p', folder: 'music' }))
    registry.update(show, join(dir, 'show.cueshow'))
    const [served] = registry.playlistFiles(folder(), [join(folder(), 'track.mp3')])!
    const res = await handleMediaRequest(new Request(served!.url), registry)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('audio bytes')
    expect(realpathCalls.paths).toEqual([])
  })

  it('playlistTrackPath: a plain file is itself; a missing one or a folder is refused; realpath only for links', async () => {
    expect(await playlistTrackPath(join(folder(), 'track.mp3'), folder())).toBe(join(folder(), 'track.mp3'))
    expect(await playlistTrackPath(join(folder(), 'gone.mp3'), folder())).toBeNull()
    expect(await playlistTrackPath(folder(), dir)).toBeNull()
    expect(realpathCalls.paths).toEqual([])

    // A link is resolved through the injected realpath (here: the failing one) and refused.
    const realpath = vi.fn(() => Promise.reject(new Error('EISDIR')))
    const link = { lstat: () => Promise.resolve({ isFile: () => false, isSymbolicLink: () => true }), realpath, stat: () => Promise.resolve({ isFile: () => true }) }
    expect(await playlistTrackPath(join(folder(), 'link.mp3'), folder(), link)).toBeNull()
    expect(realpath).toHaveBeenCalled()
  })
})
