// The Word reader's zip checks (src/main/script/zip.ts): what a .docx's central directory may declare.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkZipDirectory, MAX_WORD_UNPACKED_BYTES } from '../../../src/main/script/zip'

const fixture = new Uint8Array(readFileSync(join(__dirname, '../../../examples/script/lighthouse-keeper.docx')))

/** A stored zip whose central directory declares the given unpacked sizes (no real data needed). */
function zipDeclaring(sizes: number[], comment = ''): Uint8Array {
  const central: Buffer[] = []
  for (const [i, size] of sizes.entries()) {
    const name = Buffer.from(`part${i}.xml`)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt32LE(size, 24)
    cd.writeUInt16LE(name.length, 28)
    central.push(cd, name)
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(sizes.length, 8)
  end.writeUInt16LE(sizes.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(0, 16)
  end.writeUInt16LE(Buffer.byteLength(comment), 20)
  return new Uint8Array(Buffer.concat([dir, end, Buffer.from(comment)]))
}

describe('checkZipDirectory', () => {
  it('accepts a real Word document', () => {
    expect(checkZipDirectory(fixture)).toBeNull()
  })

  it('accepts a directory just under the unpacked limit, also with an archive comment', () => {
    expect(checkZipDirectory(zipDeclaring([MAX_WORD_UNPACKED_BYTES - 10, 10], 'made by a tool'))).toBeNull()
  })

  it('refuses an archive that would unpack to more than the limit', () => {
    expect(checkZipDirectory(zipDeclaring([MAX_WORD_UNPACKED_BYTES, 1]))).toMatch(/unpack to more than 300 MB/)
  })

  it('refuses ZIP64 sizes', () => {
    expect(checkZipDirectory(zipDeclaring([0xffffffff]))).toMatch(/ZIP64/)
  })

  it('refuses a truncated archive or a damaged directory', () => {
    expect(checkZipDirectory(fixture.subarray(0, fixture.byteLength - 10))).toMatch(/not a complete zip/)
    const bad = zipDeclaring([10, 10])
    bad[0] = 0 // first central directory signature broken
    expect(checkZipDirectory(bad)).toMatch(/damaged/)
    expect(checkZipDirectory(new Uint8Array([0x50, 0x4b]))).toMatch(/not a complete zip/)
  })
})
