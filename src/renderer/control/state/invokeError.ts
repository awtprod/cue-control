import { errorMessage } from '../../../shared/errorMessage'

/** A failed invoke in plain words: Electron's "Error invoking remote method" wrapper removed, then the shared helper. */
export function invokeErrorMessage(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return errorMessage(m.replace(/^Error invoking remote method '[^']+':\s*/, ''))
}
