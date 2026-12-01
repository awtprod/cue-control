// A minimal external store with selector subscriptions, so a 10 Hz status stream only re-renders
// the components whose slice actually changed.

import { useCallback, useRef, useSyncExternalStore } from 'react'

export interface Store<T> {
  get: () => T
  set: (next: T | ((prev: T) => T)) => void
  subscribe: (listener: () => void) => () => void
}

export function createStore<T>(initial: T): Store<T> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set(next) {
      const value = typeof next === 'function' ? (next as (prev: T) => T)(state) : next
      if (Object.is(value, state)) return
      state = value
      for (const l of [...listeners]) l()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

interface Cache<T, S> {
  state: T
  selector: (s: T) => S
  value: S
}

/** Subscribe to a slice of a store. Re-renders only when `equal` says the slice changed. */
export function useStore<T, S>(store: Store<T>, selector: (s: T) => S, equal: (a: S, b: S) => boolean = Object.is): S {
  const cache = useRef<Cache<T, S> | null>(null)
  const getSnapshot = useCallback(() => {
    const state = store.get()
    const prev = cache.current
    if (prev !== null && prev.state === state && prev.selector === selector) return prev.value
    const value = selector(state)
    if (prev !== null && equal(prev.value, value)) {
      cache.current = { state, selector, value: prev.value }
      return prev.value
    }
    cache.current = { state, selector, value }
    return value
  }, [store, selector, equal])
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

export function shallowArrayEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
}
