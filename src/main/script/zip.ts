// A .docx is a zip. Before handing one to the Word reader, read its central directory and refuse
// archives that would unpack to more than a script could need (a "zip bomb" unpacks a few MB to
// many GB, outside the reader's JavaScript heap limit). The declared sizes can lie; the reader
// process also has a memory watchdog (index.ts) for that case.

/** Total unpacked size a Word script may declare. */
export const MAX_WORD_UNPACKED_BYTES = 300 * 1024 * 1024
/** Most entries a Word script may have. */
export const MAX_WORD_ENTRIES = 5_000

/** Why the archive is refused, or null when its directory looks like a document's. */
export function checkZipDirectory(bytes: Uint8Array): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // End of central directory: 22 bytes plus a comment of up to 65 535 bytes, at the end.
  let eocd = -1
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 65_535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return 'it is not a complete zip archive'
  const entries = view.getUint16(eocd + 10, true)
  const dirSize = view.getUint32(eocd + 12, true)
  const dirOffset = view.getUint32(eocd + 16, true)
  if (entries === 0xffff || dirOffset === 0xffffffff) return 'it is a ZIP64 archive, which a Word document never needs'
  if (entries > MAX_WORD_ENTRIES) return `it has more than ${MAX_WORD_ENTRIES} parts`
  if (dirOffset + dirSize > eocd) return 'its zip directory is damaged'
  let at = dirOffset
  let total = 0
  for (let n = 0; n < entries; n++) {
    if (at + 46 > eocd || view.getUint32(at, true) !== 0x02014b50) return 'its zip directory is damaged'
    const unpacked = view.getUint32(at + 24, true)
    if (unpacked === 0xffffffff) return 'it is a ZIP64 archive, which a Word document never needs'
    total += unpacked
    if (total > MAX_WORD_UNPACKED_BYTES) return `it would unpack to more than ${Math.round(MAX_WORD_UNPACKED_BYTES / (1024 * 1024))} MB`
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  return null
}
