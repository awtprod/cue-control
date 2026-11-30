// The only bridge between renderers and main. Sandboxed: only `electron` may be required, so this
// file imports nothing at runtime except the channel name lists (no Zod).

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { CueApi } from '../shared/ipc'
import { EVENT_CHANNELS, INVOKE_CHANNELS, SEND_CHANNELS } from '../shared/ipcChannels'

const invokeAllowed = new Set<string>(INVOKE_CHANNELS)
const sendAllowed = new Set<string>(SEND_CHANNELS)
const eventAllowed = new Set<string>(EVENT_CHANNELS)

const api: CueApi = {
  invoke(channel, ...args) {
    if (!invokeAllowed.has(channel)) return Promise.reject(new Error(`Unknown channel ${String(channel)}`))
    return ipcRenderer.invoke(channel, args[0]) as never
  },
  send(channel, payload) {
    if (!sendAllowed.has(channel)) throw new Error(`Unknown channel ${String(channel)}`)
    ipcRenderer.send(channel, payload)
  },
  on(channel, listener) {
    if (!eventAllowed.has(channel)) throw new Error(`Unknown channel ${String(channel)}`)
    const wrapped = (_event: IpcRendererEvent, payload: unknown) => (listener as (p: unknown) => void)(payload)
    ipcRenderer.on(channel, wrapped)
    return () => {
      ipcRenderer.removeListener(channel, wrapped)
    }
  },
  platform: process.platform,
}

contextBridge.exposeInMainWorld('cue', api)
