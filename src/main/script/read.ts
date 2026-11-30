// Reading the show's script (DESIGN.md 3.4). Only files with a script extension, only regular
// files, only up to MAX_SCRIPT_FILE_BYTES. Word files are converted out of process.

import { open } from 'node:fs/promises'
import type { ScriptContent, ScriptLoadResult } from '../../shared/script'
import { extensionOf, IMAGE_TYPES, MAX_TEXT_LINES, maxBytesFor, scriptFormatOf } from '../../shared/script'
import { decodeText } from './text'
import { checkZipDirectory } from './zip'

export interface ReadDeps {
  /** fs.stat: `isFile` and `size`. Rejects when the file is missing. */
  stat(absPath: string): Promise<{ isFile(): boolean; size: number }>
  /** The file's bytes, but never more than `maxBytes + 1` of them (see readAtMost). */
  readFile(absPath: string, maxBytes: number): Promise<Uint8Array>
  /** Word -> HTML, isolated from main (a utility process), bounded in time. */
  convertWord(bytes: Uint8Array): Promise<{ html: string; warnings: string[] }>
}

export class ScriptReadError extends Error {}

const mb = (n: number) => `${Math.round(n / (1024 * 1024))} MB`

/** Read at most `maxBytes + 1` bytes (one more than allowed, so a file over the limit shows as such). */
export async function readAtMost(absPath: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await open(absPath, 'r')
  try {
    const chunks: Uint8Array[] = []
    let total = 0
    const want = maxBytes + 1
    while (total < want) {
      const buf = new Uint8Array(Math.min(want - total, 4 * 1024 * 1024))
      const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null)
      if (bytesRead === 0) break
      chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead))
      total += bytesRead
    }
    const out = new Uint8Array(total)
    let at = 0
    for (const c of chunks) {
      out.set(c, at)
      at += c.byteLength
    }
    return out
  } finally {
    await handle.close()
  }
}

export async function readScriptFile(absPath: string, deps: ReadDeps): Promise<ScriptContent> {
  const format = scriptFormatOf(absPath)
  if (format === null) throw new ScriptReadError('Not a script file Cue Control can show (PDF, Word .docx, text, Markdown, Fountain or an image)')
  let info: { isFile(): boolean; size: number }
  try {
    info = await deps.stat(absPath)
  } catch {
    throw new ScriptReadError('The file is missing or cannot be read')
  }
  if (!info.isFile()) throw new ScriptReadError('Not a file')
  const max = maxBytesFor(format)
  if (info.size > max) throw new ScriptReadError(`The file is larger than ${mb(max)}`)
  let bytes: Uint8Array
  try {
    bytes = await deps.readFile(absPath, max)
  } catch {
    throw new ScriptReadError('The file cannot be read')
  }
  // It may have grown since stat (the read stops one byte past the limit).
  if (bytes.byteLength > max) throw new ScriptReadError(`The file is larger than ${mb(max)}`)
  switch (format) {
    case 'pdf':
      if (!startsWith(bytes, '%PDF-', 1024)) throw new ScriptReadError('This file is not a PDF')
      return { format, bytes }
    case 'image':
      return { format, mime: IMAGE_TYPES[extensionOf(absPath)] ?? 'application/octet-stream', bytes }
    case 'text': {
      const text = decodeText(bytes)
      let lines = 1
      for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
        if (++lines > MAX_TEXT_LINES) throw new ScriptReadError(`The text has more than ${MAX_TEXT_LINES.toLocaleString('en')} lines`)
      }
      return { format, text }
    }
    case 'word': {
      if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) throw new ScriptReadError('This file is not a Word .docx document (an old .doc? Save it as .docx or PDF)')
      const refused = checkZipDirectory(bytes)
      if (refused !== null) throw new ScriptReadError(`This Word document cannot be opened: ${refused}`)
      try {
        const { html, warnings } = await deps.convertWord(bytes)
        return { format, html, warnings }
      } catch (err) {
        throw new ScriptReadError(`The Word document could not be read: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

/** `%PDF-` may follow a little junk at the start of the file; PDF readers allow 1 KB of it. */
function startsWith(bytes: Uint8Array, magic: string, within: number): boolean {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, within + magic.length))
  return head.includes(magic)
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

/** Read and describe, never rejecting: a file that cannot be read still reports its path, with why. */
export async function loadScript(storedPath: string, absPath: string | null, unresolvable: string, deps: ReadDeps): Promise<ScriptLoadResult> {
  const name = fileName(storedPath)
  if (absPath === null) return { ok: false, path: storedPath, name, error: unresolvable }
  try {
    return { ok: true, path: storedPath, name, content: await readScriptFile(absPath, deps) }
  } catch (err) {
    return { ok: false, path: storedPath, name, error: err instanceof ScriptReadError ? err.message : `The file cannot be read: ${err instanceof Error ? err.message : String(err)}` }
  }
}
