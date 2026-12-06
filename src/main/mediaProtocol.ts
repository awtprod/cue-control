// cue-media:// (DESIGN.md section 6). Renderers get media only through opaque tokens for files the
// loaded show (or a still-live instance) references; a path is never taken from the URL.

import { createHmac, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { isMediaCue, type Cue, type MediaKind, type MediaRef, type Show } from '../shared/schema'
import { resolveMediaPath } from './show/paths'

export const MEDIA_SCHEME = 'cue-media'
const HOST = 'media'

const CONTENT_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
}

const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.wave', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac', '.aif', '.aiff']
const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.ogv']
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif']

/**
 * File extensions a ref of each kind may serve. An audio cue may also play the soundtrack of a
 * video container. Anything else (text, keys, documents) is never served, whatever the show says.
 */
export const SERVABLE_EXTENSIONS: Readonly<Record<MediaKind, ReadonlySet<string>>> = {
  audio: new Set([...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS]),
  video: new Set(VIDEO_EXTENSIONS),
  image: new Set(IMAGE_EXTENSIONS),
}

export function isServable(path: string, kind: MediaKind): boolean {
  return SERVABLE_EXTENSIONS[kind].has(extname(path).toLowerCase())
}

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

interface Entry {
  absPath: string
  kind: MediaKind
}

/** Token <-> file registry. Tokens are an HMAC of the absolute path with a per-run secret: stable across edits, unguessable. */
export class MediaRegistry {
  private readonly secret: Buffer
  private entries = new Map<string, Entry>()
  /** Files allowed outside the show for a short while (probing a file the operator just picked). Refcounted. */
  private readonly temporary = new Map<string, Entry & { count: number }>()

  /** `allow`: whether a show's media file may be served at all (network hosts, see mediaTrust.ts). */
  constructor(
    secret: Buffer = randomBytes(32),
    private readonly allow: (absPath: string, showFilePath: string | null) => boolean = () => true,
  ) {
    this.secret = secret
  }

  tokenForPath(absPath: string): string {
    return createHmac('sha256', this.secret).update(absPath).digest('base64url')
  }

  /** Allow exactly the media referenced by `show` plus `extraCues` (live instances), resolved against the show file. */
  update(show: Show, showFilePath: string | null, extraCues: readonly Cue[] = []): void {
    const next = new Map<string, Entry>()
    const add = (ref: MediaRef | null) => {
      if (ref === null) return
      const abs = resolveMediaPath(ref.path, showFilePath)
      if (abs !== null && isServable(abs, ref.kind) && this.allow(abs, showFilePath)) next.set(this.tokenForPath(abs), { absPath: abs, kind: ref.kind })
    }
    for (const scene of show.scenes) for (const cue of scene.cues) if (isMediaCue(cue)) add(cue.media)
    for (const cue of extraCues) if (isMediaCue(cue)) add(cue.media)
    this.entries = next
  }

  /** The URL a renderer uses for `ref`, or null when it is not allowed or cannot be resolved. */
  urlFor(ref: MediaRef, showFilePath: string | null): string | null {
    const abs = resolveMediaPath(ref.path, showFilePath)
    if (abs === null) return null
    const token = this.tokenForPath(abs)
    return this.entries.has(token) ? `${MEDIA_SCHEME}://${HOST}/${token}` : null
  }

  /**
   * Serve one file that is not (yet) in the show until `release` is called, e.g. to probe a file
   * the operator just picked. Null when the extension is not servable for `kind`.
   */
  temporaryUrl(absPath: string, kind: MediaKind): { url: string; release: () => void } | null {
    if (!isServable(absPath, kind)) return null
    const token = this.tokenForPath(absPath)
    const held = this.temporary.get(token)
    if (held && held.kind === kind) held.count++
    else if (held) return null // the same file is already being probed as another kind
    else this.temporary.set(token, { absPath, kind, count: 1 })
    let released = false
    return {
      url: `${MEDIA_SCHEME}://${HOST}/${token}`,
      release: () => {
        if (released) return
        released = true
        const e = this.temporary.get(token)
        if (e && --e.count <= 0) this.temporary.delete(token)
      },
    }
  }

  lookup(token: string): Entry | null {
    return this.entries.get(token) ?? this.temporary.get(token) ?? null
  }

  size(): number {
    return this.entries.size
  }
}

type ByteRange = { start: number; end: number }

/** Parse a single `bytes=` range. Returns null for "serve the whole file", 'unsatisfiable' for 416. */
export function parseRange(header: string | null, size: number): ByteRange | null | 'unsatisfiable' {
  if (header === null) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return null // multiple or malformed ranges: a server may ignore Range and send everything
  const [, a = '', b = ''] = m
  if (a === '' && b === '') return null
  if (size === 0) return 'unsatisfiable'
  if (a === '') {
    const suffix = Number(b)
    if (suffix === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(a)
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1)
  if (start >= size || end < start) return 'unsatisfiable'
  return { start, end }
}

function plain(status: number, text: string, extra: Record<string, string> = {}): Response {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...extra } })
}

/** Serve one cue-media:// request. Pure enough to unit test with a WHATWG Request. */
export async function handleMediaRequest(request: Request, registry: MediaRegistry): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed', { allow: 'GET, HEAD' })
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return plain(400, 'Bad URL')
  }
  const token = url.pathname.replace(/^\/+/, '')
  const entry = url.protocol === `${MEDIA_SCHEME}:` && url.hostname === HOST && /^[A-Za-z0-9_-]{16,}$/.test(token) ? registry.lookup(token) : null
  if (entry === null || !isServable(entry.absPath, entry.kind)) return plain(404, 'Not found')

  let size: number
  try {
    const st = await stat(entry.absPath)
    if (!st.isFile()) return plain(404, 'Not found')
    size = st.size
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return plain(404, 'Not found')
    throw err
  }

  const headers: Record<string, string> = {
    'content-type': contentTypeFor(entry.absPath),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    // Players fetch and decode audio, and route <video>/<audio> through Web Audio, which needs CORS
    // (the pages are file:// or the dev server; tokens are unguessable and only our pages exist).
    'access-control-allow-origin': '*',
  }
  const range = parseRange(request.headers.get('range'), size)
  if (range === 'unsatisfiable') return plain(416, 'Range not satisfiable', { 'content-range': `bytes */${size}` })
  const { start, end } = range ?? { start: 0, end: size - 1 }
  const length = size === 0 ? 0 : end - start + 1
  headers['content-length'] = String(length)
  if (range !== null) headers['content-range'] = `bytes ${start}-${end}/${size}`
  const status = range !== null ? 206 : 200
  if (request.method === 'HEAD' || length === 0) return new Response(null, { status, headers })
  const stream = createReadStream(entry.absPath, { start, end })
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers })
}
