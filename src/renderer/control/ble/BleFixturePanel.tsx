// Operator panel for one Bluetooth fixture: choose its device, see the connection, test flash.

import { errorMessage } from '../../../shared/errorMessage'
import { useState, useSyncExternalStore } from 'react'
import type { BridgeSnapshot } from './bridge'
import { bleBridgeSnapshot, getBleBridge, NOT_RUNNING, subscribeBleBridge } from './store'
import './ble.css'

export interface BleFixturePanelProps {
  fixtureId: string
  /**
   * Called with the chosen device's advertised name and the system's Bluetooth id of that unit
   * (null when not known), so the UI can store them as the fixture's `deviceName` and `deviceId`.
   */
  onDeviceChosen?: (deviceName: string, deviceId: string | null) => void
  /** Forget was pressed: clear the fixture's saved `deviceName` and `deviceId`, or a reload brings the device back. */
  onDeviceForgotten?: () => void
}

const CONNECTION_LABEL = {
  disconnected: 'Not connected',
  connecting: 'Connecting…',
  connected: 'Connected',
  error: 'Problem',
} as const

function useBridge(): BridgeSnapshot | null {
  return useSyncExternalStore(subscribeBleBridge, bleBridgeSnapshot)
}

export function BleFixturePanel({ fixtureId, onDeviceChosen, onDeviceForgotten }: BleFixturePanelProps) {
  const snapshot = useBridge()
  const [error, setError] = useState<string | null>(null)
  const bridge = getBleBridge()
  const snap = snapshot ?? NOT_RUNNING
  const light = snap.lights[fixtureId]
  const chooser = snap.chooser?.fixtureId === fixtureId ? snap.chooser : null
  const connection = light?.connection ?? 'disconnected'
  const noAdapter = snap.availability === 'unavailable'

  const run = (how: 'choose' | 'reselect') => {
    if (bridge === null) return
    setError(null)
    ;(how === 'reselect' ? bridge.reselect(fixtureId) : bridge.choose(fixtureId)).then(
      (chosen) => {
        if (chosen !== null && chosen.deviceName !== null) onDeviceChosen?.(chosen.deviceName, chosen.deviceId)
      },
      (err: unknown) => setError(errorMessage(err)),
    )
  }

  return (
    <section className="ble-panel" data-testid="ble-panel" data-fixture-id={fixtureId} data-connection={connection}>
      <header className="ble-panel__header">
        <span className="ble-panel__title">Bluetooth light</span>
        <span className={`ble-panel__status ble-panel__status--${connection}`} data-testid="ble-connection">
          {CONNECTION_LABEL[connection]}
        </span>
      </header>

      {snapshot === null ? (
        <p className="ble-panel__message">The Bluetooth bridge is not running in this window.</p>
      ) : !snap.supported ? (
        <p className="ble-panel__message" data-testid="ble-availability">
          {snap.availabilityMessage ?? 'Web Bluetooth is not available in this window.'}
        </p>
      ) : (
        <>
          {snap.availability === 'checking' ? (
            <p className="ble-panel__note" data-testid="ble-availability">Checking for a Bluetooth adapter…</p>
          ) : snap.availabilityMessage !== null ? (
            <p className="ble-panel__message ble-panel__message--error" data-testid="ble-availability">
              {snap.availabilityMessage}
            </p>
          ) : null}
          <dl className="ble-panel__facts">
            <dt>Device</dt>
            <dd>{light?.deviceName ?? 'None chosen'}</dd>
            <dt>Model</dt>
            <dd>{light?.model ?? 'Unknown'}</dd>
          </dl>
          {light?.message ? <p className="ble-panel__message">{light.message}</p> : null}
          {light?.modelNote ? <p className="ble-panel__note">{light.modelNote}</p> : null}
          {error !== null ? <p className="ble-panel__message ble-panel__message--error">{error}</p> : null}

          <div className="ble-panel__actions">
            {light?.needsReselect ? (
              <button type="button" className="ble-panel__primary" onClick={() => run('reselect')} disabled={chooser !== null || noAdapter} data-testid="ble-reselect">
                Re-select {light.deviceName}
              </button>
            ) : null}
            <button type="button" onClick={() => run('choose')} disabled={chooser !== null || noAdapter}>
              {light?.hasDevice || light?.needsReselect ? 'Choose another device…' : 'Choose device…'}
            </button>
            {light?.hasDevice && connection !== 'connected' && connection !== 'connecting' ? (
              <button type="button" onClick={() => bridge?.reconnect(fixtureId)}>
                Reconnect
              </button>
            ) : null}
            <button type="button" onClick={() => setError(bridge?.testFlash(fixtureId) ?? null)} disabled={connection !== 'connected'} data-testid="ble-test-flash">
              Test flash
            </button>
            {light?.hasDevice || light?.deviceName ? (
              <button
                type="button"
                className="ble-panel__quiet"
                data-testid="ble-forget"
                onClick={() => {
                  bridge?.forget(fixtureId)
                  onDeviceForgotten?.()
                }}
              >
                Forget
              </button>
            ) : null}
          </div>

          {chooser !== null ? (
            <div className="ble-panel__chooser" role="dialog" aria-label="Choose a Bluetooth device">
              <p className="ble-panel__chooser-title">
                {chooser.preselectId !== null
                  ? `Looking for the saved ${chooser.preselect ?? 'light'}…`
                  : chooser.devices.length === 0
                    ? chooser.preselect !== null
                      ? `Looking for ${chooser.preselect}…`
                      : 'Scanning for lights…'
                    : chooser.preselect !== null
                      ? `Pick which ${chooser.preselect} this is`
                      : 'Choose the light'}
              </p>
              <ul className="ble-panel__devices">
                {chooser.devices.map((d) => (
                  <li key={d.deviceId}>
                    <button
                      type="button"
                      className={
                        (chooser.preselectId !== null ? d.deviceId === chooser.preselectId : d.deviceName === chooser.preselect)
                          ? 'ble-panel__device ble-panel__device--preselected'
                          : d.neewer
                            ? 'ble-panel__device'
                            : 'ble-panel__device ble-panel__device--other'
                      }
                      onClick={() => bridge?.pick(d.deviceId)}
                    >
                      {d.label}
                    </button>
                  </li>
                ))}
              </ul>
              <button type="button" className="ble-panel__quiet" onClick={() => bridge?.pick(null)} disabled={chooser.requestId === null}>
                Cancel
              </button>
            </div>
          ) : null}
        </>
      )}

      <p className="ble-panel__help">
        Neewer lights over Bluetooth. Unverified against real lights: if a light ignores changes, set its model in the fixture
        settings. Keep the light out of the Neewer phone app while the show runs. After the app restarts or this window
        reloads, a light usually has to be re-selected once (Re-select): this version of the app cannot restore Bluetooth
        permissions on its own. A light chosen here is remembered by its own Bluetooth id, so Re-select finds that unit
        again even when several lights share a name; a light saved by name only has to be picked from the list once.
      </p>
    </section>
  )
}
