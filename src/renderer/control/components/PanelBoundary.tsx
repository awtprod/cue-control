// Each panel sits in its own error boundary, so one panel failing never takes GO, Fade all or
// Panic with it: the transport bar and the global shortcuts live outside every boundary.

import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  /** Shown in the fallback: "The <name> panel hit a problem." */
  name: string
  /** Used by the crash probe; one of sidebar, list, inspector, running, setup, monitor. */
  id: string
  className?: string
  children: ReactNode
}

interface State {
  error: Error | null
  attempt: number
}

export const TEST_CRASH_EVENT = 'cue-control:test-crash'

/**
 * Throws during render when the window receives `cue-control:test-crash` naming this panel. The
 * app never sends that event; tests use it to prove a crashing panel is contained.
 */
function CrashProbe({ id }: { id: string }) {
  const [crash, setCrash] = useState(false)
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<unknown>).detail === id) setCrash(true)
    }
    window.addEventListener(TEST_CRASH_EVENT, on)
    return () => window.removeEventListener(TEST_CRASH_EVENT, on)
  }, [id])
  if (crash) throw new Error(`Test crash in the ${id} panel`)
  return null
}

export class PanelBoundary extends Component<Props, State> {
  override state: State = { error: null, attempt: 0 }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[control] the ${this.props.name} panel crashed:`, error, info.componentStack)
  }

  override render(): ReactNode {
    const { error, attempt } = this.state
    if (error !== null) {
      return (
        <div className={`panel-crash ${this.props.className ?? ''}`} role="alert" data-testid={`panel-crash-${this.props.id}`}>
          <strong>The {this.props.name} panel hit a problem.</strong>
          <p>GO, Fade all out and Panic still work. Reload the panel to carry on; the show is not affected.</p>
          <p className="muted small">{error.message}</p>
          <button type="button" className="primary-soft" onClick={() => this.setState({ error: null, attempt: attempt + 1 })} data-testid={`panel-reload-${this.props.id}`}>
            Reload panel
          </button>
        </div>
      )
    }
    return (
      <PanelBody key={attempt}>
        <CrashProbe id={this.props.id} />
        {this.props.children}
      </PanelBody>
    )
  }
}

function PanelBody({ children }: { children: ReactNode }) {
  return <>{children}</>
}
