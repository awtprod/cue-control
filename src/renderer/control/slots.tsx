// Integration slots for the lighting slice's Bluetooth bridge (src/renderer/control/ble/**).
// A later integration step replaces this file's bodies; the operator UI only depends on these two
// exports and never imports ble/ directly.

/** Shown in the fixture editor for a Bluetooth fixture: pairing and connection state. */
export function BleFixtureSlot({ fixtureId }: { fixtureId: string }) {
  return (
    <p className="note" data-testid="ble-slot" data-fixture-id={fixtureId}>
      Bluetooth pairing arrives with the lighting update. Until then this light is part of looks but
      nothing is sent to it.
    </p>
  )
}

/** Start the Bluetooth bridges once at app start. Returns a stop function. */
export function startBridges(): () => void {
  return () => undefined
}
