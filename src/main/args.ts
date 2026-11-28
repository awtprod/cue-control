import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SHOW_FILE_EXTENSION } from '../shared/schema'

/**
 * The show to open at launch: `--show <path>` or `--show=<path>`, else `--demo` (the bundled demo
 * show at `demoPath`), else a show file the OS passed as a plain argument (a double-clicked
 * `.cueshow`, see {@link showFileFromOsArgs}), else the CUE_SHOW environment variable.
 */
export function showPathFromArgs(argv: readonly string[], env: NodeJS.ProcessEnv, demoPath?: string): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    if (a === '--show' && i + 1 < argv.length) return argv[i + 1] as string
    if (a.startsWith('--show=')) return a.slice('--show='.length)
  }
  if (demoPath !== undefined && argv.includes('--demo')) return demoPath
  const fromOs = showFileFromOsArgs(argv)
  if (fromOs !== null) return fromOs
  const fromEnv = env['CUE_SHOW']
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : null
}

/**
 * A show file handed over by the OS file association: Windows passes the path as an argument, Linux
 * desktop entries (`%U`) pass a path or a `file://` URL. Only arguments that name a `.cueshow` file
 * count; switches and anything else are ignored. argv[0] (the executable) is never a show.
 * The file itself is not trusted: it still goes through the validated open path.
 */
export function showFileFromOsArgs(argv: readonly string[]): string | null {
  for (let i = argv.length - 1; i >= 1; i--) {
    const path = osPathFromArg(argv[i] as string)
    if (path !== null && isShowFileName(path)) return path
  }
  return null
}

function osPathFromArg(arg: string): string | null {
  if (arg === '' || arg.startsWith('-')) return null
  if (/^file:/i.test(arg)) {
    try {
      return fileURLToPath(arg)
    } catch {
      return null // not a local file URL (e.g. file://otherhost/...): not something we can open
    }
  }
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(arg)) return null // any other URL scheme
  return arg
}

/** True when the name ends in `.cueshow` (any case). */
export function isShowFileName(path: string): boolean {
  return path.toLowerCase().endsWith(SHOW_FILE_EXTENSION)
}

/** An absolute path for a show path given relative to `cwd` (the launching process's working directory). */
export function absoluteShowPath(path: string, cwd: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path)
}
