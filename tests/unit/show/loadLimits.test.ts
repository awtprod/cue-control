// Opening a show refuses things that are not small regular files before reading them: a FIFO named
// *.cueshow would block the read forever, a huge file would exhaust memory in main.

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_SHOW_FILE_BYTES, ShowStore } from '../../../src/main/show'
import { createShow } from '../../../src/shared/defaults'
import { serializeShow } from '../../../src/shared/load'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-load-limits-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('show file limits', () => {
  it('refuses a file over 16 MB with a clear message, without reading it', async () => {
    const big = join(dir, 'big.cueshow')
    await writeFile(big, '')
    await truncate(big, MAX_SHOW_FILE_BYTES + 1) // sparse: no real 16 MB written
    await expect(new ShowStore().load(big)).rejects.toThrow(/is 16\.0 MB; show files are at most 16 MB/)
  })

  it('accepts a file at the limit (the cap is not off by one)', async () => {
    const show = serializeShow(createShow('Padded'))
    const padded = join(dir, 'padded.cueshow')
    await writeFile(padded, show + ' '.repeat(MAX_SHOW_FILE_BYTES - Buffer.byteLength(show)))
    expect((await new ShowStore().load(padded)).show.name).toBe('Padded')
  })

  it('refuses a directory named *.cueshow', async () => {
    const d = join(dir, 'folder.cueshow')
    await mkdir(d)
    await expect(new ShowStore().load(d)).rejects.toThrow(/is not a regular file/)
  })

  it.skipIf(process.platform === 'win32')('refuses a FIFO named *.cueshow instead of blocking on it', async () => {
    const fifo = join(dir, 'pipe.cueshow')
    execFileSync('mkfifo', [fifo])
    await expect(new ShowStore().load(fifo)).rejects.toThrow(/is not a regular file/)
  }, 5_000)
})
