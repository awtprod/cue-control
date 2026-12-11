// The top of the window: the file bar (show name, file actions, undo, mode) and the transport
// (GO, the standby step spelled out, fade all, panic, light master, blackout).

import { useMemo } from 'react'
import { cuePath, type Cue } from '../../../shared/schema'
import { cueLabel, triggerShort, TYPE_LABEL } from '../model/describe'
import { basename, formatPercent } from '../model/format'
import { firstEnabledStepIndex, goPlan, nextGoReleaseLabels } from '../model/steps'
import { shallowArrayEqual } from '../state/store'
import { useController, useScript, useSession, useStatus, useUi } from '../state/hooks'
import { TypeIcon, UndoIcon } from './icons'
import { MidiIndicator } from './MidiFields'
import { SpotifyIndicator } from './SpotifyFields'

const mod = window.cue.platform === 'darwin' ? '⌘' : 'Ctrl+'

export function FileBar() {
  const c = useController()
  const name = useSession((s) => s.show.name)
  const filePath = useSession((s) => s.filePath)
  const unsaved = useSession((s) => s.mainDirty || s.pending)
  const canUndo = useSession((s) => s.canUndo)
  const canRedo = useSession((s) => s.canRedo)
  const mode = useUi((u) => u.mode)
  const scriptOpen = useScript((s) => s.open)
  const edit = mode === 'edit'
  return (
    <header className="filebar">
      <div className="show-title">
        <span className="app-mark" aria-hidden="true" />
        <h1 data-testid="show-name">{name || 'Untitled show'}</h1>
        {unsaved && (
          <span className="unsaved" data-testid="unsaved" title="Unsaved changes">
            <span aria-hidden="true">●</span> Unsaved
          </span>
        )}
        <span className="file-path" title={filePath ?? undefined}>
          {filePath ? basename(filePath) : 'Not saved yet'}
        </span>
      </div>
      <nav className="file-actions" aria-label="Show file">
        <button type="button" onClick={() => void c.newShow()} disabled={!edit} title={edit ? `New show (${mod}N)` : 'Switch to Edit to start a new show'} data-testid="new-show">
          New
        </button>
        <button type="button" onClick={() => void c.openShow()} disabled={!edit} title={edit ? `Open a show (${mod}O)` : 'Switch to Edit to open a show'} data-testid="open">
          Open…
        </button>
        <button type="button" onClick={() => void c.save()} title={`Save (${mod}S)`} data-testid="save">
          Save
        </button>
        <button type="button" onClick={() => void c.save(true)} title={`Save as (${mod}Shift+S)`}>
          Save as…
        </button>
      </nav>
      <div className="history-actions">
        <button type="button" className="icon-btn" onClick={() => c.undo()} disabled={!edit || !canUndo} aria-label="Undo" title={`Undo (${mod}Z)`} data-testid="undo">
          <UndoIcon />
        </button>
        <button type="button" className="icon-btn" onClick={() => c.redo()} disabled={!edit || !canRedo} aria-label="Redo" title={`Redo (${mod}Shift+Z)`} data-testid="redo">
          <UndoIcon flip />
        </button>
      </div>
      <div className="tool-actions">
        <MidiIndicator />
        <SpotifyIndicator />
        <button type="button" aria-pressed={scriptOpen} className={scriptOpen ? 'on' : ''} onClick={() => c.scripts.toggleOpen()} data-testid="toggle-script" title="Show the script beside the cue list">
          Script
        </button>
        <button type="button" onClick={() => c.openDialog('setup')} disabled={!edit} data-testid="open-setup" title="Outputs, fixtures and show settings">
          Setup
        </button>
        <button type="button" onClick={() => c.openDialog('monitor')} data-testid="open-monitor" title="What the lights are doing right now">
          Light monitor
        </button>
        <button type="button" className="icon-btn" onClick={() => c.openDialog('shortcuts')} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
          ?
        </button>
      </div>
      <div className="mode-switch" role="radiogroup" aria-label="Mode">
        <button type="button" role="radio" aria-checked={edit} className={edit ? 'on' : ''} onClick={() => c.setMode('edit')} data-testid="mode-edit">
          Edit
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={!edit}
          className={!edit ? 'on show' : ''}
          onClick={() => c.setMode('show')}
          data-testid="mode-show"
          title={`Show mode locks editing (${mod}Shift+L)`}
        >
          Show
        </button>
      </div>
    </header>
  )
}

function StepCue({ cue, lead }: { cue: Cue; lead: boolean }) {
  return (
    <li className={`step-cue t-${cue.type} ${cue.enabled ? '' : 'off'}`} data-testid="standby-cue">
      <TypeIcon type={cue.type} size={16} />
      <span className="sr-only">{TYPE_LABEL[cue.type]}</span>
      <span className="num">{cue.number}</span>
      <span className="nm">{cue.name || 'Untitled'}</span>
      {!lead && <span className="how">{triggerShort(cue.start.trigger).toLowerCase()}</span>}
      {!cue.enabled && <span className="how">off, skipped</span>}
    </li>
  )
}

export function TransportBar() {
  const c = useController()
  const playhead = useStatus((s) => s.status?.playhead ?? null, (a, b) => a?.cueId === b?.cueId && a?.sceneId === b?.sceneId)
  const lightMaster = useStatus((s) => s.status?.lightMaster ?? 1)
  const blackout = useStatus((s) => s.status?.blackout ?? false)
  const show = useSession((s) => s.show)
  const releaseLabels = useStatus((s) => nextGoReleaseLabels(s.status?.instances ?? []), shallowArrayEqual)
  const liveLabels = useStatus((s) => (s.status?.instances ?? [])
    .filter((instance) => instance.state !== 'prewait')
    .map((instance) => [instance.number, instance.name || 'Untitled'].filter(Boolean).join(' ')), shallowArrayEqual)
  const waiting = useStatus((s) => (s.status?.instances ?? []).filter((instance) => instance.state === 'prewait').length)
  const current = liveLabels.at(-1)
  // Exactly what GO will do (DESIGN.md 4.1): the GO button, Space and this panel all use it.
  const plan = useMemo(() => goPlan(show, playhead, releaseLabels), [show, playhead, releaseLabels])
  const step = plan.target
  const missingMedia = useUi((u) => u.missingMedia)
  const missingInStep = (step?.cues ?? []).filter((q) => q.enabled && cuePath(q) !== null && Object.hasOwn(missingMedia, q.id))
  const scene = show.scenes.find((s) => s.id === playhead?.sceneId)
  const sceneName = scene?.name ?? ''
  const lead = step?.cues[0]

  return (
    <section className="transport" aria-label="Transport">
      <button
        type="button"
        className="go"
        data-testid="go"
        onClick={() => void c.go()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.repeat) e.preventDefault()
        }}
        disabled={!plan.enabled}
        title="Fire the standby step (Space)"
      >
        <span className="go-word">GO</span>
        <span className="go-key">Space</span>
      </button>
      <div className="transport-cue-panels">
        <div className="current-panel" aria-label="Now running">
          <div className="standby-head"><span className="current-label">Now running</span>
            {liveLabels.length > 1 && <span className="standby-scene">{liveLabels.length} cues</span>}
          </div>
          <div className={`standby-lead${current ? '' : ' none'}`} data-testid="now-running">
            {current ?? 'Nothing playing'}
          </div>
          {liveLabels.length > 1 && (
            <ul className="standby-step" aria-label="Also running">
              {liveLabels.slice(0, -1).map((label, index) => <li key={index} className="current-chip">{label}</li>)}
            </ul>
          )}
          {waiting > 0 && <span className="standby-scene">{waiting} in pre-wait</span>}
        </div>
        <div className="standby-panel" aria-live="polite">
          <div className="standby-head">
            <span className="standby-label">Next on GO</span>
            {step && <span className="standby-scene">{step.scene.name || 'Untitled scene'}</span>}
          </div>
          {step && lead ? (
            <>
              <div className="standby-lead" data-testid="playhead">
                {cueLabel(lead)}
              </div>
              {step.skipped && (
                <div className="standby-skip" data-testid="standby-skipped">
                  “{cueLabel(step.skipped)}” is off, so GO runs this step instead.
                </div>
              )}
              <ul className="standby-step" aria-label={`GO fires ${step.cues.length} cue${step.cues.length === 1 ? '' : 's'}`}>
                {step.cues.map((cue, i) => (
                  <StepCue key={cue.id} cue={cue} lead={i === 0} />
                ))}
              </ul>
            </>
          ) : (
            <div className="standby-parked">
              <div className="standby-lead none" data-testid="playhead">
                {playhead ? `End of ${sceneName || 'the scene'}` : 'Nothing to stand by on'}
              </div>
              {scene && firstEnabledStepIndex(scene) >= 0 && (
                <button type="button" onClick={() => c.standbyToTop(scene.id)} data-testid="standby-top">
                  Back to the top of {sceneName || 'the scene'}
                </button>
              )}
              {!playhead && <span className="muted">Add a cue to get started.</span>}
            </div>
          )}
          {missingInStep.length > 0 && (
            <div className="standby-missing" data-testid="standby-missing" role="alert">
              Missing file: {missingInStep.map((cue) => cueLabel(cue)).join(', ')}. GO will run the rest of the step without it.
            </div>
          )}
          {plan.ends.length > 0 && (
            <div className="standby-ends" data-testid="standby-ends">
              GO also ends: {plan.ends.join(', ')}
            </div>
          )}
        </div>
      </div>
      <div className="stop-buttons">
        <button type="button" className="fade-all" onClick={() => void c.fadeAll()} data-testid="stop-all" title="Fade every running cue out (Esc)">
          Fade all out <kbd>Esc</kbd>
        </button>
        <button type="button" className="panic" onClick={() => void c.panic()} data-testid="panic" title="Cut everything now and black out (Shift+Esc)">
          Panic cut <kbd>Shift+Esc</kbd>
        </button>
      </div>
      <div className="light-controls">
        <div className="master">
          <label htmlFor="light-master">Light master</label>
          <input
            id="light-master"
            type="range"
            min={0}
            max={100}
            value={Math.round(lightMaster * 100)}
            aria-valuetext={formatPercent(lightMaster)}
            data-testid="light-master"
            onChange={(e) => c.setLightMaster(Number(e.target.value) / 100)}
          />
          <output htmlFor="light-master">{formatPercent(lightMaster)}</output>
        </div>
        <button
          type="button"
          className={`blackout ${blackout ? 'on' : ''}`}
          aria-pressed={blackout}
          onClick={() => void c.setBlackout(!blackout)}
          data-testid="blackout"
          title="Hold every light at zero while on"
        >
          {blackout ? 'Blackout on' : 'Blackout'}
        </button>
      </div>
    </section>
  )
}
