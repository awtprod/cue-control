import { describe, expect, it, vi } from 'vitest'
import { createFrameFeed } from '../../../src/renderer/control/state/frames'
import type { CueApi, LightingFrame } from '../../../src/shared/ipc'

function fakeApi(fail: boolean) {
  const handlers = new Set<(f: LightingFrame) => void>()
  const invoke = vi.fn((_channel: string, _payload: { on: boolean }) => (fail ? Promise.reject(new Error("No handler registered for 'lighting.subscribeFrames'")) : Promise.resolve()))
  const api = {
    invoke,
    on: (_c: string, l: (f: LightingFrame) => void) => {
      handlers.add(l)
      return () => handlers.delete(l)
    },
    send: () => undefined,
    platform: 'linux',
  } as unknown as CueApi
  return { api, invoke, handlers }
}

const frame: LightingFrame = { timeMs: 1, fixtures: {}, universes: {}, outputs: {}, patch: [], ble: {} }

describe('frame feed', () => {
  it('subscribes once for many listeners and unsubscribes after the last', () => {
    const { api, invoke, handlers } = fakeApi(false)
    const feed = createFrameFeed(api)
    const a = vi.fn()
    const b = vi.fn()
    const offA = feed.subscribe(a, () => undefined)
    const offB = feed.subscribe(b, () => undefined)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenLastCalledWith('lighting.subscribeFrames', { on: true })
    handlers.forEach((h) => h(frame))
    expect(a).toHaveBeenCalledWith(frame)
    expect(b).toHaveBeenCalledWith(frame)
    offA()
    expect(invoke).toHaveBeenCalledTimes(1)
    offB()
    expect(invoke).toHaveBeenLastCalledWith('lighting.subscribeFrames', { on: false })
    expect(handlers.size).toBe(0)
  })

  it('tells every listener, including late ones, that live output is missing', async () => {
    const { api } = fakeApi(true)
    const feed = createFrameFeed(api)
    const e1 = vi.fn()
    const off = feed.subscribe(() => undefined, e1)
    await Promise.resolve()
    await Promise.resolve()
    expect(e1).toHaveBeenCalledWith("Live lighting output is not available: No handler registered for 'lighting.subscribeFrames'. Looks still run in the engine.")
    const e2 = vi.fn()
    feed.subscribe(() => undefined, e2)
    expect(e2).toHaveBeenCalledTimes(1)
    off()
  })
})
