// Reference-counted `lighting.subscribeFrames`, so the monitor and the setup view can both listen
// without one switching the stream off for the other.

import { useEffect, useState } from 'react'
import type { CueApi, LightingFrame } from '../../../shared/ipc'

export interface FrameFeed {
  subscribe(listener: (f: LightingFrame) => void, onError: (message: string) => void): () => void
}

function describe(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return /No handler registered/i.test(m)
    ? 'Live lighting output is not available yet: it arrives with the lighting update. Looks still run in the engine.'
    : `Live lighting output failed: ${m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`
}

export function createFrameFeed(api: CueApi): FrameFeed {
  const listeners = new Set<(f: LightingFrame) => void>()
  const errorListeners = new Set<(m: string) => void>()
  let off: (() => void) | null = null
  let lastError: string | null = null
  return {
    subscribe(listener, onError) {
      listeners.add(listener)
      errorListeners.add(onError)
      if (off === null) {
        lastError = null
        off = api.on('lighting.frame', (f) => listeners.forEach((l) => l(f)))
        api.invoke('lighting.subscribeFrames', { on: true }).catch((err: unknown) => {
          lastError = describe(err)
          errorListeners.forEach((l) => l(lastError as string))
        })
      } else if (lastError !== null) {
        onError(lastError)
      }
      return () => {
        listeners.delete(listener)
        errorListeners.delete(onError)
        if (listeners.size === 0 && off !== null) {
          off()
          off = null
          // Switching off can only fail when the handler is missing, which was already reported.
          api.invoke('lighting.subscribeFrames', { on: false }).catch(() => undefined)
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
