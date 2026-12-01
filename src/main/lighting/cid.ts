// The sACN component identifier: one UUID per install, so receivers see the same source across
// restarts (they track sources by CID). Stored as text in the app's userData folder.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from '../context'
import { uuidToBytes } from './packets'

export const CID_FILE = 'sacn-cid.txt'

/**
 * Read the stored CID, or create and store one. A broken or unreadable file is replaced; if the
 * new one cannot be written the CID still works for this run (and a warning is logged).
 */
export async function loadOrCreateCid(dir: string, log: Logger): Promise<Uint8Array> {
  const file = join(dir, CID_FILE)
  try {
    const stored = uuidToBytes(await readFile(file, 'utf8'))
    if (stored !== null) return stored
    log.warn(`${CID_FILE} is not a UUID; making a new sACN CID`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`could not read ${CID_FILE}; making a new sACN CID`, err)
  }
  const uuid = randomUUID()
  const bytes = uuidToBytes(uuid) as Uint8Array
  try {
    await mkdir(dir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, `${uuid}\n`, 'utf8')
    await rename(tmp, file)
  } catch (err) {
    log.warn('could not store the sACN CID; receivers will see a new source after a restart', err)
  }
  return bytes
}
