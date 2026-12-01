// The Bluetooth bridge (src/renderer/control/ble/**, the lighting slice) plugged into the operator
// UI. This is the only file that imports it.

import { BleFixturePanel, NEEWER_MODELS, startBleBridge } from './ble'
import { setBleDevice, setBleField } from './model/setup'
import { useController, useSession } from './state/hooks'
import { Select } from './components/fields'

const AUTOMATIC = '__auto'

/** Shown in the fixture editor for a Bluetooth fixture: model, device, connection, test flash. */
export function BleFixtureSlot({ fixtureId }: { fixtureId: string }) {
  const c = useController()
  const variant = useSession((s) => {
    const f = s.show.lighting.fixtures.find((x) => x.id === fixtureId)
    return f?.kind === 'ble' ? f.variant : null
  })
  const known = variant === null || NEEWER_MODELS.includes(variant)
  return (
    <div className="ble-slot" data-testid="ble-slot" data-fixture-id={fixtureId}>
      <Select<string>
        label="Model"
        className="ble-model"
        value={variant ?? AUTOMATIC}
        testId="ble-model"
        options={[
          { value: AUTOMATIC, label: 'Automatic' },
          ...NEEWER_MODELS.map((m) => ({ value: m, label: m })),
          ...(known ? [] : [{ value: variant, label: `${variant} (not in the list)` }]),
        ]}
        onChange={(v) => c.change((s) => setBleField(s, fixtureId, 'variant', v === AUTOMATIC ? null : v))}
      />
      <BleFixturePanel
        fixtureId={fixtureId}
        onDeviceChosen={(name, deviceId) => c.change((s) => setBleDevice(s, fixtureId, name, deviceId))}
        onDeviceForgotten={() => c.change((s) => setBleDevice(s, fixtureId, null, null))}
      />
    </div>
  )
}

/** Start the Bluetooth bridge once at app start. Returns its stop function. */
export function startBridges(): () => void {
  return startBleBridge()
}
