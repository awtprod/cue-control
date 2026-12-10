import { randomBytes } from 'node:crypto'
import { open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/**
 * Write `data` to `target` atomically: write a temp file beside it, fsync, rename over the target,
 * then fsync the directory (POSIX) so the rename itself is durable. On failure the temp file is
 * removed and the original target is untouched.
 */
export async function writeFileAtomic(target: string, data: string, mode = 0o644): Promise<void> {
  const dir = dirname(target)
  const temp = join(dir, `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const fh = await open(temp, 'wx', mode)
  let renamed = false
  try {
    try {
      await fh.writeFile(data, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    await rename(temp, target)
    renamed = true
  } finally {
    if (!renamed) {
      await unlink(temp).catch((err: unknown) => {
        // The temp file is already gone; nothing else to clean up. Anything else is worth knowing.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[show] could not remove temp file ${temp}:`, err)
      })
    }
  }
  await fsyncDir(dir)
}

async function fsyncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return // directories cannot be opened for fsync on Windows
  const dh = await open(dir, 'r')
  try {
    await dh.sync()
  } catch (err) {
    // Some filesystems (network mounts) refuse directory fsync; the data file itself is already synced.
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EPERM') throw err
  } finally {
    await dh.close()
  }
}
