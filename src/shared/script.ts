// The show's script document (DESIGN.md 3.4): which files can be one, and what main hands the
// control window after reading one. Main reads the file (the path comes from the show or a native
// dialog, never from a renderer); the control window only ever sees its contents.

/** How the script pane shows a document. */
export type ScriptFormat = 'pdf' | 'word' | 'text' | 'image'

/** File extension (lower case, with the dot) -> format. Anything else is refused. */
export const SCRIPT_EXTENSIONS: Readonly<Record<string, ScriptFormat>> = {
  '.pdf': 'pdf',
  '.docx': 'word',
  '.txt': 'text',
  '.text': 'text',
  '.md': 'text',
  '.markdown': 'text',
  '.fountain': 'text',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
}

export const SCRIPT_FILTERS: ReadonlyArray<{ name: string; extensions: string[] }> = [
  { name: 'Scripts', extensions: Object.keys(SCRIPT_EXTENSIONS).map((e) => e.slice(1)) },
  { name: 'PDF', extensions: ['pdf'] },
  { name: 'Word document', extensions: ['docx'] },
  { name: 'Text, Markdown, Fountain', extensions: ['txt', 'text', 'md', 'markdown', 'fountain'] },
  { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
]

export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** Largest PDF main will read (a scanned script can be big; a show file cannot). */
export const MAX_SCRIPT_FILE_BYTES = 200 * 1024 * 1024
/** Largest image (it is shown as a data: URL, so it is held as text too). */
export const MAX_IMAGE_FILE_BYTES = 40 * 1024 * 1024
/** Largest Word file (it is unzipped and converted, with its images). */
export const MAX_WORD_FILE_BYTES = 50 * 1024 * 1024
/** Largest text file: a long play is a few hundred KB of text. */
export const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024
/** Most lines a text script may have (each is drawn). */
export const MAX_TEXT_LINES = 100_000
/** Largest HTML a converted Word file may become. */
export const MAX_SCRIPT_TEXT_CHARS = 20_000_000

export function maxBytesFor(format: ScriptFormat): number {
  return format === 'text' ? MAX_TEXT_FILE_BYTES : format === 'word' ? MAX_WORD_FILE_BYTES : format === 'image' ? MAX_IMAGE_FILE_BYTES : MAX_SCRIPT_FILE_BYTES
}

export function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

export function scriptFormatOf(path: string): ScriptFormat | null {
  return SCRIPT_EXTENSIONS[extensionOf(path)] ?? null
}

/** A script's contents as the pane renders it. */
export type ScriptContent =
  | { format: 'pdf'; bytes: Uint8Array }
  | { format: 'image'; mime: string; bytes: Uint8Array }
  | { format: 'text'; text: string }
  /** A Word file converted to simple HTML (headings, paragraphs, lists, tables, emphasis). The pane sanitises it again. */
  | { format: 'word'; html: string; warnings: string[] }

export type ScriptLoadResult =
  | { ok: true; path: string; name: string; content: ScriptContent }
  | { ok: false; path: string; name: string; error: string }
