import { createContext, useContext } from 'react'
import type { Controller } from './controller'
import type { SessionState } from './session'
import { useStore } from './store'
import type { ScriptState } from './script'
import type { StatusState, UiState } from './ui'

export const ControllerContext = createContext<Controller | null>(null)

export function useController(): Controller {
  const c = useContext(ControllerContext)
  if (c === null) throw new Error('useController outside ControllerContext')
  return c
}

export function useSession<S>(selector: (s: SessionState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(useController().session.store, selector, equal)
}

export function useUi<S>(selector: (s: UiState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(useController().ui, selector, equal)
}

export function useStatus<S>(selector: (s: StatusState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(useController().status, selector, equal)
}

export function useScript<S>(selector: (s: ScriptState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(useController().scripts.store, selector, equal)
}
