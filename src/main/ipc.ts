import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { invokeRequestSchemas, sendPayloadSchemas } from '../shared/ipc'
import type { Logger, TypedIpc, WindowRegistry } from './context'
import { isTrustedSender } from './ipcSender'
import type { z } from 'zod'

function describe(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : '(payload)'}: ${i.message}`)
    .join('; ')
}

export function createTypedIpc(windows: WindowRegistry, log: Logger): TypedIpc {
  const fromUs = (e: IpcMainEvent | IpcMainInvokeEvent) => isTrustedSender(e, (c) => windows.roleOf(c))

  return {
    handle(channel, handler, options) {
      const schema = invokeRequestSchemas[channel] as z.ZodType
      ipcMain.handle(channel, async (event, payload: unknown) => {
        if (!fromUs(event)) throw new Error(`${channel}: sender is not the main frame of a Cue Control window`)
        const parsed = schema.safeParse(payload)
        if (!parsed.success) {
          const message = `Invalid payload for ${channel}: ${describe(parsed.error)}`
          log.warn(message)
          if (options?.onInvalid) return options.onInvalid(message)
          throw new Error(message)
        }
        return handler(parsed.data as Parameters<typeof handler>[0], event.sender)
      })
      return () => ipcMain.removeHandler(channel)
    },
    on(channel, handler) {
      const schema = sendPayloadSchemas[channel] as z.ZodType
      const listener = (event: IpcMainEvent, payload: unknown) => {
        if (!fromUs(event)) {
          log.warn(`${channel}: ignored a message from an unknown sender`)
          return
        }
        const parsed = schema.safeParse(payload)
        if (!parsed.success) {
          log.warn(`Invalid payload for ${channel}: ${describe(parsed.error)}`)
          return
        }
        try {
          handler(parsed.data as Parameters<typeof handler>[0], event.sender)
        } catch (err) {
          log.error(`${channel} handler threw`, err)
        }
      }
      ipcMain.on(channel, listener)
      return () => ipcMain.removeListener(channel, listener)
    },
    send(target, channel, payload) {
      if (!target.isDestroyed()) target.send(channel, payload)
    },
    broadcast(channel, payload, filter) {
      for (const { role, window } of windows.all()) {
        if (filter && !filter(role)) continue
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload)
      }
    },
  }
}
