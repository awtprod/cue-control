// media.pick(kind) and media.reprobe(cueId) (DESIGN.md 6): a native open dialog filtered to what
// the media protocol serves for that kind (pick), or a cue's stored ref from the loaded show
// (reprobe), then a bounded probe of duration and size through the audio window. A file that will
// not probe still returns a ref (with nulls), so the operator can use it and read it again later.

import type { ReprobeResult } from '../../shared/ipc'
import type { MediaKind, MediaRef } from '../../shared/schema'
import { MAX_TIME_MS } from '../../shared/schema'
import type { Logger } from '../context'
import { SERVABLE_EXTENSIONS } from '../mediaProtocol'
import type { ProbeResult } from './probeQueue'

export interface FileFilter {
  name: string
  extensions: string[]
}

export interface PickDeps {
  /** Returns the chosen absolute path, or null when cancelled. */
  showOpenDialog(options: { title: string; filters: FileFilter[] }): Promise<string | null>
  /** Probe an absolute path; resolves (never rejects) within a bound of its own. */
  probe(absPath: string, kind: MediaKind): Promise<ProbeResult>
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

/** Probe `absPath` and describe it as a ref stored as `storedPath`. Never rejects. */
async function describe(absPath: string, storedPath: string, kind: MediaKind, deps: Pick<PickDeps, 'probe' | 'log'>): Promise<{ ref: MediaRef; error: string | null }> {
  let probed: ProbeResult
  try {
    probed = await deps.probe(absPath, kind)
  } catch (err) {
    deps.log.error(`probing ${absPath} failed`, err)
    probed = { durationMs: null, width: null, height: null, error: err instanceof Error ? err.message : String(err) }
  }
  if (probed.error !== null) deps.log.warn(`could not probe ${absPath}: ${probed.error}`)
  const ref: MediaRef = {
    path: storedPath,
    kind,
    durationMs: kind === 'image' ? null : cleanDuration(probed.durationMs),
    width: kind === 'audio' ? null : probed.width,
    height: kind === 'audio' ? null : probed.height,
  }
  return { ref, error: probed.error }
}

export async function pickMedia(kind: MediaKind, deps: PickDeps): Promise<MediaRef | null> {
  const absPath = await deps.showOpenDialog({ title: `Choose ${kind === 'image' ? 'an image' : `a ${kind} file`}`, filters: filtersFor(kind) })
  if (absPath === null) return null
  return (await describe(absPath, deps.toStored(absPath), kind, deps)).ref
}

export interface ReprobeDeps {
  /** The cue's media ref in the loaded show, or null when the cue does not exist or has no media. */
  findRef(cueId: string): MediaRef | null
  /** Absolute path for a stored path of the loaded show (null while relative and the show is untitled). */
  resolve(stored: string): string | null
  probe(absPath: string, kind: MediaKind): Promise<ProbeResult>
  log: Logger
}

/**
 * Read a cue's media again. The path comes from the loaded show, never from the renderer; the
 * refreshed ref keeps the stored path and kind. When the length still cannot be read, the ref says
 * so (nulls) and `error` says why.
 */
export async function reprobeMedia(cueId: string, deps: ReprobeDeps): Promise<ReprobeResult> {
  const stored = deps.findRef(cueId)
  if (stored === null) return { ok: false, error: 'That cue has no media file in the loaded show' }
  const absPath = deps.resolve(stored.path)
  if (absPath === null) return { ok: false, error: 'Save the show first: its media path is relative to the show file' }
  const { ref, error } = await describe(absPath, stored.path, stored.kind, deps)
  return { ok: true, ref, error }
}
