// media.pick(kind) (DESIGN.md 6): a native open dialog filtered to what the media protocol serves
// for that kind, then a bounded probe of duration and size. A file that will not probe still
// returns a ref (with nulls), so the operator can use it and the player reports at show time.

import type { MediaKind, MediaRef } from '../../shared/schema'
import { MAX_TIME_MS } from '../../shared/schema'
import type { Logger } from '../context'
import { SERVABLE_EXTENSIONS } from '../mediaProtocol'
import type { ProbeResult } from './router'

export const PROBE_TIMEOUT_MS = 8_000

export interface FileFilter {
  name: string
  extensions: string[]
}

export interface PickDeps {
  /** Returns the chosen absolute path, or null when cancelled. */
  showOpenDialog(options: { title: string; filters: FileFilter[] }): Promise<string | null>
  /** Probe an absolute path; must resolve (never reject) within about `timeoutMs`. */
  probe(absPath: string, kind: MediaKind, timeoutMs: number): Promise<ProbeResult>
  toStored(absPath: string): string
  log: Logger
}

const LABELS: Record<MediaKind, string> = { audio: 'Audio', video: 'Video', image: 'Images' }

/** Dialog filters built from the protocol's own extension lists, so the two can never disagree. */
export function filtersFor(kind: MediaKind): FileFilter[] {
  const extensions = [...SERVABLE_EXTENSIONS[kind]].map((e) => e.slice(1)).sort()
  return [{ name: LABELS[kind], extensions }]
}

function cleanDuration(ms: number | null): number | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null
  return Math.min(MAX_TIME_MS, Math.round(ms))
}

export async function pickMedia(kind: MediaKind, deps: PickDeps): Promise<MediaRef | null> {
  const absPath = await deps.showOpenDialog({ title: `Choose ${kind === 'image' ? 'an image' : `a ${kind} file`}`, filters: filtersFor(kind) })
  if (absPath === null) return null
  let probed: ProbeResult = { durationMs: null, width: null, height: null, error: null }
  try {
    probed = await deps.probe(absPath, kind, PROBE_TIMEOUT_MS)
  } catch (err) {
    deps.log.error(`probing ${absPath} failed`, err)
  }
  if (probed.error !== null) deps.log.warn(`could not probe ${absPath}: ${probed.error}`)
  return {
    path: deps.toStored(absPath),
    kind,
    durationMs: kind === 'image' ? null : cleanDuration(probed.durationMs),
    width: kind === 'audio' ? null : probed.width,
    height: kind === 'audio' ? null : probed.height,
  }
}
