// Reference-counted `lighting.subscribeFrames`, so the monitor and the setup view can both listen
// without one switching the stream off for the other.

import { useEffect, useState } from 'react'
import type { CueApi, LightingFrame } from '../../../shared/ipc'

export interface FrameFeed {
  subscribe(listener: (f: LightingFrame) => void, onError: (message: string) => void): () => void
}

export function createFrameFeed(api: CueApi): FrameFeed {
  const listeners = new Set<(f: LightingFrame) => void>()
  let off: (() => void) | null = null
  const setRemote = (on: boolean, onError: (m: string) => void) =>
    api.invoke('lighting.subscribeFrames', { on }).catch((err: unknown) => {
      if (on) onError(err instanceof Error ? err.message : String(err))
    })
  return {
    subscribe(listener, onError) {
      listeners.add(listener)
      if (off === null) {
        off = api.on('lighting.frame', (f) => listeners.forEach((l) => l(f)))
        void setRemote(true, onError)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && off !== null) {
          off()
          off = null
          void setRemote(false, onError)
        }
      }
    },
  }
}

/** The latest frame while mounted, or an error when live output is not available. */
export function useLightingFrame(feed: FrameFeed): { frame: LightingFrame | null; error: string | null } {
  const [frame, setFrame] = useState<LightingFrame | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => feed.subscribe(setFrame, setError), [feed])
  return { frame, error }
}
