// Scenes: the show split into manageable parts. Select, add, rename, colour, reorder (drag or
// Alt+arrows), delete with confirmation. Shows cue counts, where standby is and which scenes are live.

import { memo, useEffect, useState, type DragEvent } from 'react'
import type { Scene } from '../../../shared/schema'
import { useController, useSession, useStatus, useUi } from '../state/hooks'
import { DraftInput } from './fields'
import { CUE_DRAG_TYPE, readDraggedCues } from './drag'

export const SCENE_COLORS = ['#3b6ea8', '#2f8f83', '#6d8f2f', '#a8823b', '#a8513b', '#9a3b6e', '#6a4fa8', '#5b6577']
const SCENE_DRAG_TYPE = 'application/x-cue-control-scene'

const SceneItem = memo(function SceneItem({ scene, index, count }: { scene: Scene; index: number; count: number }) {
  const c = useController()
  const selected = useUi((u) => u.sceneId === scene.id)
  const renaming = useUi((u) => u.renamingSceneId === scene.id)
  const edit = useUi((u) => u.mode === 'edit')
  const standby = useStatus((s) => s.status?.playhead?.sceneId === scene.id)
  const live = useStatus((s) => s.liveScenes.has(scene.id))
  const missing = useUi((u) => scene.cues.filter((q) => Object.hasOwn(u.missingMedia, q.id)).length)
  const [dropping, setDropping] = useState<null | 'cues' | 'before' | 'after'>(null)
  useEffect(() => {
    if (dropping === null) return
    const clear = () => setDropping(null)
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
    }
  }, [dropping])

  const onDragOver = (e: DragEvent) => {
    if (!edit) return
    if (e.dataTransfer.types.includes(CUE_DRAG_TYPE)) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setDropping('cues')
    } else if (e.dataTransfer.types.includes(SCENE_DRAG_TYPE)) {
      e.preventDefault()
      const r = e.currentTarget.getBoundingClientRect()
      setDropping(e.clientY < r.top + r.height / 2 ? 'before' : 'after')
    }
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    const where = dropping
    setDropping(null)
    const cues = readDraggedCues(e)
    if (cues) {
      c.dropCuesOnScene(cues, scene.id)
      return
    }
    const sceneId = e.dataTransfer.getData(SCENE_DRAG_TYPE)
    if (sceneId) {
      const from = c.session.show.scenes.findIndex((s) => s.id === sceneId)
      let to = where === 'after' ? index + 1 : index
      if (from < to) to--
      c.moveScene(sceneId, to)
    }
  }

  return (
    <li
      className={`scene-item ${selected ? 'selected' : ''} ${dropping ? `drop-${dropping}` : ''}`}
      data-testid="scene"
      data-scene-id={scene.id}
      data-selected={selected}
      draggable={edit && !renaming}
      onDragStart={(e) => {
        e.dataTransfer.setData(SCENE_DRAG_TYPE, scene.id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onDragOver={onDragOver}
      onDragLeave={() => setDropping(null)}
      onDrop={onDrop}
    >
      <span className="scene-color" style={{ background: scene.color ?? 'transparent' }} aria-hidden="true" />
      {renaming ? (
        <DraftInput
          className="scene-rename"
          autoFocus
          ariaLabel="Scene name"
          testId="scene-rename"
          value={scene.name}
          onCommit={(text) => c.renameScene(scene.id, text.trim() || scene.name)}
        />
      ) : (
        <button
          type="button"
          className="scene-select"
          aria-current={selected ? 'true' : undefined}
          onClick={() => c.selectScene(scene.id)}
          onDoubleClick={() => c.startRename(scene.id)}
          onKeyDown={(e) => {
            if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
              e.preventDefault()
              e.stopPropagation()
              c.moveScene(scene.id, index + (e.key === 'ArrowUp' ? -1 : 1))
            } else if (e.key === 'F2') {
              c.startRename(scene.id)
            }
          }}
        >
          <span className="scene-name" data-testid="scene-name">
            {scene.name || 'Untitled scene'}
          </span>
          <span className="scene-meta">
            <span data-testid="scene-count">
              {count} {count === 1 ? 'cue' : 'cues'}
            </span>
            {standby && (
              <span className="badge standby" data-testid="scene-standby">
                Standby
              </span>
            )}
            {live && (
              <span className="badge live" data-testid="scene-live">
                Live
              </span>
            )}
            {missing > 0 && (
              <span className="badge missing" data-testid="scene-missing" title="Cues in this scene whose media file cannot be found">
                {missing} missing
              </span>
            )}
          </span>
        </button>
      )}
    </li>
  )
})

function SceneTools({ scene, index, total }: { scene: Scene | null; index: number; total: number }) {
  const c = useController()
  const none = scene === null
  const name = scene ? scene.name || 'Untitled scene' : 'No scene selected'
  return (
    <div className="scene-tools" role="group" aria-label={`Selected scene: ${name}`} data-testid="scene-tools">
      <div className="scene-tools-head">
        <span className="muted small">Selected scene</span>
        <strong className="scene-tools-name">{name}</strong>
      </div>
      <div className="scene-colour-row">
        <span className="small" id="scene-colour-label">
          Colour
        </span>
        <div className="swatches" role="radiogroup" aria-labelledby="scene-colour-label" aria-disabled={none} data-testid="scene-swatches">
          <button
            type="button"
            role="radio"
            disabled={none}
            aria-checked={scene?.color === null}
            aria-label={`No colour for ${name}`}
            title="No colour"
            className={`swatch none ${scene?.color === null ? 'on' : ''}`}
            onClick={() => scene && c.setSceneColor(scene.id, null)}
          />
          {SCENE_COLORS.map((col) => (
            <button
              key={col}
              type="button"
              role="radio"
              disabled={none}
              aria-checked={scene?.color === col}
              aria-label={`Colour ${col} for ${name}`}
              title={`Colour ${name}`}
              className={`swatch ${scene?.color === col ? 'on' : ''}`}
              style={{ background: col }}
              onClick={() => scene && c.setSceneColor(scene.id, col)}
            />
          ))}
        </div>
      </div>
      <div className="scene-buttons">
        <button type="button" disabled={none} onClick={() => scene && c.startRename(scene.id)} data-testid="scene-rename-btn">
          Rename
        </button>
        <button type="button" className="icon-btn" aria-label="Move scene up" title="Move up (Alt+↑)" disabled={none || index === 0} onClick={() => scene && c.moveScene(scene.id, index - 1)}>
          ↑
        </button>
        <button type="button" className="icon-btn" aria-label="Move scene down" title="Move down (Alt+↓)" disabled={none || index === total - 1} onClick={() => scene && c.moveScene(scene.id, index + 1)}>
          ↓
        </button>
        <button type="button" className="danger-text" disabled={none} onClick={() => scene && c.deleteScene(scene.id)} data-testid="scene-delete">
          Delete
        </button>
      </div>
    </div>
  )
}

export function SceneSidebar() {
  const c = useController()
  const scenes = useSession((s) => s.show.scenes)
  const sceneId = useUi((u) => u.sceneId)
  const edit = useUi((u) => u.mode === 'edit')
  const index = scenes.findIndex((s) => s.id === sceneId)
  const current = scenes[index]
  return (
    <aside className="scenes" aria-label="Scenes">
      <div className="panel-head">
        <h2>Scenes</h2>
        <span className="muted">{scenes.length}</span>
      </div>
      <ol className="scene-list" data-testid="scene-list">
        {scenes.map((s, i) => (
          <SceneItem key={s.id} scene={s} index={i} count={s.cues.length} />
        ))}
      </ol>
      {scenes.length === 0 && <p className="empty">A show is split into scenes. Add one to start building cues.</p>}
      {edit && <SceneTools scene={current ?? null} index={index} total={scenes.length} />}
      {edit && (
        <button type="button" className="add-scene" onClick={() => c.addScene()} data-testid="add-scene" title="Add a scene after this one (Ctrl+Shift+N)">
          + Add scene
        </button>
      )}
    </aside>
  )
}
