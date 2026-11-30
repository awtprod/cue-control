// Load-time normalisation: refuse unknown versions, validate, clamp (via the schema), check ids.
// Dangling references are NOT errors here; findProblems() reports them.

import type { z } from 'zod'
import { BUILT_IN_PROFILE_IDS } from './fixtures'
import { SHOW_FILE_VERSION, ShowSchema, type Show } from './schema'

/** The file is not a show this build can read. Nothing was loaded. */
export class ShowFormatError extends Error {
  override readonly name = 'ShowFormatError'
  constructor(
    message: string,
    readonly issues: readonly string[] = [],
  ) {
    super(issues.length > 0 ? `${message}\n${issues.map((i) => `  - ${i}`).join('\n')}` : message)
  }
}

function describeIssue(issue: z.core.$ZodIssue): string {
  const where = issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)'
  return `${where}: ${issue.message}`
}

/** Validate and normalise an already-parsed JSON value. Throws ShowFormatError. */
export function parseShow(raw: unknown): Show {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ShowFormatError('Not a Cue Control show: the file does not contain a JSON object.')
  }
  const version = (raw as { version?: unknown }).version
  if (version === undefined) {
    throw new ShowFormatError('Not a Cue Control show: the file has no "version" field.')
  }
  if (version !== SHOW_FILE_VERSION) {
    throw new ShowFormatError(
      `Unsupported show file version ${JSON.stringify(version)}. This build of Cue Control reads version ${SHOW_FILE_VERSION} only` +
        (typeof version === 'number' && version > SHOW_FILE_VERSION ? '; the file was saved by a newer version.' : '.'),
    )
  }
  const result = ShowSchema.safeParse(raw)
  if (!result.success) {
    throw new ShowFormatError(
      'The show file is not valid.',
      result.error.issues.slice(0, 20).map(describeIssue),
    )
  }
  const show = result.data
  const duplicates = findDuplicateIds(show)
  if (duplicates.length > 0) {
    throw new ShowFormatError(
      'The show file is not valid: ids must be unique across the show.',
      duplicates.slice(0, 20).map((d) => `id "${d}" is used more than once`),
    )
  }
  const clashes = show.lighting.customProfiles.filter((p) => BUILT_IN_PROFILE_IDS.has(p.id)).map((p) => p.id)
  if (clashes.length > 0) {
    throw new ShowFormatError(
      'The show file is not valid.',
      clashes.map((c) => `custom fixture profile id "${c}" clashes with a built-in profile`),
    )
  }
  return show
}

/** Parse show file text. Throws ShowFormatError. */
export function parseShowJson(text: string): Show {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new ShowFormatError(`Not a Cue Control show: the file is not valid JSON (${(err as Error).message}).`)
  }
  return parseShow(raw)
}

export function serializeShow(show: Show): string {
  return `${JSON.stringify(show, null, 2)}\n`
}

/** Every id that appears more than once anywhere in the show. */
export function findDuplicateIds(show: Show): string[] {
  const seen = new Set<string>()
  const dupes = new Set<string>()
  const add = (id: string) => {
    if (seen.has(id)) dupes.add(id)
    else seen.add(id)
  }
  add(show.id)
  for (const o of show.videoOutputs) add(o.id)
  for (const o of show.lighting.outputs) add(o.id)
  for (const f of show.lighting.fixtures) add(f.id)
  for (const p of show.lighting.customProfiles) add(p.id)
  for (const s of show.scenes) {
    add(s.id)
    for (const c of s.cues) add(c.id)
  }
  return [...dupes]
}
