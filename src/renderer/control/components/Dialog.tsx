// A native <dialog>: modal ones trap focus and close on Escape; non-modal ones float over the
// window and leave the transport shortcuts working.

import { useEffect, useRef, type ReactNode } from 'react'
import { CloseIcon } from './icons'

interface DialogProps {
  title: string
  onClose: () => void
  children: ReactNode
  modal?: boolean
  className?: string
  testId?: string
  footer?: ReactNode
}

export function Dialog({ title, onClose, children, modal = true, className, testId, footer }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (modal) d.showModal()
    else d.show()
    return () => d.close()
  }, [modal])
  return (
    <dialog
      ref={ref}
      className={`dialog ${modal ? 'modal' : 'floating'} ${className ?? ''}`}
      aria-label={title}
      data-testid={testId}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onKeyDown={(e) => {
        // Only a modal dialog takes Esc. A floating panel (the light monitor) leaves it to the
        // show: Esc there still fades everything out.
        if (modal && e.key === 'Escape' && !e.shiftKey) {
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <header className="dialog-head">
        <h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label={`Close ${title}`} onClick={onClose} data-testid="dialog-close">
          <CloseIcon />
        </button>
      </header>
      <div className="dialog-body">{children}</div>
      {footer && <footer className="dialog-foot">{footer}</footer>}
    </dialog>
  )
}
