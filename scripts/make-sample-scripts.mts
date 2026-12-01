// Writes the demo show's script in three formats, from one text below:
//   examples/script/lighthouse-keeper.pdf       3 pages, standard Courier (not embedded), the demo's script
//   examples/script/lighthouse-keeper.fountain  the same as plain text (tests)
//   examples/script/lighthouse-keeper.docx      the same as a Word document (tests)
// No dependencies: a minimal PDF writer and a stored (uncompressed) zip writer. Run after editing the
// text and commit the results: `node scripts/make-sample-scripts.mts`.

import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const out = join(root, 'examples', 'script')

type Line = { kind: 'title' | 'heading' | 'action' | 'character' | 'dialogue' | 'blank'; text: string }

const PAGES: Line[][] = [
  [
    { kind: 'title', text: 'THE LIGHTHOUSE KEEPER' },
    { kind: 'action', text: 'A short play in one act (the Cue Control demo).' },
    { kind: 'blank', text: '' },
    { kind: 'heading', text: 'PRE-SHOW' },
    { kind: 'action', text: 'House open. Soft music while the audience finds' },
    { kind: 'action', text: 'their seats. The stage glows a cool blue.' },
    { kind: 'blank', text: '' },
    { kind: 'action', text: 'The company logo appears on the screen.' },
    { kind: 'blank', text: '' },
    { kind: 'action', text: 'House lights go down.' },
  ],
  [
    { kind: 'heading', text: 'ACT ONE' },
    { kind: 'action', text: 'A film of the sea at night fills the screen. As it' },
    { kind: 'action', text: 'fades, the lamp room is revealed. MARA, the keeper,' },
    { kind: 'action', text: 'polishes the great lens.' },
    { kind: 'blank', text: '' },
    { kind: 'character', text: 'MARA' },
    { kind: 'dialogue', text: 'Forty years of storms, and not one ship lost.' },
    { kind: 'dialogue', text: 'Not while I keep the light.' },
    { kind: 'blank', text: '' },
    { kind: 'action', text: 'The door chimes. Nobody should be here tonight.' },
    { kind: 'blank', text: '' },
    { kind: 'character', text: 'TOM (O.S.)' },
    { kind: 'dialogue', text: 'Mara? It is only me. The supply boat could not' },
    { kind: 'dialogue', text: 'land, so I rowed.' },
    { kind: 'blank', text: '' },
    { kind: 'action', text: 'TOM enters, soaked. She pulls him to the stove; a' },
    { kind: 'action', text: 'warm pool of light gathers around them.' },
  ],
  [
    { kind: 'character', text: 'MARA' },
    { kind: 'dialogue', text: 'You fool. You could have drowned.' },
    { kind: 'blank', text: '' },
    { kind: 'character', text: 'TOM' },
    { kind: 'dialogue', text: 'Then who would bring you the oil?' },
    { kind: 'blank', text: '' },
    { kind: 'action', text: 'A gust. The lamp gutters and dies. Darkness.' },
    { kind: 'blank', text: '' },
    { kind: 'heading', text: 'CURTAIN CALL' },
    { kind: 'action', text: 'Lights up for bows. Walk-out music.' },
    { kind: 'blank', text: '' },
    { kind: 'action', text: 'Fade to black.' },
    { kind: 'blank', text: '' },
    { kind: 'action', text: 'END OF PLAY' },
  ],
]

// ---------- PDF (US Letter, 12 pt Courier) ----------

function pdf(pages: Line[][]): Buffer {
  const objects: string[] = []
  const add = (body: string) => objects.push(body) // object number = index + 1
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('') // pages, filled in below
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>') // 3
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>') // 4
  const esc = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`)
  const kids: number[] = []
  for (const lines of pages) {
    let y = 720
    const ops: string[] = []
    for (const l of lines) {
      const x = l.kind === 'character' ? 252 : l.kind === 'dialogue' ? 180 : l.kind === 'title' ? 180 : 108
      const font = l.kind === 'title' || l.kind === 'heading' ? 'F2' : 'F1'
      const size = l.kind === 'title' ? 16 : 12
      if (l.text !== '') ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${esc(l.text)}) Tj ET`)
      y -= l.kind === 'title' ? 28 : 18
    }
    const stream = ops.join('\n')
    add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`)
    const content = objects.length
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${content} 0 R >>`)
    kids.push(objects.length)
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(body))
    body += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = Buffer.byteLength(body)
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

// ---------- Fountain ----------

function fountain(pages: Line[][]): string {
  const out: string[] = []
  pages.forEach((lines, p) => {
    if (p > 0 && out[out.length - 1] !== '') out.push('')
    for (const l of lines) {
      if (l.kind === 'title') out.push(`Title: ${l.text}`, '')
      else if (l.kind === 'heading') {
        // Fountain: a scene heading has a blank line before it.
        if (out.length > 0 && out[out.length - 1] !== '') out.push('')
        out.push(`.${l.text}`)
      } else out.push(l.text)
    }
  })
  return `${out.join('\n')}\n`
}

// ---------- docx (stored zip) ----------

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(b: Buffer): number {
  let c = 0xffffffff
  for (const x of b) c = (CRC[(c ^ x) & 0xff] as number) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function zip(files: Array<[string, string]>): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, text] of files) {
    const data = Buffer.from(text, 'utf8')
    const n = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(n.length, 26)
    parts.push(local, n, data)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(n.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, n)
    offset += local.length + n.length + data.length
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(cdSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...central, end])
}

function docx(pages: Line[][]): Buffer {
  const xml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const paras = pages
    .flat()
    .map((l) => {
      const style = l.kind === 'title' ? 'Title' : l.kind === 'heading' ? 'Heading1' : null
      const ppr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''
      const bold = l.kind === 'character' ? '<w:rPr><w:b/></w:rPr>' : ''
      return `<w:p>${ppr}${l.text === '' ? '' : `<w:r>${bold}<w:t xml:space="preserve">${xml(l.text)}</w:t></w:r>`}</w:p>`
    })
    .join('')
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
  return zip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['word/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`],
    ['word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${paras}</w:body></w:document>`],
  ])
}

writeFileSync(join(out, 'lighthouse-keeper.pdf'), pdf(PAGES))
writeFileSync(join(out, 'lighthouse-keeper.fountain'), fountain(PAGES))
writeFileSync(join(out, 'lighthouse-keeper.docx'), docx(PAGES))
console.log('wrote examples/script/lighthouse-keeper.{pdf,fountain,docx}')
