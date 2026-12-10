// media.check (DESIGN.md 6): which media files of the loaded show cannot be read right now, so the
// operator sees a missing file before the show, not when its cue fails. Paths come only from the
// loaded show and are resolved with main's own rule; nothing from a renderer is used as a path.

import { access, constants } from 'node:fs/promises'
import type { MediaCheckResult } from '../shared/ipc'
import { cuePath, type Show } from '../shared/schema'

export const MEDIA_CHECK_TIMEOUT_MS = 3_000
const CONCURRENCY = 16

export interface MediaCheckDeps {
  /** Absolute file for a stored path, or null when it cannot be resolved (relative in an untitled show). */
  resolve: (stored: string) => string | null
  /** Resolves when the file is readable; rejects otherwise. */
  readable?: (absPath: string) => Promise<void>
  timeoutMs?: number
}

export async function checkMedia(show: Show, deps: MediaCheckDeps): Promise<MediaCheckResult> {
  const readable = deps.readable ?? ((p: string) => access(p, constants.R_OK))
  const refs: Array<{ cueId: string; path: string }> = []
  // Media files, and playlist folders (a folder that is not there is missing media too).
  for (const scene of show.scenes) {
    for (const cue of scene.cues) {
      const path = cuePath(cue)
      if (path !== null) refs.push({ cueId: cue.id, path })
    }
  }

  const missing: MediaCheckResult['missing'] = []
  // One stat per distinct file, however many cues use it.
  const byPath = new Map<string, Array<{ cueId: string; path: string }>>()
  for (const ref of refs) {
    const group = byPath.get(ref.path)
    if (group) group.push(ref)
    else byPath.set(ref.path, [ref])
  }
  const paths = [...byPath.keys()]
  let next = 0
  let timedOut = false
  const worker = async () => {
    while (!timedOut && next < paths.length) {
      const stored = paths[next++] as string
      const abs = deps.resolve(stored)
      let ok = false
      if (abs !== null) {
        try {
          await readable(abs)
          ok = true
        } catch {
          ok = false
        }
      }
      if (!ok) missing.push(...(byPath.get(stored) ?? []))
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((done) => {
    timer = setTimeout(() => {
      timedOut = true
      done()
    }, deps.timeoutMs ?? MEDIA_CHECK_TIMEOUT_MS)
  })
  await Promise.race([Promise.all(Array.from({ length: Math.min(CONCURRENCY, paths.length) }, worker)), deadline])
  clearTimeout(timer)
  return { missing: [...missing], complete: !timedOut }
}
