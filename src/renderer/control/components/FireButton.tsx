// The button that fires a cue and its followers (cue list, inspector, look editor). One activation per
// press: the second click of a double-click and key auto-repeat are ignored, and focus goes back
// to the show afterwards, so a later Enter or Space cannot fire it again by accident.

import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { useController } from '../state/hooks'

interface FireButtonProps {
  cueId: string
  children: ReactNode
  className?: string
  testId?: string
  title?: string
  ariaLabel?: string
  tabIndex?: number
}

export function FireButton({ cueId, children, className, testId, title, ariaLabel, tabIndex }: FireButtonProps) {
  const c = useController()
  return (
    <button
      type="button"
      className={className}
      data-testid={testId}
      title={title}
      aria-label={ariaLabel}
      tabIndex={tabIndex}
      onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
        // A held Enter must not fire again and again.
        if (e.repeat) e.preventDefault()
      }}
      onClick={(e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        e.currentTarget.blur()
        if (e.detail > 1) return
        void c.fire(cueId)
      }}
    >
      {children}
    </button>
  )
}
