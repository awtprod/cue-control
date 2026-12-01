// Chromium switches Web Bluetooth needs in Electron 45. They must be set before app 'ready'
// (the bootstrap calls the slice's preReady()).
//
// - Feature `WebBluetooth` (content/public/common/content_features.cc, disabled by default):
//   without it `navigator.bluetooth` is undefined on Linux. Blink ships the API as stable on Windows,
//   macOS, ChromeOS and Android and as experimental elsewhere (runtime_enabled_features.json5), so
//   on Windows and macOS this switch changes nothing; it is set everywhere for one code path.
// - Blink feature `WebBluetoothGetDevices`: exposes navigator.bluetooth.getDevices() (experimental
//   on every platform). It uses Chromium's in-memory allowed-devices map, so it can return devices
//   the operator chose earlier in this run (e.g. after a window reload); nothing survives a restart.
// - NOT `WebBluetoothNewPermissionsBackend`: with it Chromium asks the embedder's Bluetooth delegate
//   for permitted devices and device addresses, and Electron 45's delegate does not implement those
//   (GetPermittedDevices returns nothing, GetDeviceAddress returns ""), which makes every GATT call
//   on a chosen device fail as "device not allowed" and gets the renderer killed.

export const WEB_BLUETOOTH_FEATURES: readonly string[] = ['WebBluetooth']
export const WEB_BLUETOOTH_BLINK_FEATURES: readonly string[] = ['WebBluetoothGetDevices']

export interface CommandLineLike {
  getSwitchValue(name: string): string
  appendSwitch(name: string, value?: string): void
}

/**
 * Add names to a comma-separated feature list, keeping what is there. Needed because a second
 * appendSwitch('enable-features', ...) replaces the first value instead of adding to it.
 */
export function mergeSwitchList(existing: string, add: readonly string[]): string {
  const names = existing
    .split(',')
    .map((n) => n.trim())
    .filter((n) => n !== '')
  for (const n of add) if (!names.includes(n)) names.push(n)
  return names.join(',')
}

export function enableWebBluetooth(commandLine: CommandLineLike): void {
  for (const [name, add] of [
    ['enable-features', WEB_BLUETOOTH_FEATURES],
    ['enable-blink-features', WEB_BLUETOOTH_BLINK_FEATURES],
  ] as const) {
    const merged = mergeSwitchList(commandLine.getSwitchValue(name), add)
    commandLine.appendSwitch(name, merged)
  }
}
