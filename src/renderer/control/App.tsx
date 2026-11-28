// The operator window: file bar, transport, scenes | cue list (+ running dock) | inspector.

import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { ActivePanel } from './components/ActivePanel'
import { CueList } from './components/CueList'
import { Dialog } from './components/Dialog'
import { Inspector } from './components/Inspector'
import { LightMonitor } from './components/Monitor'
import { PanelBoundary } from './components/PanelBoundary'
import { SceneSidebar } from './components/SceneSidebar'
import { SetupDialog } from './components/Setup'
import { FileBar, TransportBar } from './components/Transport'
import { CloseIcon } from './components/icons'
import { handleShortcut, SHORTCUTS } from './shortcuts'
import { describeRejection } from './model/rejection'
import { useController, useSession, useUi } from './state/hooks'

function Splitter({ axis, onDrag, label, value, min, max }: { axis: 'x' | 'y'; onDrag: (delta: number) => void; label: string; value: number; min: number; max: number }) {
  const last = useRef<number | null>(null)
  const down = (e: ReactPointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    last.current = axis === 'x' ? e.clientX : e.clientY
  }
  const move = (e: ReactPointerEvent) => {
    if (last.current === null) return
    const pos = axis === 'x' ? e.clientX : e.clientY
    onDrag(pos - last.current)
    last.current = pos
  }
  return (
    <div
      className={`splitter ${axis}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => (last.current = null)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10
        if (e.key === (axis === 'x' ? 'ArrowLeft' : 'ArrowUp')) onDrag(-step)
        else if (e.key === (axis === 'x' ? 'ArrowRight' : 'ArrowDown')) onDrag(step)
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
    />
  )
}

function Toasts() {
  const c = useController()
  const toasts = useUi((u) => u.toasts)
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'} data-testid={`toast-${t.kind}`}>
          <span>{t.text}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => c.dismissToast(t.id)}>
            <CloseIcon />
          </button>
        </div>
      ))}
    </div>
  )
}

function SyncBanner() {
  const c = useController()
  const error = useSession((s) => s.syncError)
  const blocked = useSession((s) => s.blocked)
  const show = useSession((s) => s.show)
  if (error === null || !blocked) return null
  const r = describeRejection(error, show)
  return (
    <div className="sync-banner" role="alert" data-testid="sync-error">
      <div className="sync-text">
        <strong>The running show did not accept a change, so nothing you have changed since then has been applied.</strong>
        <span data-testid="sync-error-field">
          {r.where !== null ? `${r.where}: ${r.reason}.` : `${r.reason}.`}
        </span>
        <span>GO, firing cues, setting standby and saving are paused until the show on screen is accepted. Fade all out and Panic still work.</span>
      </div>
      <div className="sync-actions">
        <button
          type="button"
          className="primary-soft"
          data-testid="sync-undo"
          onClick={() => {
            if (!c.undoToAccepted()) void c.session.flush()
          }}
        >
          Undo back to the last applied version
        </button>
        <button type="button" onClick={() => void c.session.flush()}>
          Try again
        </button>
      </div>
    </div>
  )
}

function ConfirmDialog() {
  const c = useController()
  const req = useUi((u) => u.confirm)
  if (!req) return null
  return (
    <Dialog
      title={req.title}
      onClose={() => c.closeConfirm()}
      className="confirm"
      testId="confirm"
      footer={
        <>
          <button type="button" onClick={() => c.closeConfirm()} autoFocus>
            Cancel
          </button>
          <button
            type="button"
            className={req.danger ? 'danger' : 'primary-soft'}
            data-testid="confirm-ok"
            onClick={() => {
              c.closeConfirm()
              req.onConfirm()
            }}
          >
            {req.confirmLabel}
          </button>
        </>
      }
    >
      <p>{req.body}</p>
    </Dialog>
  )
}

function ShortcutsDialog() {
  const c = useController()
  return (
    <Dialog title="Keyboard shortcuts" onClose={() => c.closeDialog()} className="shortcuts" testId="shortcuts">
      <dl className="shortcut-list">
        {SHORTCUTS.map(([keys, what]) => (
          <div key={keys}>
            <dt>
              <kbd>{keys}</kbd>
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  )
}

export function App() {
  const c = useController()
  const mode = useUi((u) => u.mode)
  const dialog = useUi((u) => u.dialog)
  const layout = useUi((u) => u.layout)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => handleShortcut(c, e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [c])

  // Never lose an edit on close. Drag and nudge edits are debounced; they are sent as soon as the
  // pointer or key is released, when the pointer leaves for the title bar, or the window loses focus.
  // If a close still catches one in flight, hold the close once and send it: closing again then
  // gets main's Save / Don't Save question. (A renderer-side window.close() would skip that question,
  // so the operator closes again instead.)
  useEffect(() => {
    const flush = () => {
      if (c.session.hasUnsent()) void c.session.flush()
    }
    let allowCloseUnapplied = false
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (!c.session.hasUnsent()) return
      if (c.session.store.get().blocked) {
        // Edits the running show rejected cannot be kept; never trap the operator. Ask once.
        if (allowCloseUnapplied) return
        e.preventDefault()
        ;(e as { returnValue: unknown }).returnValue = false
        c.ask({
          title: 'Close without the changes that were not applied?',
          body: 'The running show never accepted your latest changes (see the red bar), so they cannot be saved.',
          confirmLabel: 'Allow closing',
          danger: true,
          onConfirm: () => {
            allowCloseUnapplied = true
            c.toast('Close the window again to quit.')
          },
        })
        return
      }
      // Electron cancels a close when beforeunload sets a return value (it shows no dialog).
      e.preventDefault()
      ;(e as { returnValue: unknown }).returnValue = false
      void c.session.flush().then(() => c.toast('Your last change was still being applied, so the window stayed open. Close again to quit.'))
    }
    // One drag of a slider or an envelope corner, pointer-down to pointer-up, is one undo step.
    const startGesture = (e: PointerEvent) => {
      const el = e.target instanceof Element ? e.target : null
      if (el && (el.closest('input[type="range"]') || el.closest('.env-editor .handle'))) c.session.beginGesture()
    }
    const endGesture = () => c.session.endGesture()
    window.addEventListener('pointerdown', startGesture, true)
    window.addEventListener('pointerup', endGesture, true)
    window.addEventListener('pointercancel', endGesture, true)
    document.documentElement.addEventListener('mouseleave', flush)
    window.addEventListener('pointerup', flush)
    window.addEventListener('keyup', flush)
    window.addEventListener('blur', flush)
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      window.removeEventListener('pointerdown', startGesture, true)
      window.removeEventListener('pointerup', endGesture, true)
      window.removeEventListener('pointercancel', endGesture, true)
      document.documentElement.removeEventListener('mouseleave', flush)
      window.removeEventListener('pointerup', flush)
      window.removeEventListener('keyup', flush)
      window.removeEventListener('blur', flush)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [c])

  const clampW = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
  const sidebar = clampW(layout.sidebar, 150, 340)
  const inspector = clampW(layout.inspector, 320, 720)
  // The inspector gives way on narrow windows so the cue list always keeps ~550 px.
  const inspectorCol = `max(320px, min(${inspector}px, calc(100vw - ${sidebar + 560}px)))`
  const edit = mode === 'edit'

  return (
    <div className={`app mode-${mode}`} data-mode={mode} style={{ ['--sidebar-w' as string]: `${sidebar}px`, ['--inspector-w' as string]: inspectorCol }}>
      <FileBar />
      <TransportBar />
      <SyncBanner />
      <div
        className="workspace"
        style={{ gridTemplateColumns: edit ? `${sidebar}px 6px minmax(0, 1fr) 6px ${inspectorCol}` : `${sidebar}px 6px minmax(0, 1fr) 6px minmax(360px, 34%)` }}
      >
        <PanelBoundary name="scenes" id="sidebar" className="scenes">
          <SceneSidebar />
        </PanelBoundary>
        <Splitter axis="x" label="Resize scenes" value={sidebar} min={150} max={340} onDrag={(d) => c.setLayout({ sidebar: clampW(sidebar + d, 150, 340) })} />
        {edit ? (
          <div className="center" style={{ gridTemplateRows: `minmax(0, 1fr) 6px ${clampW(layout.dock, 90, 480)}px` }}>
            <PanelBoundary key="list-edit" name="cue list" id="list">
              <CueList />
            </PanelBoundary>
            <Splitter axis="y" label="Resize running cues" value={layout.dock} min={90} max={480} onDrag={(d) => c.setLayout({ dock: clampW(layout.dock - d, 90, 480) })} />
            <PanelBoundary name="running cues" id="running">
              <ActivePanel />
            </PanelBoundary>
          </div>
        ) : (
          <div className="center">
            <PanelBoundary key="list-show" name="cue list" id="list">
              <CueList />
            </PanelBoundary>
          </div>
        )}
        {edit ? (
          <Splitter axis="x" label="Resize inspector" value={inspector} min={320} max={720} onDrag={(d) => c.setLayout({ inspector: clampW(inspector - d, 320, 720) })} />
        ) : (
          <div className="splitter-gap" />
        )}
        {edit ? (
          <PanelBoundary key="inspector" name="inspector" id="inspector" className="inspector">
            <Inspector />
          </PanelBoundary>
        ) : (
          <PanelBoundary key="running-side" name="running cues" id="running">
            <ActivePanel />
          </PanelBoundary>
        )}
      </div>
      <Toasts />
      {dialog === 'setup' && (
        <PanelBoundary name="setup" id="setup" className="dialog-crash">
          <SetupDialog />
        </PanelBoundary>
      )}
      {dialog === 'monitor' && (
        <PanelBoundary name="light monitor" id="monitor" className="dialog-crash">
          <LightMonitor />
        </PanelBoundary>
      )}
      {dialog === 'shortcuts' && <ShortcutsDialog />}
      <ConfirmDialog />
    </div>
  )
}
