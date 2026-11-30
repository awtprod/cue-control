// The operator window: file bar, transport, scenes | cue list (+ running dock) | inspector | script.

import { useEffect, useRef, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react'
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
import { handleShortcut, isTyping, SHORTCUTS } from './shortcuts'
import { describeRejection } from './model/rejection'
import { useController, useScript, useSession, useUi } from './state/hooks'
import { ScriptPane } from './script/ScriptPane'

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

function subscribeResize(onChange: () => void): () => void {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}
const windowWidth = () => window.innerWidth

/** Edit mode on a window too narrow for the inspector and the script side by side: one column, two tabs. */
function SideTabs() {
  const c = useController()
  const tab = useScript((s) => s.sideTab)
  return (
    <div className="side-tabbed">
      <div className="side-tabs" role="tablist" aria-label="Right-hand panel">
        {(['inspector', 'script'] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => c.scripts.setSideTab(t)} data-testid={`side-tab-${t}`}>
            {t === 'inspector' ? 'Inspector' : 'Script'}
          </button>
        ))}
      </div>
      {/* Both stay mounted, so switching tabs keeps the script's place and never re-reads a PDF. */}
      <div className="side-tab-panel" hidden={tab !== 'script'}>
        <PanelBoundary key="script" name="script" id="script">
          <ScriptPane />
        </PanelBoundary>
      </div>
      <div className="side-tab-panel" hidden={tab !== 'inspector'}>
        <PanelBoundary key="inspector" name="inspector" id="inspector" className="inspector">
          <Inspector />
        </PanelBoundary>
      </div>
    </div>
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
  const rebaseError = useSession((s) => s.rebaseError)
  const error = useSession((s) => s.rebaseError ?? s.syncError)
  const blocked = useSession((s) => s.blocked)
  const show = useSession((s) => s.show)
  if (error === null || !blocked) return null
  const r = describeRejection(error, show)
  return (
    <div className="sync-banner" role="alert" data-testid="sync-error">
      <div className="sync-text">
        <strong>{rebaseError === null ? 'The running show did not accept a change, so nothing you have changed since then has been applied.' : 'Save As could not update the media paths. Your edits are still here.'}</strong>
        <span data-testid="sync-error-field">
          {r.where !== null ? `${r.where}: ${r.reason}.` : `${r.reason}.`}
        </span>
        <span>GO, firing cues, setting standby and saving are paused until the show on screen is accepted. Fade all out and Panic still work.</span>
      </div>
      <div className="sync-actions">
        {rebaseError === null && (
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
        )}
        <button type="button" onClick={() => void c.session.flush({ retryMediaPaths: true })}>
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
  const scriptOpen = useScript((s) => s.open)
  const scriptWidth = useScript((s) => s.width)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => handleShortcut(c, e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [c])

  // Drag and nudge edits are debounced; send them as soon as the pointer or key is released, when
  // the pointer leaves the window or the window loses focus. Closing is handled by main, which asks
  // this window to flush (show.flushRequest) before it decides on Save / Don't Save / Cancel.
  useEffect(() => {
    const flush = () => {
      if (c.session.hasUnsent()) void c.session.flush()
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
    // While a text field has the keyboard, main must ask this window before closing.
    const typingIn = (e: FocusEvent) => c.setTyping(isTyping(e.target))
    const typingOut = () => c.setTyping(false)
    window.addEventListener('focusin', typingIn)
    window.addEventListener('focusout', typingOut)
    // Coming back to the window: a media file may have been moved or restored meanwhile.
    const recheck = () => void c.checkMedia()
    window.addEventListener('focus', recheck)
    return () => {
      window.removeEventListener('focus', recheck)
      window.removeEventListener('focusin', typingIn)
      window.removeEventListener('focusout', typingOut)
      window.removeEventListener('pointerdown', startGesture, true)
      window.removeEventListener('pointerup', endGesture, true)
      window.removeEventListener('pointercancel', endGesture, true)
      document.documentElement.removeEventListener('mouseleave', flush)
      window.removeEventListener('pointerup', flush)
      window.removeEventListener('keyup', flush)
      window.removeEventListener('blur', flush)
    }
  }, [c])

  const clampW = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
  const sidebar = clampW(layout.sidebar, 150, 340)
  const inspector = clampW(layout.inspector, 320, 720)
  const script = clampW(scriptWidth, 300, 1600)
  const edit = mode === 'edit'
  // Inspector and script side by side need room for both beside a usable cue list; below that, Edit
  // mode shows them as two tabs of one column.
  const width = useSyncExternalStore(subscribeResize, windowWidth)
  const tabbed = edit && scriptOpen && width < sidebar + 12 + 450 + 320 + 6 + 300
  // The script pane, then the inspector, give way on narrow windows so the cue list keeps ~450 px.
  const scriptCol = `max(300px, min(${script}px, calc(100vw - ${sidebar + 460 + (edit ? 320 : 0)}px)))`
  const inspectorCol = scriptOpen && !tabbed ? `max(320px, min(${inspector}px, calc(100vw - ${sidebar + 460 + 300}px - ${scriptCol})))` : `max(320px, min(${inspector}px, calc(100vw - ${sidebar + 560}px)))`
  // With the script open, the running cues sit under the cue list in Show mode too, and the
  // script takes the right-hand side.
  const dockUnderList = edit || scriptOpen
  const columns = [`${sidebar}px 6px minmax(0, 1fr)`]
  if (edit) columns.push(`6px ${inspectorCol}`)
  else if (!scriptOpen) columns.push('6px minmax(360px, 34%)')
  if (scriptOpen && !tabbed) columns.push(`6px ${scriptCol}`)

  return (
    <div className={`app mode-${mode}`} data-mode={mode} style={{ ['--sidebar-w' as string]: `${sidebar}px`, ['--inspector-w' as string]: inspectorCol }}>
      <FileBar />
      <TransportBar />
      <SyncBanner />
      <div className="workspace" style={{ gridTemplateColumns: columns.join(' ') }}>
        <PanelBoundary name="scenes" id="sidebar" className="scenes">
          <SceneSidebar />
        </PanelBoundary>
        <Splitter axis="x" label="Resize scenes" value={sidebar} min={150} max={340} onDrag={(d) => c.setLayout({ sidebar: clampW(sidebar + d, 150, 340) })} />
        {dockUnderList ? (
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
          <>
            <Splitter axis="x" label="Resize inspector" value={inspector} min={320} max={720} onDrag={(d) => c.setLayout({ inspector: clampW(inspector - d, 320, 720) })} />
            {tabbed ? (
              <SideTabs />
            ) : (
              <PanelBoundary key="inspector" name="inspector" id="inspector" className="inspector">
                <Inspector />
              </PanelBoundary>
            )}
          </>
        ) : (
          !scriptOpen && (
            <>
              <div className="splitter-gap" />
              <PanelBoundary key="running-side" name="running cues" id="running">
                <ActivePanel />
              </PanelBoundary>
            </>
          )
        )}
        {scriptOpen && !tabbed && (
          <>
            <Splitter axis="x" label="Resize script" value={script} min={300} max={1600} onDrag={(d) => c.scripts.setPrefs({ width: clampW(script - d, 300, 1600) })} />
            <PanelBoundary key="script" name="script" id="script" className="script-col">
              <ScriptPane />
            </PanelBoundary>
          </>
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
