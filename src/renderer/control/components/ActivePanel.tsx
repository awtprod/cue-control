// Everything live right now, each with Fade out and Cut, plus engine errors (dismissible).

import { memo } from 'react'
import type { EngineError, InstanceStatus } from '../../../shared/engine'
import { describeInstance, TYPE_LABEL } from '../model/describe'
import { useController, useStatus, useUi } from '../state/hooks'
import { shallowArrayEqual } from '../state/store'
import { CloseIcon, TypeIcon } from './icons'

const Instance = memo(function Instance({ inst, cueNumber }: { inst: InstanceStatus; cueNumber: string }) {
  const c = useController()
  const pct = Math.round(inst.level * 100)
  const words = describeInstance(inst)
  const held = words.short === 'Held'
  return (
    <li
      className={`instance t-${inst.type} s-${inst.state} ${held ? 'held' : ''}`}
      data-testid="instance"
      data-cue-id={inst.cueId}
      data-instance-id={inst.instanceId}
      data-state={inst.state}
      data-level={inst.level.toFixed(3)}
      data-elapsed={Math.round(inst.elapsedMs)}
    >
      <div className="inst-head">
        <TypeIcon type={inst.type} size={18} />
        <span className="sr-only">{TYPE_LABEL[inst.type]}</span>
        <span className="inst-num">{cueNumber}</span>
        <span className="inst-name">{inst.name || 'Untitled'}</span>
      </div>
      <div className="inst-state">
        <span className="state-word" data-testid="instance-state">
          {words.state}
        </span>
        <span className="inst-level">{inst.state === 'prewait' ? '' : `level ${pct}%`}</span>
        <span className="inst-time" data-testid="remaining">
          {words.time}
        </span>
      </div>
      <div className="meter" role="meter" aria-label={`${inst.name} level`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="inst-actions">
        <button
          type="button"
          onClick={() => void c.release(inst.instanceId)}
          disabled={inst.state === 'fading-out'}
          title={inst.state === 'fading-out' ? 'Already on its way out; Cut removes it now' : 'Fade out over its own fade-out time'}
          data-testid="instance-release"
        >
          Fade out
        </button>
        <button type="button" className="cut" onClick={() => void c.stop(inst.instanceId)} data-testid="instance-stop">
          Cut
        </button>
      </div>
    </li>
  )
})

const errorKey = (e: EngineError) => `${e.instanceId}@${e.atMs}`

export function ActivePanel() {
  const c = useController()
  const instances = useStatus((s) => s.status?.instances ?? [])
  const errors = useStatus((s) => s.status?.errors ?? [], shallowArrayEqual)
  const dismissed = useUi((u) => u.dismissedErrors, shallowArrayEqual)
  const visibleErrors = errors.filter((e) => !dismissed.includes(errorKey(e)))
  const show = c.session.show
  const numberOf = (cueId: string) => {
    for (const s of show.scenes) for (const q of s.cues) if (q.id === cueId) return q.number
    return ''
  }
  return (
    <section className="active-panel" aria-label="Running cues">
      <div className="panel-head">
        <h2>Running</h2>
        <span className="muted" data-testid="running-count">
          {instances.length === 0 ? 'Nothing running' : instances.length === 1 ? '1 cue' : `${instances.length} cues`}
        </span>
        {visibleErrors.length > 0 && (
          <button type="button" className="link" onClick={() => visibleErrors.forEach((e) => c.dismissEngineError(errorKey(e)))}>
            Clear errors
          </button>
        )}
      </div>
      <div className="active-body">
        {visibleErrors.length > 0 && (
          <ul className="engine-errors" aria-label="Cue errors">
            {visibleErrors.map((e) => (
              <li key={errorKey(e)} className="engine-error" data-testid="engine-error" role="alert">
                <span>
                  <strong>{e.name || 'A cue'}</strong>
                  {e.warning === true ? ': ' : ' failed: '}
                  {e.message}
                </span>
                <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => c.dismissEngineError(errorKey(e))}>
                  <CloseIcon />
                </button>
              </li>
            ))}
          </ul>
        )}
        <ul className="instances" data-testid="instances">
          {instances.map((i) => (
            <Instance key={i.instanceId} inst={i} cueNumber={numberOf(i.cueId)} />
          ))}
        </ul>
      </div>
    </section>
  )
}
