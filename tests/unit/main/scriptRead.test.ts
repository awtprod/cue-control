// Reading the show's script: what main accepts, and what it says when it refuses (DESIGN.md 3.4).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, type Mock } from 'vitest'
import { loadScript, readAtMost, readScriptFile, ScriptReadError, type ReadDeps } from '../../../src/main/script/read'
import { decodeText } from '../../../src/main/script/text'
import { wordToHtml } from '../../../src/main/script/word'
import { MAX_SCRIPT_FILE_BYTES, MAX_TEXT_FILE_BYTES, MAX_TEXT_LINES, MAX_WORD_FILE_BYTES } from '../../../src/shared/script'

const enc = (s: string) => new TextEncoder().encode(s)
/** A real (tiny) Word document, so it passes the zip directory check. */
const docx = () => new Uint8Array(readFileSync(join(__dirname, '../../../examples/script/lighthouse-keeper.docx')))
const cat = (...parts: Array<Uint8Array | number[]>) => Uint8Array.from(parts.flatMap((p) => [...p]))

describe('decodeText', () => {
  it('reads UTF-8', () => {
    expect(decodeText(enc('Café — “quoted”'))).toBe('Café — “quoted”')
  })

  it('strips a UTF-8 byte-order mark', () => {
    const text = decodeText(cat([0xef, 0xbb, 0xbf], enc('INT. LIGHTHOUSE')))
    expect(text).toBe('INT. LIGHTHOUSE')
    expect(text.charCodeAt(0)).not.toBe(0xfeff)
  })

  it('reads UTF-16 little and big endian with a mark', () => {
    const le = cat([0xff, 0xfe], [0x48, 0x00, 0xe9, 0x00, 0x21, 0x00])
    const be = cat([0xfe, 0xff], [0x00, 0x48, 0x00, 0xe9, 0x00, 0x21])
    expect(decodeText(le)).toBe('Hé!')
    expect(decodeText(be)).toBe('Hé!')
  })

  it('falls back to Windows-1252 when the bytes are not UTF-8', () => {
    expect(decodeText(Uint8Array.from([0x93, 0x68, 0x69, 0x94]))).toBe('“hi”')
    expect(decodeText(Uint8Array.from([0x63, 0x61, 0x66, 0xe9]))).toBe('café')
  })

  it('ends lines with \\n whatever the file used', () => {
    expect(decodeText(enc('a\r\nb\rc\nd'))).toBe('a\nb\nc\nd')
    expect(decodeText(enc('a\r\n\r\nb'))).toBe('a\n\nb')
  })
})

interface FakeDeps {
  stat: Mock<ReadDeps['stat']>
  readFile: Mock<ReadDeps['readFile']>
  convertWord: Mock<ReadDeps['convertWord']>
}
interface FakeOptions {
  bytes?: Uint8Array
  size?: number
  isFile?: boolean
  stat?: Mock<ReadDeps['stat']>
  readFile?: Mock<ReadDeps['readFile']>
  convertWord?: Mock<ReadDeps['convertWord']>
}

function fakeDeps(over: FakeOptions = {}): FakeDeps {
  const bytes = over.bytes ?? new Uint8Array(0)
  return {
    stat: over.stat ?? vi.fn<ReadDeps['stat']>().mockResolvedValue({ isFile: () => over.isFile ?? true, size: over.size ?? bytes.byteLength }),
    readFile: over.readFile ?? vi.fn<ReadDeps['readFile']>().mockResolvedValue(bytes),
    convertWord: over.convertWord ?? vi.fn<ReadDeps['convertWord']>().mockResolvedValue({ html: '<p>x</p>', warnings: [] }),
  }
}

describe('readScriptFile', () => {
  it('refuses an unknown extension before touching the disk', async () => {
    const deps = fakeDeps()
    const err = await readScriptFile('/s/play.exe', deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScriptReadError)
    expect((err as Error).message).toMatch(/PDF/)
    expect(deps.stat).not.toHaveBeenCalled()
  })

  it('reports a missing file', async () => {
    const deps = fakeDeps({ stat: vi.fn<ReadDeps['stat']>().mockRejectedValue(new Error('ENOENT')) })
    await expect(readScriptFile('/s/play.pdf', deps)).rejects.toThrow(/missing/)
    expect(deps.readFile).not.toHaveBeenCalled()
  })

  it('refuses what is not a regular file', async () => {
    const deps = fakeDeps({ isFile: false })
    await expect(readScriptFile('/s/play.pdf', deps)).rejects.toThrow('Not a file')
    expect(deps.readFile).not.toHaveBeenCalled()
  })

  it('refuses a file over the size limit without reading it', async () => {
    const deps = fakeDeps({ size: MAX_SCRIPT_FILE_BYTES + 1 })
    await expect(readScriptFile('/s/play.pdf', deps)).rejects.toThrow(/larger than 200 MB/)
    expect(deps.readFile).not.toHaveBeenCalled()
  })

  it('accepts a file exactly at the limit by size', async () => {
    const deps = fakeDeps({ size: MAX_SCRIPT_FILE_BYTES, bytes: enc('%PDF-1.7') })
    await expect(readScriptFile('/s/play.pdf', deps)).resolves.toMatchObject({ format: 'pdf' })
  })

  it('refuses a file that grew past the limit after stat', async () => {
    const big = { byteLength: MAX_SCRIPT_FILE_BYTES + 1 } as unknown as Uint8Array
    const deps = fakeDeps({ size: 10, readFile: vi.fn<ReadDeps['readFile']>().mockResolvedValue(big) })
    await expect(readScriptFile('/s/play.pdf', deps)).rejects.toThrow(/larger than 200 MB/)
  })

  it('reports a read failure', async () => {
    const deps = fakeDeps({ readFile: vi.fn<ReadDeps['readFile']>().mockRejectedValue(new Error('EIO')) })
    await expect(readScriptFile('/s/play.pdf', deps)).rejects.toThrow('The file cannot be read')
  })

  it('refuses a PDF that does not say so', async () => {
    await expect(readScriptFile('/s/play.pdf', fakeDeps({ bytes: enc('hello world') }))).rejects.toThrow(/not a PDF/)
    // The magic must be in the first KB.
    const late = cat(new Uint8Array(1100).fill(0x20), enc('%PDF-1.4'))
    await expect(readScriptFile('/s/play.pdf', fakeDeps({ bytes: late }))).rejects.toThrow(/not a PDF/)
  })

  it('accepts a PDF with a little junk before the magic', async () => {
    const bytes = cat(enc('\r\n junk '), enc('%PDF-1.7\n...'))
    const c = await readScriptFile('/s/PLAY.PDF', fakeDeps({ bytes }))
    expect(c).toEqual({ format: 'pdf', bytes })
  })

  it('returns an image with its MIME type', async () => {
    const bytes = Uint8Array.from([1, 2, 3])
    expect(await readScriptFile('/s/page.JPG', fakeDeps({ bytes }))).toEqual({ format: 'image', mime: 'image/jpeg', bytes })
    expect(await readScriptFile('/s/page.png', fakeDeps({ bytes }))).toMatchObject({ mime: 'image/png' })
    expect(await readScriptFile('/s/page.webp', fakeDeps({ bytes }))).toMatchObject({ mime: 'image/webp' })
  })

  it('decodes text files', async () => {
    const c = await readScriptFile('/s/play.fountain', fakeDeps({ bytes: enc('INT. ROOM\r\nHi') }))
    expect(c).toEqual({ format: 'text', text: 'INT. ROOM\nHi' })
  })

  it('refuses a Word file that is not a zip, naming the old .doc format', async () => {
    const deps = fakeDeps({ bytes: Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0]) })
    await expect(readScriptFile('/s/play.docx', deps)).rejects.toThrow(/\.doc/)
    expect(deps.convertWord).not.toHaveBeenCalled()
    await expect(readScriptFile('/s/play.docx', fakeDeps({ bytes: new Uint8Array(0) }))).rejects.toThrow(/\.doc/)
  })

  it('converts a Word file', async () => {
    const bytes = docx()
    const convertWord = vi.fn<ReadDeps['convertWord']>().mockResolvedValue({ html: '<h1>A</h1>', warnings: ['w'] })
    const c = await readScriptFile('/s/play.docx', fakeDeps({ bytes, convertWord }))
    expect(c).toEqual({ format: 'word', html: '<h1>A</h1>', warnings: ['w'] })
    expect(convertWord).toHaveBeenCalledWith(bytes)
  })

  it('says why a Word file could not be read', async () => {
    const convertWord = vi.fn<ReadDeps['convertWord']>().mockRejectedValue(new Error('it took too long'))
    const err = await readScriptFile('/s/play.docx', fakeDeps({ bytes: docx(), convertWord })).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ScriptReadError)
    expect((err as Error).message).toBe('The Word document could not be read: it took too long')
  })
})

describe('loadScript', () => {
  it('reports why a path cannot be resolved, with the file name of the stored path', async () => {
    const deps = fakeDeps()
    const why = 'save the show first'
    expect(await loadScript('script/play.pdf', null, why, deps)).toEqual({ ok: false, path: 'script/play.pdf', name: 'play.pdf', error: why })
    expect(await loadScript(String.raw`C:\shows\script\play.pdf`, null, why, deps)).toMatchObject({ ok: false, name: 'play.pdf' })
    expect(await loadScript(String.raw`..\script/play.pdf`, null, why, deps)).toMatchObject({ name: 'play.pdf' })
    expect(deps.stat).not.toHaveBeenCalled()
  })

  it('returns the content with the stored path', async () => {
    const bytes = enc('%PDF-1.7')
    const r = await loadScript('script/play.pdf', '/abs/script/play.pdf', 'x', fakeDeps({ bytes }))
    expect(r).toEqual({ ok: true, path: 'script/play.pdf', name: 'play.pdf', content: { format: 'pdf', bytes } })
  })

  it('never rejects: a refused file comes back as an error with its message', async () => {
    const r = await loadScript('script/play.pdf', '/abs/play.pdf', 'x', fakeDeps({ bytes: enc('nope') }))
    expect(r).toMatchObject({ ok: false, path: 'script/play.pdf', name: 'play.pdf' })
    expect(r.ok === false && r.error).toMatch(/not a PDF/)
  })

  it('wraps an unexpected failure', async () => {
    const deps = fakeDeps({ stat: vi.fn<ReadDeps['stat']>().mockResolvedValue({ isFile: () => { throw new Error('boom') }, size: 1 }) })
    const r = await loadScript('s/play.pdf', '/abs/play.pdf', 'x', deps)
    expect(r).toMatchObject({ ok: false, error: 'The file cannot be read: boom' })
  })
})

describe('wordToHtml', () => {
  const fixture = join(__dirname, '../../../examples/script/lighthouse-keeper.docx')

  it('converts the example script', async () => {
    const { html, warnings } = await wordToHtml(new Uint8Array(readFileSync(fixture)))
    expect(html).toContain('<h1>PRE-SHOW</h1>')
    expect(html).toContain('Not while I keep the light.')
    expect(Array.isArray(warnings)).toBe(true)
    for (const w of warnings) expect(typeof w).toBe('string')
  })

  it('rejects a corrupt zip', async () => {
    await expect(wordToHtml(cat(enc('PK'), [3, 4], enc('garbage garbage garbage')))).rejects.toThrow()
  })
})

describe('limits per format', () => {
  it('refuses a text file over its own, smaller limit before reading it', async () => {
    const readFile = vi.fn<ReadDeps['readFile']>()
    const deps = { stat: vi.fn<ReadDeps['stat']>().mockResolvedValue({ isFile: () => true, size: MAX_TEXT_FILE_BYTES + 1 }), readFile, convertWord: vi.fn<ReadDeps['convertWord']>() }
    await expect(readScriptFile('/s/play.txt', deps)).rejects.toThrow('larger than 5 MB')
    expect(readFile).not.toHaveBeenCalled()
  })

  it('asks the reader for no more than the format allows', async () => {
    const readFile = vi.fn<ReadDeps['readFile']>().mockResolvedValue(enc('%PDF-1.4'))
    const convertWord = vi.fn<ReadDeps['convertWord']>().mockResolvedValue({ html: '<p>x</p>', warnings: [] })
    const deps = { stat: vi.fn<ReadDeps['stat']>().mockResolvedValue({ isFile: () => true, size: 8 }), readFile, convertWord }
    await readScriptFile('/s/play.pdf', deps)
    expect(readFile).toHaveBeenLastCalledWith('/s/play.pdf', MAX_SCRIPT_FILE_BYTES)
    readFile.mockResolvedValue(docx())
    await readScriptFile('/s/play.docx', deps)
    expect(readFile).toHaveBeenLastCalledWith('/s/play.docx', MAX_WORD_FILE_BYTES)
  })

  it('refuses a text file with too many lines', async () => {
    const bytes = enc('\n'.repeat(MAX_TEXT_LINES))
    const deps = { stat: vi.fn<ReadDeps['stat']>().mockResolvedValue({ isFile: () => true, size: bytes.byteLength }), readFile: vi.fn<ReadDeps['readFile']>().mockResolvedValue(bytes), convertWord: vi.fn<ReadDeps['convertWord']>() }
    await expect(readScriptFile('/s/long.fountain', deps)).rejects.toThrow('more than 100,000 lines')
    const ok = enc('\n'.repeat(MAX_TEXT_LINES - 1))
    deps.readFile.mockResolvedValue(ok)
    await expect(readScriptFile('/s/ok.fountain', deps)).resolves.toMatchObject({ format: 'text' })
  })
})

describe('readAtMost', () => {
  it('reads a small file whole and stops one byte past the limit on a big one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cue-read-'))
    try {
      const file = join(dir, 'f.bin')
      writeFileSync(file, Buffer.alloc(10_000, 7))
      expect((await readAtMost(file, 20_000)).byteLength).toBe(10_000)
      expect((await readAtMost(file, 10_000)).byteLength).toBe(10_000)
      const capped = await readAtMost(file, 100)
      expect(capped.byteLength).toBe(101)
      expect(capped.every((b) => b === 7)).toBe(true)
      writeFileSync(file, '')
      expect((await readAtMost(file, 100)).byteLength).toBe(0)
      await expect(readAtMost(join(dir, 'missing'), 10)).rejects.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Word zip check before conversion', () => {
  it('refuses a .docx whose directory declares too much, without starting the reader', async () => {
    const big = Buffer.alloc(22)
    big.writeUInt32LE(0x06054b50, 0)
    big.writeUInt16LE(0xffff, 8)
    big.writeUInt16LE(0xffff, 10)
    const bytes = new Uint8Array(Buffer.concat([Buffer.from('PK'), big]))
    const convertWord = vi.fn<ReadDeps['convertWord']>()
    const deps = { stat: vi.fn<ReadDeps['stat']>().mockResolvedValue({ isFile: () => true, size: bytes.byteLength }), readFile: vi.fn<ReadDeps['readFile']>().mockResolvedValue(bytes), convertWord }
    await expect(readScriptFile('/s/bomb.docx', deps)).rejects.toThrow('This Word document cannot be opened')
    expect(convertWord).not.toHaveBeenCalled()
  })
})
