// Everything live right now, each with Fade out and Cut, plus engine errors (dismissible).

import { memo, useEffect, useMemo, useState } from 'react'
import type { EngineError, InstanceStatus } from '../../../shared/engine'
import { cueNumbers, describeInstance, TYPE_LABEL } from '../model/describe'
import { useController, useStatus, useUi } from '../state/hooks'
import { shallowArrayEqual } from '../state/store'
import { sameCard } from '../state/ui'
import { CloseIcon, SkipIcon, TypeIcon } from './icons'

const Instance = memo(function Instance({ inst, cueNumber }: { inst: InstanceStatus; cueNumber: string }) {
  const c = useController()
  const pct = Math.round(inst.level * 100)
  const words = describeInstance(inst)
  const held = words.short === 'Held'
  const fading = inst.state === 'fading-out' && !held
  const releaseLabel = inst.state === 'prewait' ? 'Cancel wait' : inst.type === 'midi' ? 'End MIDI' : 'Fade out'
  return (
    <li
      className={`instance t-${inst.type} s-${inst.state} ${held ? 'held' : ''}`}
      data-testid="instance"
      data-cue-id={inst.cueId}
      data-instance-id={inst.instanceId}
      data-state={inst.state}
      data-level={inst.level.toFixed(3)}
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
      {inst.type === 'playlist' && (
        <div className="inst-track" data-testid="instance-track">
          <span className="track-label">Now playing</span>
          <span className="track-name" data-testid="instance-track-name" title={inst.track?.name ?? ''}>
            {inst.track ? inst.track.name : inst.state === 'prewait' ? '—' : 'Starting…'}
          </span>
          {inst.track && (
            <span className="track-count muted">
              {inst.track.number} of {inst.track.count}
            </span>
          )}
        </div>
      )}
      <div className="meter" role="meter" aria-label={`${inst.name} level`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="inst-actions">
        <button
          type="button"
          onClick={() => void c.release(inst.instanceId)}
          disabled={fading}
          title={fading ? 'Already fading out. Cut removes it now.' : releaseLabel === 'Fade out' ? 'Uses the programmed fade, or 0.75 s if it is set to zero.' : releaseLabel}
          data-testid="instance-release"
        >
          {releaseLabel}
        </button>
        {inst.type === 'playlist' && (
          <button
            type="button"
            onClick={() => void c.skip(inst.instanceId)}
            disabled={inst.state === 'prewait' || inst.state === 'fading-out' || !inst.track}
            title="Crossfade to the next track now"
            data-testid="instance-skip"
          >
            <SkipIcon /> Skip
          </button>
        )}
        <button type="button" className="cut" onClick={() => void c.stop(inst.instanceId)} data-testid="instance-stop">
          Cut
        </button>
      </div>
    </li>
  )
  // The engine reports every live cue ten times a second; a card is drawn again only when
  // something it shows has changed.
}, (a, b) => a.cueNumber === b.cueNumber && sameCard(a.inst, b.inst))

const errorKey = (e: EngineError) => `${e.instanceId}@${e.atMs}`

/** Cards added to the panel in one go. More than this many new cues arrive a batch at a time. */
const CARD_BATCH = 200

/** Keep mounted cards in order, admitting at most one batch of new instance IDs per render. */
function useBatchedInstances(instances: InstanceStatus[]): InstanceStatus[] {
  const [drawn, setDrawn] = useState<Set<string>>(() => new Set())
  let added = 0
  const visible = instances.filter((i) => {
    if (drawn.has(i.instanceId)) return true
    return ++added <= CARD_BATCH
  })
  useEffect(() => {
    if (added === 0 && visible.length === drawn.size) return
    const timer = setTimeout(() => setDrawn(new Set(visible.map((i) => i.instanceId))), 0)
    return () => clearTimeout(timer)
  }, [added, visible, drawn])
  return visible
}

export function ActivePanel() {
  const c = useController()
  const instances = useStatus((s) => s.status?.instances ?? [])
  const errors = useStatus((s) => s.status?.errors ?? [], shallowArrayEqual)
  const dismissed = useUi((u) => u.dismissedErrors, shallowArrayEqual)
  const visibleErrors = errors.filter((e) => !dismissed.includes(errorKey(e)))
  const show = c.session.show
  // One lookup table per show, not a search of the whole show for every running cue on every update.
  const numbers = useMemo(() => cueNumbers(show), [show])
  const visible = useBatchedInstances(instances)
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
          {visible.map((i) => (
            <Instance key={i.instanceId} inst={i} cueNumber={numbers.get(i.cueId) ?? ''} />
          ))}
        </ul>
      </div>
    </section>
  )
}
