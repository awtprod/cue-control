// The slice of Web Bluetooth the bridge uses. TypeScript's DOM library does not include Web
// Bluetooth, so these are declared here (structurally compatible with Chromium's objects).

export interface BleCharacteristic {
  readonly properties: { readonly write: boolean; readonly writeWithoutResponse: boolean }
  writeValueWithoutResponse?(value: BufferSource): Promise<void>
  writeValueWithResponse?(value: BufferSource): Promise<void>
  writeValue?(value: BufferSource): Promise<void>
}

export interface BleService {
  getCharacteristic(uuid: string): Promise<BleCharacteristic>
}

export interface BleGattServer {
  readonly connected: boolean
  connect(): Promise<BleGattServer>
  disconnect(): void
  getPrimaryService(uuid: string): Promise<BleService>
}

export interface BleDevice extends EventTarget {
  readonly id: string
  readonly name?: string | null
  readonly gatt?: BleGattServer | null
}

export interface RequestDeviceOptions {
  acceptAllDevices?: boolean
  filters?: Array<{ services?: string[]; name?: string; namePrefix?: string }>
  optionalServices?: string[]
}

export interface BluetoothLike {
  requestDevice(options: RequestDeviceOptions): Promise<BleDevice>
  /** Whether the computer has a usable Bluetooth adapter (false without one). */
  getAvailability?(): Promise<boolean>
  /** navigator.bluetooth is an EventTarget: 'availabilitychanged' carries `value: boolean`. */
  addEventListener?(type: 'availabilitychanged', listener: (event: Event) => void): void
  removeEventListener?(type: 'availabilitychanged', listener: (event: Event) => void): void
  /** Devices this origin was already granted. Only in Chromium with the new permissions backend. */
  getDevices?(): Promise<BleDevice[]>
}

export function getBluetooth(): BluetoothLike | null {
  const nav = navigator as Navigator & { bluetooth?: BluetoothLike }
  return nav.bluetooth ?? null
}

/** Write a frame to a characteristic, without response when the light allows it. */
export function writeFrame(ch: BleCharacteristic, bytes: Uint8Array): Promise<void> {
  const data = new Uint8Array(bytes)
  if (ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) return ch.writeValueWithoutResponse(data)
  if (ch.writeValueWithResponse) return ch.writeValueWithResponse(data)
  if (ch.writeValue) return ch.writeValue(data)
  return Promise.reject(new Error('The light has no writable characteristic'))
}
