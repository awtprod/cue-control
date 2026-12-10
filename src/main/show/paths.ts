import { dirname, isAbsolute, relative, resolve, sep, type PlatformPath } from 'node:path'
import { cuePath, withCuePath, type Show } from '../../shared/schema'

const native = { dirname, isAbsolute, resolve }

/**
 * The absolute file a stored media path points at, or null when it is relative and the show is untitled.
 * `rules`: another platform's path rules (path.win32), for reasoning about its paths; default: this one's.
 */
export function resolveMediaPath(stored: string, showFilePath: string | null, rules: Pick<PlatformPath, 'dirname' | 'isAbsolute' | 'resolve'> = native): string | null {
  if (rules.isAbsolute(stored)) return rules.resolve(stored)
  if (showFilePath === null) return null
  return rules.resolve(rules.dirname(showFilePath), stored)
}

/** How to store an absolute media path: relative (with forward slashes) when inside the show folder, else absolute. */
export function toStoredMediaPath(absolute: string, showFilePath: string | null): string {
  if (showFilePath === null) return absolute
  const rel = relative(dirname(showFilePath), absolute)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return absolute
  return rel.split(sep).join('/')
}

/** Rewrite every media path (and the script's) so it still points at the same file after the show file moves. */
export function rebaseMediaPaths(show: Show, fromFile: string | null, toFile: string): Show {
  const next = structuredClone(show)
  for (const scene of next.scenes) {
    // Media files and playlist folders follow the same rule.
    scene.cues = scene.cues.map((cue) => {
      const stored = cuePath(cue)
      const abs = stored === null ? null : resolveMediaPath(stored, fromFile)
      return abs === null ? cue : withCuePath(cue, toStoredMediaPath(abs, toFile))
    })
  }
  // The script is stored by the same rule as media.
  if (next.script !== null) {
    const abs = resolveMediaPath(next.script.path, fromFile)
    if (abs !== null) next.script.path = toStoredMediaPath(abs, toFile)
  }
  return next
}
