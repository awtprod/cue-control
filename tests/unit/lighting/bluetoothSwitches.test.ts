import { describe, expect, it } from 'vitest'
import { enableWebBluetooth, mergeSwitchList } from '../../../src/main/lighting/bluetoothSwitches'

/** Chromium keeps the last value of a repeated switch, like this fake. */
function commandLine(initial: Record<string, string> = {}) {
  const switches = new Map(Object.entries(initial))
  return {
    switches,
    getSwitchValue: (name: string) => switches.get(name) ?? '',
    appendSwitch: (name: string, value?: string) => void switches.set(name, value ?? ''),
  }
}

describe('Web Bluetooth switches', () => {
  it('enables the WebBluetooth feature and the getDevices() blink feature, and not the new permissions backend', () => {
    const cl = commandLine()
    enableWebBluetooth(cl)
    expect(cl.switches.get('enable-features')).toBe('WebBluetooth')
    expect(cl.switches.get('enable-blink-features')).toBe('WebBluetoothGetDevices')
    expect([...cl.switches.values()].join(',')).not.toMatch(/NewPermissionsBackend/)
  })

  it('keeps features another part of the app already enabled, and is idempotent', () => {
    const cl = commandLine({ 'enable-features': 'PlatformHEVCDecoderSupport, Foo', 'enable-blink-features': 'Bar' })
    enableWebBluetooth(cl)
    enableWebBluetooth(cl)
    expect(cl.switches.get('enable-features')).toBe('PlatformHEVCDecoderSupport,Foo,WebBluetooth')
    expect(cl.switches.get('enable-blink-features')).toBe('Bar,WebBluetoothGetDevices')
  })

  it('mergeSwitchList', () => {
    expect(mergeSwitchList('', ['A'])).toBe('A')
    expect(mergeSwitchList('A,,B', ['B', 'C'])).toBe('A,B,C')
  })
})
