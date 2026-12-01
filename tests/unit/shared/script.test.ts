// The script document's file types and its place in the show schema (DESIGN.md 3.4).

import { describe, expect, it } from 'vitest'
import { createLightCue, createShow } from '../../../src/shared/defaults'
import { parseShow, parseShowJson, serializeShow, ShowFormatError } from '../../../src/shared/load'
import { extensionOf, SCRIPT_EXTENSIONS, SCRIPT_FILTERS, scriptFormatOf } from '../../../src/shared/script'

describe('script file types', () => {
  it('knows the format of each extension, in any case', () => {
    expect(scriptFormatOf('/shows/play.pdf')).toBe('pdf')
    expect(scriptFormatOf('/shows/PLAY.PDF')).toBe('pdf')
    expect(scriptFormatOf('/shows/play.docx')).toBe('word')
    expect(scriptFormatOf('/shows/play.Docx')).toBe('word')
    expect(scriptFormatOf('/shows/play.fountain')).toBe('text')
    expect(scriptFormatOf('/shows/play.md')).toBe('text')
    expect(scriptFormatOf('/shows/play.png')).toBe('image')
  })

  it('refuses other extensions and names without one', () => {
    expect(scriptFormatOf('/shows/play.doc')).toBeNull()
    expect(scriptFormatOf('/shows/play.exe')).toBeNull()
    expect(scriptFormatOf('/shows/play')).toBeNull()
    expect(scriptFormatOf('')).toBeNull()
  })

  it('treats a dotfile as having no extension', () => {
    expect(extensionOf('.pdf')).toBe('')
    expect(scriptFormatOf('.pdf')).toBeNull()
    expect(scriptFormatOf('/shows/.pdf')).toBeNull()
    expect(scriptFormatOf(String.raw`C:\shows\.pdf`)).toBeNull()
  })

  it('looks only at the file name, with either slash', () => {
    expect(extensionOf('/my.shows/play')).toBe('')
    expect(extensionOf(String.raw`C:\my.shows\play`)).toBe('')
    expect(extensionOf(String.raw`C:\my.shows\play.PDF`)).toBe('.pdf')
    expect(extensionOf('/a/b.c/d.e.fountain')).toBe('.fountain')
    expect(scriptFormatOf('/folder.pdf/')).toBeNull()
  })

  it('lists every extension exactly once in the first "Scripts" filter', () => {
    const first = SCRIPT_FILTERS[0]
    expect(first?.name).toBe('Scripts')
    // Spelled out, not derived from SCRIPT_EXTENSIONS: adding a type must be a deliberate change here.
    const expected = ['pdf', 'docx', 'txt', 'text', 'md', 'markdown', 'fountain', 'png', 'jpg', 'jpeg', 'webp', 'gif']
    expect([...(first?.extensions ?? [])].sort()).toEqual([...expected].sort())
    expect(Object.keys(SCRIPT_EXTENSIONS).sort()).toEqual(expected.map((e) => `.${e}`).sort())
    expect(new Set(first?.extensions).size).toBe(first?.extensions.length)
  })

  it('has per-type filters that only name known extensions', () => {
    const known = new Set(Object.keys(SCRIPT_EXTENSIONS).map((e) => e.slice(1)))
    for (const f of SCRIPT_FILTERS) for (const e of f.extensions) expect(known.has(e), `${f.name}: ${e}`).toBe(true)
  })
})

/** The JSON of a show as an older build wrote it: no script fields at all. */
function oldShowJson(): Record<string, unknown> {
  const show = createShow('Old')
  show.scenes[0]?.cues.push(createLightCue({ id: 'l1' }), createLightCue({ id: 'l2' }))
  const raw = JSON.parse(serializeShow(show)) as { script?: unknown; scenes: Array<{ cues: Array<{ script?: unknown }> }> }
  delete raw.script
  for (const s of raw.scenes) for (const c of s.cues) delete c.script
  return raw
}

describe('the script in the show file', () => {
  it('loads a show without script fields: no script, no placed cues', () => {
    const raw = oldShowJson()
    expect('script' in raw).toBe(false)
    const show = parseShow(raw)
    expect(show.script).toBeNull()
    const cues = show.scenes.flatMap((s) => s.cues)
    expect(cues).toHaveLength(2)
    for (const c of cues) expect(c.script).toBeNull()
    expect(parseShowJson(JSON.stringify(raw)).script).toBeNull()
  })

  it('round-trips a script and anchors', () => {
    const show = createShow('Placed')
    show.script = { path: 'script/play.pdf' }
    show.scenes[0]?.cues.push(createLightCue({ id: 'l1', script: { block: 4, y: 0.25 } }))
    const back = parseShowJson(serializeShow(show))
    expect(back.script).toEqual({ path: 'script/play.pdf' })
    expect(back.scenes[0]?.cues[0]?.script).toEqual({ block: 4, y: 0.25 })
  })

  it('clamps anchors', () => {
    const raw = oldShowJson() as { scenes: Array<{ cues: Array<Record<string, unknown>> }> }
    const cues = raw.scenes[0]!.cues
    cues[0]!.script = { block: 2.6, y: 1.7 }
    cues[1]!.script = { block: -5, y: -2 }
    const show = parseShow(raw)
    expect(show.scenes[0]?.cues[0]?.script).toEqual({ block: 3, y: 1 })
    expect(show.scenes[0]?.cues[1]?.script).toEqual({ block: 0, y: 0 })
  })

  it('clamps a huge block to 1,000,000', () => {
    const raw = oldShowJson() as { scenes: Array<{ cues: Array<Record<string, unknown>> }> }
    raw.scenes[0]!.cues[0]!.script = { block: 5_000_000_000, y: 0.5 }
    expect(parseShow(raw).scenes[0]?.cues[0]?.script).toEqual({ block: 1_000_000, y: 0.5 })
  })

  it('defaults y to 0 when omitted', () => {
    const raw = oldShowJson() as { scenes: Array<{ cues: Array<Record<string, unknown>> }> }
    raw.scenes[0]!.cues[0]!.script = { block: 7 }
    expect(parseShow(raw).scenes[0]?.cues[0]?.script).toEqual({ block: 7, y: 0 })
  })

  it('rejects a script with an empty path', () => {
    const raw = { ...oldShowJson(), script: { path: '' } }
    expect(() => parseShow(raw)).toThrow(ShowFormatError)
    try {
      parseShow(raw)
    } catch (err) {
      expect((err as ShowFormatError).issues.join('\n')).toMatch(/script\.path: .*empty/)
    }
  })
})
