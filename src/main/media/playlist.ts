// Playlist folders (DESIGN.md 3, 6): main lists the audio files of a playlist cue's folder. Only the
// folder's own files (not sub-folders), only audio extensions the protocol serves, no hidden files,
// in name order, at most MAX_PLAYLIST_TRACKS. No Electron imports: unit tested against a temp dir.

import type { Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { compareTrackNames, MAX_PLAYLIST_TRACKS } from '../../shared/playlist'
import { AUDIO_EXTENSIONS, playlistTrackTarget } from '../mediaProtocol'

export type FolderListing = { ok: true; files: string[]; truncated: boolean } | { ok: false; error: string }

/** Folder reads are bounded: a network folder that hangs must not hold a GO (or the Inspector) for ever. */
export const LIST_TIMEOUT_MS = 8_000

export interface ListDeps {
  readdir(path: string): Promise<Dirent[]>
  stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean }>
  realpath(path: string): Promise<string>
}

const fsDeps: ListDeps = {
  readdir: (path) => readdir(path, { withFileTypes: true }),
  stat: (path) => stat(path),
  realpath: (path) => realpath(path),
}

/** True for a file name a playlist plays: not hidden, with an audio extension. */
export function isPlaylistFileName(name: string): boolean {
  return !name.startsWith('.') && AUDIO_EXTENSIONS.includes(extname(name).toLowerCase())
}

function describe(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'Folder not found'
  if (code === 'EACCES' || code === 'EPERM') return 'The folder cannot be read (permission denied)'
  return `The folder cannot be read (${err instanceof Error ? err.message : String(err)})`
}

/** The playable files of `absFolder` (absolute paths, name order). Never rejects. */
export async function listPlaylistFolder(absFolder: string, deps: ListDeps = fsDeps, timeoutMs = LIST_TIMEOUT_MS): Promise<FolderListing> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<FolderListing>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: `The folder did not answer within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs)
  })
  try {
    return await Promise.race([list(absFolder, deps), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function list(absFolder: string, deps: ListDeps): Promise<FolderListing> {
  try {
    const info = await deps.stat(absFolder)
    if (!info.isDirectory()) return { ok: false, error: 'Not a folder' }
    const entries = await deps.readdir(absFolder)
    const names: string[] = []
    let realFolder: string | null = null
    for (const e of entries) {
      if (!isPlaylistFileName(e.name)) continue
      if (e.isFile()) names.push(e.name)
      else if (e.isSymbolicLink()) {
        // A link counts only when it leads to an audio file inside this folder (its real path): never
        // to a folder, another kind of file, or anywhere else on the disk. cue-media:// looks again
        // when a track is requested.
        realFolder ??= await deps.realpath(absFolder)
        if ((await playlistTrackTarget(join(absFolder, e.name), absFolder, realFolder, deps)) !== null) names.push(e.name)
      }
    }
    names.sort(compareTrackNames)
    const truncated = names.length > MAX_PLAYLIST_TRACKS
    return { ok: true, files: names.slice(0, MAX_PLAYLIST_TRACKS).map((n) => join(absFolder, n)), truncated }
  } catch (err) {
    return { ok: false, error: describe(err) }
  }
}
