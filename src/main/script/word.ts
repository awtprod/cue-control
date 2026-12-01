// Word (.docx) scripts become simple HTML with mammoth: headings, paragraphs, lists, tables,
// emphasis and embedded raster images. Linked files are never fetched. Runs in a utility process
// (wordProcess.ts) so a hostile or broken file cannot take main down with it; the control window
// sanitises the HTML again before showing it.

import mammoth from 'mammoth'
import { MAX_SCRIPT_TEXT_CHARS } from '../../shared/script'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export async function wordToHtml(bytes: Uint8Array): Promise<{ html: string; warnings: string[] }> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const result = await mammoth.convertToHtml(
    { buffer },
    {
      externalFileAccess: false,
      // Scripts space their lines with empty paragraphs; keep them.
      ignoreEmptyParagraphs: false,
      convertImage: mammoth.images.imgElement(async (image) => {
        if (!IMAGE_TYPES.has(image.contentType)) return { src: '' }
        return { src: `data:${image.contentType};base64,${await image.readAsBase64String()}` }
      }),
    },
  )
  if (result.value.length > MAX_SCRIPT_TEXT_CHARS) throw new Error('The document is too large to show')
  const warnings = [...new Set(result.messages.filter((m) => m.type === 'error').map((m) => m.message))].slice(0, 20)
  return { html: result.value, warnings }
}
