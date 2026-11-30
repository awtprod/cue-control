// The script slice (DESIGN.md 3.4, 6): script.pick shows a native dialog and reads the picked file;
// script.load reads the loaded show's script again. Paths come from the dialog or from main's copy
// of the show, never from a renderer, and are resolved and trust-checked like media paths.

import { stat } from 'node:fs/promises'
import { app, dialog, utilityProcess } from 'electron'
import { SCRIPT_FILTERS } from '../../shared/script'
import type { SliceRegister } from '../context'
import { mediaLocation } from '../mediaTrust'
import { resolveMediaPath } from '../show'
import wordProcessPath from './wordProcess?modulePath'
import { loadScript, readAtMost, type ReadDeps } from './read'

const WORD_TIMEOUT_MS = 30_000
/** The reader is stopped above this much memory (KB). Its heap is capped too, but unzipped parts are not. */
const WORD_MAX_MEMORY_KB = 1_500_000
const WATCH_MS = 200

/** Convert in a utility process with a memory cap, killed if it takes too long. */
function convertWord(bytes: Uint8Array): Promise<{ html: string; warnings: string[] }> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(wordProcessPath, [], { serviceName: 'Cue Control Word reader', execArgv: ['--max-old-space-size=1024'], stdio: 'ignore' })
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(watch)
      child.kill()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new Error('it took too long'))), WORD_TIMEOUT_MS)
    // Memory watchdog: the declared sizes checked before (zip.ts) can lie.
    const watch = setInterval(() => {
      const pid = child.pid
      const used = pid === undefined ? undefined : app.getAppMetrics().find((m) => m.pid === pid)?.memory.workingSetSize
      if (used !== undefined && used > WORD_MAX_MEMORY_KB) finish(() => reject(new Error('it needs too much memory')))
    }, WATCH_MS)
    child.once('spawn', () => child.postMessage(bytes))
    child.on('message', (m: unknown) => {
      const r = m as { ok?: boolean; html?: unknown; warnings?: unknown; error?: unknown }
      if (r.ok === true && typeof r.html === 'string') {
        const warnings = Array.isArray(r.warnings) ? r.warnings.filter((w): w is string => typeof w === 'string') : []
        finish(() => resolve({ html: r.html as string, warnings }))
      } else finish(() => reject(new Error(typeof r.error === 'string' ? r.error : 'unknown error')))
    })
    child.once('exit', (code) => finish(() => reject(new Error(`the reader stopped (${code}); the file may be damaged or too large`))))
  })
}

export const register: SliceRegister = (ctx) => {
  const log = ctx.log.child('script')
  const deps: ReadDeps = { stat, readFile: readAtMost, convertWord }

  const offPick = ctx.ipc.handle('script.pick', async (_payload, sender) => {
    const parent = ctx.windows.get('control')
    const owner = parent && parent.webContents === sender ? parent : null
    const opts = { title: 'Choose the script', properties: ['openFile' as const], filters: SCRIPT_FILTERS.map((f) => ({ ...f })) }
    const picked = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts)
    const abs = picked.canceled ? null : (picked.filePaths[0] ?? null)
    if (abs === null) return null
    const stored = ctx.mediaPaths.toStored(abs)
    // The operator chose this file just now, so it is read even on a network computer (the show's
    // network review then asks whether to trust that computer for later). Device paths never.
    const blocked = mediaLocation(abs).kind === 'device'
    const r = await loadScript(stored, blocked ? null : abs, 'Cue Control does not open device paths', deps)
    if (!r.ok) log.warn(`could not read the picked script ${abs}: ${r.error}`)
    return r
  })

  const offLoad = ctx.ipc.handle('script.load', async () => {
    // A question about the show's network computers is answered first.
    await ctx.mediaPaths.settled()
    const script = ctx.show.current().script
    if (script === null) return null
    const abs = ctx.mediaPaths.resolve(script.path)
    const why =
      resolveMediaPath(script.path, ctx.show.path()) === null
        ? 'The script is stored relative to the show file: save the show first'
        : 'The script is on a network computer you have not allowed (or a device path)'
    const r = await loadScript(script.path, abs, why, deps)
    if (!r.ok) log.warn(`could not read the script ${script.path}: ${r.error}`)
    return r
  })

  return () => {
    offPick()
    offLoad()
  }
}
