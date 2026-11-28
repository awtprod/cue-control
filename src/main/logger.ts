import type { Logger } from './context'

export function createLogger(scope = 'main'): Logger {
  const prefix = `[${scope}]`
  return {
    info: (m, ...r) => console.log(prefix, m, ...r),
    warn: (m, ...r) => console.warn(prefix, m, ...r),
    error: (m, ...r) => console.error(prefix, m, ...r),
    child: (s) => createLogger(`${scope}:${s}`),
  }
}
