import type { CueApi } from '../shared/ipc'

declare global {
  interface Window {
    /** Exposed by src/preload/index.ts. */
    readonly cue: CueApi
  }
}

export {}
