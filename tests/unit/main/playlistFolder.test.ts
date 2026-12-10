import type { Dirent } from 'node:fs'
// Playlist folders in main (DESIGN.md 3, 6): listing a folder, and serving exactly its audio files
// through cue-media:// while the show (or a live cue) names the folder.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'
import { listPlaylistFolder } from '../../../src/main/media/playlist'
import { checkMedia } from '../../../src/main/mediaCheck'
import { handleMediaRequest, MediaRegistry } from '../../../src/main/mediaProtocol'
import { MediaTrust } from '../../../src/main/mediaTrust'
import { rebaseMediaPaths, resolveMediaPath } from '../../../src/main/show/paths'
import { createPlaylistCue, createShow } from '../../../src/shared/defaults'
import { MAX_PLAYLIST_TRACKS } from '../../../src/shared/playlist'

let dir: string
const music = () => join(dir, 'music')
/** Symbolic links need a privilege on Windows: the link tests skip where they cannot be made. */
let canLink = true
const link = async (target: string, path: string) => {
  try {
    await symlink(target, path)
  } catch {
    canLink = false
  }
}
const needLinks = (ctx: TestContext) => {
  if (!canLink) ctx.skip()
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-playlist-'))
  await mkdir(music())
  for (const f of ['10 Finale.mp3', '2 Song.wav', '1 Intro.flac', 'cover.jpg', 'notes.txt', '.hidden.mp3', 'clip.mp4']) await writeFile(join(music(), f), 'x')
  await mkdir(join(music(), 'sub.mp3')) // a folder named like a track is not a track
  await writeFile(join(music(), 'sub.mp3', 'deep.mp3'), 'x')
  await mkdir(join(dir, 'empty'))
  await writeFile(join(dir, 'outside.mp3'), 'x')
  await writeFile(join(dir, 'secret.txt'), 'not for the audio window')
  // Links named like tracks. Only the first leads to an audio file inside the folder.
  await link(join(music(), '2 Song.wav'), join(music(), 'Link.ogg'))
  await link(join(dir, 'secret.txt'), join(music(), 'innocent.mp3')) // outside, and not audio
  await link(join(dir, 'outside.mp3'), join(music(), 'elsewhere.mp3')) // audio, but outside the folder
  await link(join(music(), 'notes.txt'), join(music(), 'notes.mp3')) // inside, but not audio
  await link(join(music(), 'sub.mp3'), join(music(), 'folder-link.mp3')) // a folder
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function showWith(folder: string | null) {
  const show = createShow()
  show.scenes[0]!.cues.push(createPlaylistCue({ id: 'p', folder }))
  return show
}

describe('listPlaylistFolder', () => {
  it('lists the audio files of the folder itself, in name order: no hidden files, no sub-folders, no other types', async () => {
    const r = await listPlaylistFolder(music())
    expect(r).toEqual({ ok: true, truncated: false, files: ['1 Intro.flac', '2 Song.wav', '10 Finale.mp3', ...(canLink ? ['Link.ogg'] : [])].map((f) => join(music(), f)) })
  })

  it('a link counts only when its real target is an audio file inside the folder', async (ctx) => {
    needLinks(ctx)
    const r = await listPlaylistFolder(music())
    if (!r.ok) throw new Error(r.error)
    const names = r.files.map((f) => f.slice(music().length + 1))
    expect(names).toContain('Link.ogg')
    for (const n of ['innocent.mp3', 'elsewhere.mp3', 'notes.mp3', 'folder-link.mp3']) expect(names).not.toContain(n)
  })

  it('a missing folder, a file and an empty folder say so', async () => {
    expect(await listPlaylistFolder(join(dir, 'nope'))).toEqual({ ok: false, error: 'Folder not found' })
    expect(await listPlaylistFolder(join(dir, 'outside.mp3'))).toEqual({ ok: false, error: 'Not a folder' })
    expect(await listPlaylistFolder(join(dir, 'empty'))).toEqual({ ok: true, files: [], truncated: false })
  })

  it('a folder that does not answer in time fails instead of holding the GO', async () => {
    const hang = { readdir: () => new Promise<never>(() => undefined), stat: () => Promise.resolve({ isFile: () => false, isDirectory: () => true }), realpath: (p: string) => Promise.resolve(p) }
    expect(await listPlaylistFolder('/slow', hang, 20)).toEqual({ ok: false, error: 'The folder did not answer within 0 s' })
  })

  it('stops at MAX_PLAYLIST_TRACKS and says it did', async () => {
    const names = Array.from({ length: MAX_PLAYLIST_TRACKS + 5 }, (_, i) => `${i}.mp3`)
    const deps = {
      readdir: () => Promise.resolve(names.map((name) => ({ name, isFile: () => true, isSymbolicLink: () => false }) as unknown as Dirent)),
      stat: () => Promise.resolve({ isFile: () => false, isDirectory: () => true }),
      realpath: (p: string) => Promise.resolve(p),
    }
    const r = await listPlaylistFolder('/big', deps)
    expect(r.ok && r.files.length).toBe(MAX_PLAYLIST_TRACKS)
    expect(r.ok && r.truncated).toBe(true)
  })
})

describe('cue-media:// for playlist folders', () => {
  it('serves the listed audio files of a folder the show names, and nothing else', async () => {
    const registry = new MediaRegistry()
    const showFile = join(dir, 'show.cueshow')
    registry.update(showWith('music'), showFile)
    expect(registry.allowsFolder(music())).toBe(true)
    const listing = await listPlaylistFolder(music())
    if (!listing.ok) throw new Error(listing.error)
    // A file outside the folder and a non-audio file are left out even when offered.
    const served = registry.playlistFiles(music(), [...listing.files, join(dir, 'outside.mp3'), join(music(), 'cover.jpg')])!
    expect(served.map((s) => s.absPath)).toEqual(listing.files)
    const res = await handleMediaRequest(new Request(served[0]!.url), registry)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('audio/flac')
    // A token for the deep file, the cover or the outside file is never valid.
    for (const p of [join(music(), 'sub.mp3', 'deep.mp3'), join(music(), 'cover.jpg'), join(dir, 'outside.mp3')]) {
      expect((await handleMediaRequest(new Request(`cue-media://media/${registry.tokenForPath(p)}`), registry)).status).toBe(404)
    }
  })

  it('serves a listed track only while it really is an audio file in the folder: a link swapped in later is refused', async (ctx) => {
    needLinks(ctx)
    const folder = join(dir, 'swap')
    await mkdir(folder)
    await writeFile(join(folder, 'track.mp3'), 'audio')
    await writeFile(join(folder, 'other.mp3'), 'audio')
    const registry = new MediaRegistry()
    registry.update(showWith('swap'), join(dir, 'show.cueshow'))
    const listing = await listPlaylistFolder(folder)
    if (!listing.ok) throw new Error(listing.error)
    const served = registry.playlistFiles(folder, listing.files)!
    const url = served.find((s) => s.absPath.endsWith('track.mp3'))!.url
    expect((await handleMediaRequest(new Request(url), registry)).status).toBe(200)
    // Replaced by a link named the same after it was listed: to a text file outside, then to an
    // audio file outside the folder. Neither is read.
    await rm(join(folder, 'track.mp3'))
    await symlink(join(dir, 'secret.txt'), join(folder, 'track.mp3'))
    const res = await handleMediaRequest(new Request(url), registry)
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('Not found')
    await rm(join(folder, 'track.mp3'))
    await symlink(join(dir, 'outside.mp3'), join(folder, 'track.mp3'))
    expect((await handleMediaRequest(new Request(url), registry)).status).toBe(404)
    // A link to another track of the same folder is fine (it is the folder's own audio).
    await rm(join(folder, 'track.mp3'))
    await symlink(join(folder, 'other.mp3'), join(folder, 'track.mp3'))
    expect((await handleMediaRequest(new Request(url), registry)).status).toBe(200)
  })

  it('a folder the show does not name is never listed into the registry; one that leaves the show takes its files with it', () => {
    const registry = new MediaRegistry()
    const showFile = join(dir, 'show.cueshow')
    registry.update(showWith(null), showFile)
    expect(registry.playlistFiles(music(), [join(music(), '1 Intro.flac')])).toBeNull()
    registry.update(showWith('music'), showFile)
    const [file] = registry.playlistFiles(music(), [join(music(), '1 Intro.flac')])!
    expect(registry.lookup(registry.tokenForPath(file!.absPath))).not.toBeNull()
    // Still allowed while a live instance plays it, after the cue was deleted.
    registry.update(showWith(null), showFile, [createPlaylistCue({ folder: 'music' })])
    expect(registry.lookup(registry.tokenForPath(file!.absPath))).not.toBeNull()
    registry.update(showWith(null), showFile)
    expect(registry.lookup(registry.tokenForPath(file!.absPath))).toBeNull()
  })

  it('a folder on a network computer is part of the show\'s network review, and not allowed until trusted', () => {
    const trust = new MediaTrust({ filePath: null, platform: 'win32' })
    const show = showWith('\\\\fileserver\\music\\preshow')
    expect(trust.untrustedHosts(show, 'C:\\shows\\show.cueshow')).toEqual(['fileserver'])
    expect(trust.allows('\\\\fileserver\\music\\preshow', 'C:\\shows\\show.cueshow')).toBe(false)
    const registry = new MediaRegistry(undefined, () => false)
    registry.update(showWith(music()), null)
    expect(registry.allowsFolder(music())).toBe(false)
  })
})

describe('the folder path is a media path everywhere', () => {
  it('media.check reports a playlist folder that is not there', async () => {
    const show = showWith('gone')
    show.scenes[0]!.cues.push(createPlaylistCue({ id: 'ok', folder: 'music' }))
    const showFile = join(dir, 'show.cueshow')
    const r = await checkMedia(show, { resolve: (p) => resolveMediaPath(p, showFile) })
    expect(r.missing).toEqual([{ cueId: 'p', path: 'gone' }])
  })

  it('Save As re-points a relative folder so it still names the same folder', () => {
    const show = showWith('music')
    const out = rebaseMediaPaths(show, join(dir, 'show.cueshow'), join(dir, 'elsewhere', 'show.cueshow')).scenes[0]!.cues[0]!
    expect(out.type === 'playlist' && out.folder).toBe(music()) // outside the new show folder: absolute
    const into = rebaseMediaPaths(showWith(music()), null, join(dir, 'show.cueshow')).scenes[0]!.cues[0]!
    expect(into.type === 'playlist' && into.folder).toBe('music') // inside it: relative
  })
})
