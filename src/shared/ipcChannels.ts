// Channel names only, no runtime dependencies, so the sandboxed preload can import it cheaply.
// The payload and result types live in ipc.ts.

/** Renderer -> main, request/response (ipcRenderer.invoke). */
export const INVOKE_CHANNELS = [
  'show.get',
  'show.replace',
  'show.new',
  'show.open',
  'show.save',
  'show.saveAs',
  'media.pick',
  'media.reprobe',
  'transport.go',
  'transport.fire',
  'transport.setPlayhead',
  'transport.release',
  'transport.stop',
  'transport.skip',
  'transport.stopAll',
  'transport.panic',
  'transport.setLightMaster',
  'transport.setBlackout',
  'transport.status',
  'system.displays',
  'system.serialPorts',
  'system.networkInterfaces',
  'lighting.testOutput',
  'lighting.identify',
  'lighting.subscribeFrames',
  'show.mapMediaPaths',
  'media.check',
  'script.pick',
  'script.load',
  'midi.status',
  'midi.refresh',
  'midi.test',
  'playlist.pick',
  'playlist.list',
  'spotify.status',
  'spotify.setClientId',
  'spotify.connect',
  'spotify.cancelConnect',
  'spotify.disconnect',
  'spotify.devices',
  'spotify.lookup',
  'spotify.test',
  'spotify.testStop',
] as const

/** Renderer -> main, fire and forget (ipcRenderer.send). */
export const SEND_CHANNELS = ['ble.state', 'ble.chooseDevice', 'media.event', 'media.probeResult', 'show.flushed', 'show.pending', 'midi.state', 'midi.ack', 'midi.failed'] as const

/** Main -> renderer events (webContents.send). */
export const EVENT_CHANNELS = [
  'show.changed',
  'show.dirty',
  'show.flushRequest',
  'menu.command',
  'engine.status',
  'lighting.frame',
  'ble.command',
  'ble.fixtures',
  'ble.devices',
  'media.command',
  'media.probe',
  'midi.command',
  'midi.status',
  'spotify.status',
] as const

export type InvokeChannel = (typeof INVOKE_CHANNELS)[number]
export type SendChannel = (typeof SEND_CHANNELS)[number]
export type EventChannel = (typeof EVENT_CHANNELS)[number]
