// Deliberately plain placeholder operator UI that proves the wiring end to end.
// The control-ui slice replaces this folder (except ble/).

import { useEffect, useState } from 'react'
import type { EngineStatus } from '../../shared/engine'
import type { ShowState } from '../../shared/ipc'

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

function seconds(ms: number | null): string {
  return ms === null ? '—' : `${(ms / 1000).toFixed(1)} s`
}

export function App() {
  const [state, setState] = useState<ShowState | null>(null)
  const [status, setStatus] = useState<EngineStatus | null>(null)
  const [selectedSceneId, setSelectedSceneId] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    const offShow = window.cue.on('show.changed', setState)
    const offDirty = window.cue.on('show.dirty', ({ dirty }) => setState((s) => (s ? { ...s, dirty } : s)))
    const offStatus = window.cue.on('engine.status', setStatus)
    window.cue.invoke('show.get').then(setState, (err: unknown) => setMessage(String(err)))
    window.cue.invoke('transport.status').then(setStatus, (err: unknown) => setMessage(String(err)))
    return () => {
      offShow()
      offDirty()
      offStatus()
    }
  }, [])

  const playhead = status?.playhead ?? null
  const scenes = state?.show.scenes ?? []
  const sceneId = selectedSceneId ?? playhead?.sceneId ?? scenes[0]?.id ?? null
  const scene = scenes.find((s) => s.id === sceneId) ?? null
  const cueName = (id: string | null) => {
    if (id === null) return 'end of scene'
    for (const s of scenes) for (const c of s.cues) if (c.id === id) return `${c.number} ${c.name}`.trim()
    return id
  }
  const run = (p: Promise<unknown>) => p.catch((err: unknown) => setMessage(String(err)))

  return (
    <div className="app">
      <header>
        <h1 data-testid="show-name">{state?.show.name || 'Untitled show'}</h1>
        <span className="file">
          {state?.filePath ? basename(state.filePath) : 'not saved'}
          {state?.dirty ? ' • edited' : ''}
        </span>
        <span className="spacer" />
        <button onClick={() => run(window.cue.invoke('show.new'))}>New</button>
        <button onClick={() => run(window.cue.invoke('show.open').then((r) => !r.ok && !r.canceled && setMessage(r.error)))}>Open…</button>
        <button onClick={() => run(window.cue.invoke('show.save').then((r) => !r.ok && !r.canceled && setMessage(r.error)))}>Save</button>
      </header>

      {message !== null && (
        <div className="message" role="alert" onClick={() => setMessage(null)}>
          {message}
        </div>
      )}

      <section className="transport">
        <button className="go" data-testid="go" onClick={() => run(window.cue.invoke('transport.go'))}>
          GO
        </button>
        <div className="standby">
          Standby: <strong data-testid="playhead">{playhead ? cueName(playhead.cueId) : 'nothing'}</strong>
        </div>
        <button data-testid="stop-all" onClick={() => run(window.cue.invoke('transport.stopAll'))}>
          Stop all
        </button>
        <button data-testid="panic" className="panic" onClick={() => run(window.cue.invoke('transport.panic'))}>
          Panic
        </button>
      </section>

      <main>
        <nav>
          <h2>Scenes</h2>
          {scenes.map((s) => (
            <button
              key={s.id}
              data-testid="scene"
              className={s.id === sceneId ? 'selected' : ''}
              onClick={() => setSelectedSceneId(s.id)}
            >
              {s.name || 'Untitled scene'}
            </button>
          ))}
        </nav>

        <section className="cues">
          <h2>{scene?.name ?? 'No scene'}</h2>
          <table>
            <thead>
              <tr>
                <th />
                <th>#</th>
                <th>Name</th>
                <th>Type</th>
                <th>Start</th>
                <th>Pre-wait</th>
                <th>Fades</th>
                <th>Release</th>
              </tr>
            </thead>
            <tbody>
              {scene?.cues.map((c) => {
                const standby = playhead?.cueId === c.id
                return (
                  <tr
                    key={c.id}
                    data-testid="cue-row"
                    data-standby={standby ? 'true' : 'false'}
                    className={`${standby ? 'standby' : ''} ${c.enabled ? '' : 'disabled'}`}
                    onDoubleClick={() => run(window.cue.invoke('transport.fire', { cueId: c.id }))}
                    onClick={() => run(window.cue.invoke('transport.setPlayhead', { cueId: c.id }))}
                  >
                    <td>{standby ? '▶' : ''}</td>
                    <td>{c.number}</td>
                    <td>{c.name}</td>
                    <td>{c.type}</td>
                    <td>{c.start.trigger}</td>
                    <td>{seconds(c.timing.preWaitMs)}</td>
                    <td>
                      {seconds(c.timing.fadeInMs)} / {seconds(c.timing.fadeOutMs)}
                    </td>
                    <td>{c.release.on}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>

        <aside>
          <h2>Active</h2>
          {status?.instances.length === 0 && <p className="empty">Nothing running</p>}
          {status?.instances.map((i) => (
            <div
              key={i.instanceId}
              className={`instance ${i.state}`}
              data-testid="instance"
              data-cue-id={i.cueId}
              data-state={i.state}
              data-level={i.level.toFixed(3)}
              data-elapsed={Math.round(i.elapsedMs)}
            >
              <div className="row">
                <strong>{i.name}</strong>
                <span>{i.state}</span>
              </div>
              <div className="meter">
                <div style={{ width: `${Math.round(i.level * 100)}%` }} />
              </div>
              <div className="row small">
                <span>{seconds(i.elapsedMs)}</span>
                <span data-testid="remaining">{i.remainingMs === null ? 'no end' : `${seconds(i.remainingMs)} left`}</span>
                <button onClick={() => run(window.cue.invoke('transport.release', { instanceId: i.instanceId }))}>Release</button>
                <button onClick={() => run(window.cue.invoke('transport.stop', { instanceId: i.instanceId }))}>Stop</button>
              </div>
            </div>
          ))}
          {(status?.errors.length ?? 0) > 0 && <h2>Errors</h2>}
          {status?.errors.map((e) => (
            <div key={e.instanceId} className="error" data-testid="engine-error">
              {e.name}: {e.message}
            </div>
          ))}
          {(state?.problems.length ?? 0) > 0 && <h2>Problems</h2>}
          {state?.problems.map((p, n) => (
            <div key={n} className="problem">
              {p.cueId ? `${cueName(p.cueId)}: ` : ''}
              {p.message}
            </div>
          ))}
        </aside>
      </main>
    </div>
  )
}
