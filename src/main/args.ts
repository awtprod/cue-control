/** `--show <path>`, `--show=<path>`, or the CUE_SHOW environment variable (the flag wins). */
export function showPathFromArgs(argv: readonly string[], env: NodeJS.ProcessEnv): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    if (a === '--show' && i + 1 < argv.length) return argv[i + 1] as string
    if (a.startsWith('--show=')) return a.slice('--show='.length)
  }
  const fromEnv = env['CUE_SHOW']
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : null
}
