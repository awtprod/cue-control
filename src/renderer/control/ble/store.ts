// The bridge singleton shared by startBleBridge() and BleFixturePanel.

import { BleBridge, type BridgeSnapshot } from './bridge'
import { getBluetooth } from './webBluetooth'
import { browserClock } from './writeQueue'

let current: BleBridge | null = null
const storeListeners = new Set<() => void>()
let unsubscribeCurrent: (() => void) | null = null

function emit(): void {
  for (const l of storeListeners) l()
}

/** Start the headless bridge (idempotent). Returns a function that stops it and drops every connection. */
export function startBleBridge(): () => void {
  if (current === null) {
    const bridge = new BleBridge(window.cue, getBluetooth(), browserClock)
    bridge.start()
    current = bridge
    unsubscribeCurrent = bridge.subscribe(emit)
    emit()
  }
  const mine = current
  return () => {
    if (current !== mine) return
    unsubscribeCurrent?.()
    unsubscribeCurrent = null
    current = null
    mine.stop()
    emit()
  }
}

/** The running bridge, or null before startBleBridge() (for the panel). */
export function getBleBridge(): BleBridge | null {
  return current
}

export const NOT_RUNNING: BridgeSnapshot = Object.freeze({ supported: false, availability: 'unknown', availabilityMessage: null, lights: {}, chooser: null })

export function subscribeBleBridge(listener: () => void): () => void {
  storeListeners.add(listener)
  return () => storeListeners.delete(listener)
}

export function bleBridgeSnapshot(): BridgeSnapshot | null {
  return current?.getSnapshot() ?? null
}

