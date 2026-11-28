// Bluetooth bridge for the control window. Self-contained: imports nothing from the rest of the
// control UI. Mount it with:
//
//   const stop = startBleBridge()      // once, when the control window starts; call stop() on teardown
//   <BleFixturePanel fixtureId={id} onDeviceChosen={(name) => ...store name as the fixture's deviceName} />
//
// Unverified against real lights.

export { BleFixturePanel, type BleFixturePanelProps } from './BleFixturePanel'
export { NEEWER_MODELS } from './neewer'
export type { BridgeSnapshot, LightView } from './bridge'
export { getBleBridge, startBleBridge } from './store'
