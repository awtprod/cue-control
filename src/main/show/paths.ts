import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Show } from '../../shared/schema'

/** The absolute file a stored media path points at, or null when it is relative and the show is untitled. */
export function resolveMediaPath(stored: string, showFilePath: string | null): string | null {
  if (isAbsolute(stored)) return resolve(stored)
  if (showFilePath === null) return null
  return resolve(dirname(showFilePath), stored)
}

/** How to store an absolute media path: relative (with forward slashes) when inside the show folder, else absolute. */
export function toStoredMediaPath(absolute: string, showFilePath: string | null): string {
  if (showFilePath === null) return absolute
  const rel = relative(dirname(showFilePath), absolute)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return absolute
  return rel.split(sep).join('/')
}

/** Rewrite every media path so it still points at the same file after the show file moves. */
export function rebaseMediaPaths(show: Show, fromFile: string | null, toFile: string): Show {
  const next = structuredClone(show)
  for (const scene of next.scenes) {
    for (const cue of scene.cues) {
      if (cue.type === 'light' || cue.media === null) continue
      const abs = resolveMediaPath(cue.media.path, fromFile)
      if (abs !== null) cue.media.path = toStoredMediaPath(abs, toFile)
    }
  }
  return next
}
