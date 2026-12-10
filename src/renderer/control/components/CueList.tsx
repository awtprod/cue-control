// The cue list of the selected scene, grouped into steps. Virtualised (fixed row height) so a
// scene of hundreds of cues stays fast; each row subscribes only to its own live instances.

import { describeMidiMessage, midiPortOf } from '../../../shared/midi'
import { parseSpotifyLink } from '../../../shared/spotify'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import type { ShowProblem } from '../../../shared/problems'
import { cuePath, isMediaCue, type Cue, type CueType, type Show } from '../../../shared/schema'
import { describeInstance, endingShort, triggerShort, TYPE_LABEL } from '../model/describe'
import { basename, formatRemaining } from '../model/format'
import { stepInfo, type StepPosition } from '../model/steps'
import { useController, useSession, useStatus, useUi } from '../state/hooks'
import { shallowArrayEqual, useStore } from '../state/store'
import { instancesOf, sameInstances, type PlaylistListing } from '../state/ui'
import { CUE_DRAG_TYPE, readDraggedCues } from './drag'
import { MiniEnvelope } from './Envelope'
import { FireButton } from './FireButton'
import { ReadingTheFile } from './MediaFields'
import { PlayIcon, TypeIcon, WarnIcon } from './icons'

const ROW_H = { edit: 56, show: 68 } as const
const OVERSCAN = 8
/** In Edit mode, standby does not pull the list back while the operator is scrolling it. */
const STANDBY_FOLLOW_PAUSE_MS = 4_000
const EMPTY_PROBLEMS: ShowProblem[] = []

function fileProblemOf(cue: Cue, all: Readonly<Record<string, { path: string; message: string }>>) {
  if (!isMediaCue(cue) || !cue.media || !Object.hasOwn(all, cue.id)) return null
  const p = all[cue.id]
  return p && p.path === cue.media.path ? p : null
}

/** What a row says the cue acts on. Takes only what it reads, so rows do not re-render on every edit. */
export function targetText(
  cue: Cue,
  show: Pick<Show, 'videoOutputs'> & { settings: Pick<Show['settings'], 'midiOutputName'> },
  playlists?: Readonly<Record<string, PlaylistListing>>,
  spotifyNames: Readonly<Record<string, string | null>> = {},
): string {
  switch (cue.type) {
    case 'audio':
      return cue.media ? basename(cue.media.path) : 'No file'
    case 'video': {
      const out = show.videoOutputs.find((o) => o.id === cue.outputId)
      const layer = cue.layer === 0 ? 'background' : `overlay ${cue.layer}`
      return `${cue.media ? basename(cue.media.path) : 'No file'} → ${out?.name || 'missing output'}, ${layer}`
    }
    case 'light': {
      const n = Object.keys(cue.look).length
      return n === 0 ? 'Empty look' : `${n} fixture${n === 1 ? '' : 's'}`
    }
    case 'midi': {
      const port = midiPortOf(cue, show.settings)
      return `${describeMidiMessage(cue.message)} → ${port ?? 'no MIDI output'}`
    }
    case 'playlist': {
      if (cue.folder === null) return 'No folder'
      const listed = playlists === undefined || !Object.hasOwn(playlists, cue.id) ? undefined : playlists[cue.id]
      const count = listed === undefined || listed.folder !== cue.folder ? '' : listed.error !== null ? ' (cannot read)' : ` (${listed.tracks.length}${listed.truncated ? '+' : ''} track${listed.tracks.length === 1 ? '' : 's'})`
      return `${basename(cue.folder)}${count}`
    }
    case 'spotify': {
      const link = parseSpotifyLink(cue.playlist)
      const device = cue.deviceName ?? 'active device'
      if (link === null) return cue.playlist === '' ? 'No playlist' : 'Not a Spotify link'
      const name = Object.hasOwn(spotifyNames, link.uri) ? spotifyNames[link.uri] : null
      return `${name ?? `${link.kind} ${link.id}`} → ${device}`
    }
  }
}

function LiveCell({ cueId }: { cueId: string }) {
  const instances = useStatus((s) => instancesOf(s, cueId), sameInstances)
  const inst = instances[instances.length - 1]
  if (!inst) return <div className="cell live-cell" />
  const pct = Math.round(inst.level * 100)
  return (
    <div className={`cell live-cell on s-${inst.state}`} data-testid="row-live" data-state={inst.state}>
      <div className="live-top">
        <span className="live-state">{describeInstance(inst).short}</span>
        <span className="live-time">{inst.remainingMs === null ? '' : formatRemaining(inst.remainingMs)}</span>
      </div>
      <div className="meter" role="meter" aria-label="Level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div style={{ width: `${pct}%` }} />
      </div>
      {instances.length > 1 && <span className="live-more">+{instances.length - 1}</span>}
    </div>
  )
}

interface RowProps {
  cue: Cue
  index: number
  position: StepPosition
  lead: boolean
  stepIndex: number
  selected: boolean
  focused: boolean
  problems: ShowProblem[]
  /** The file failed to play (stored path and the player's message). */
  fileProblem: { path: string; message: string } | null
  /** Stored path of a media file main cannot read (media.check), or null. */
  missingPath: string | null
  target: string
  top: number
  height: number
  editable: boolean
  dropEdge: 'before' | 'after' | null
  onRowClick: (e: MouseEvent, cue: Cue) => void
  onDragStart: (e: DragEvent, cue: Cue) => void
  onDragOverRow: (e: DragEvent, index: number) => void
}

const CueRow = memo(function CueRow(p: RowProps) {
  const c = useController()
  const { cue } = p
  const standby = useStatus((s) => s.status?.playhead?.cueId === cue.id)
  const live = useStatus((s) => s.byCue.has(cue.id))
  const playing = useStatus((s) => s.byCue.get(cue.id)?.some((i) => i.state !== 'prewait') ?? false)
  const errors = p.problems.filter((x) => x.severity === 'error').length
  const problemText = p.problems.map((x) => x.message).join('\n')
  return (
    <div
      id={`cue-row-${cue.id}`}
      role="row"
      aria-selected={p.selected}
      aria-rowindex={p.index + 1}
      className={[
        'cue-row',
        `t-${cue.type}`,
        `pos-${p.position}`,
        p.lead ? 'lead' : 'follower',
        p.stepIndex % 2 === 1 ? 'odd-step' : '',
        p.selected ? 'selected' : '',
        p.focused ? 'focused' : '',
        standby ? 'standby' : '',
        live ? 'live' : '',
        playing ? 'playing' : '',
        cue.enabled ? '' : 'disabled',
        p.dropEdge ? `drop-${p.dropEdge}` : '',
      ].join(' ')}
      style={{ top: p.top, height: p.height }}
      data-testid="cue-row"
      data-cue-id={cue.id}
      data-standby={standby ? 'true' : 'false'}
      data-live={live ? 'true' : 'false'}
      data-playing={playing ? 'true' : 'false'}
      data-selected={p.selected ? 'true' : 'false'}
      draggable={p.editable}
      onClick={(e) => p.onRowClick(e, cue)}
      onDragStart={(e) => p.onDragStart(e, cue)}
      onDragOver={(e) => p.onDragOverRow(e, p.index)}
    >
      <div className="cell bracket" aria-hidden="true">
        <span className="bracket-line" />
      </div>
      <div className="cell standby-cell" role="gridcell">
        <button
          type="button"
          tabIndex={-1}
          className={`standby-btn ${standby ? 'on' : ''}`}
          aria-label={standby ? 'Next cue on GO' : `Queue ${cue.number} ${cue.name} for GO`}
          title={standby ? 'Next cue. Press GO to start it.' : 'Queue this cue for GO. Does not play it.'}
          data-testid="set-standby"
          onClick={(e) => {
            e.stopPropagation()
            // A double-click is one activation: ignore its second click.
            if (e.detail > 1) return
            void c.setStandby(cue.id)
          }}
        >
          {standby ? 'NEXT' : 'Queue'}
        </button>
      </div>
      <div className="cell num" role="gridcell" data-testid="cue-number">
        {cue.number}
      </div>
      <div className="cell type" role="gridcell">
        <TypeIcon type={cue.type} size={20} />
        <span className="type-word">{TYPE_LABEL[cue.type]}</span>
      </div>
      <div className="cell name" role="gridcell">
        <div className="name-line">
          {!p.lead && (
            <span className="follow-mark" title={triggerShort(cue.start.trigger)}>
              ↳
            </span>
          )}
          <span className="cue-name" data-testid="cue-name">
            {cue.name || 'Untitled'}
          </span>
          {playing && <span className="playing-row-badge" data-testid="cue-playing">Playing</span>}
          {p.missingPath !== null && (
            <span className="problem-badge error file" title={`File not found: ${p.missingPath}`} data-testid="cue-missing-file" aria-label={`File not found: ${p.missingPath}`}>
              <WarnIcon size={14} /> Missing
            </span>
          )}
          {p.fileProblem !== null && p.missingPath === null && (
            <span className="problem-badge error file" title={`${p.fileProblem.message}\n${p.fileProblem.path}`} data-testid="cue-file-problem" aria-label={`File could not be played: ${p.fileProblem.path}`}>
              <WarnIcon size={14} /> File
            </span>
          )}
          {p.problems.length > 0 && (
            <span className={`problem-badge ${errors > 0 ? 'error' : 'warning'}`} title={problemText} data-testid="cue-problem" aria-label={`Problems: ${problemText}`}>
              <WarnIcon size={14} />
              {p.problems.length > 1 && p.problems.length}
            </span>
          )}
        </div>
        <div className="sub-line">
          {p.lead ? (cue.start.trigger === 'go' ? 'GO' : 'GO (first in scene)') : triggerShort(cue.start.trigger)}
          {cue.timing.preWaitMs > 0 && ' + wait'} · {endingShort(cue)}
          {!cue.enabled && ' · off'}
        </div>
      </div>
      <div className="cell env" role="gridcell">
        <MiniEnvelope cue={cue} />
      </div>
      <div className="cell target" role="gridcell" title={p.target}>
        {p.target}
      </div>
      <LiveCell cueId={cue.id} />
      <div className="cell fire-cell" role="gridcell">
        <FireButton cueId={cue.id} tabIndex={-1} className="fire-btn" ariaLabel={`Fire ${cue.number} ${cue.name} and its followers`} title="Fire this cue and its followers (Ctrl+Enter)" testId="fire">
          <PlayIcon />
        </FireButton>
      </div>
    </div>
  )
})

function AddCueButtons({ big }: { big?: boolean }) {
  const c = useController()
  const types: CueType[] = ['audio', 'video', 'light', 'midi', 'playlist', 'spotify']
  const key: Record<CueType, string> = { audio: '1', video: '2', light: '3', midi: '4', playlist: '5', spotify: '6' }
  // Adding an audio or video cue picks and reads a file first (up to 16 s): one at a time.
  const picking = useUi((u) => (Object.hasOwn(u.mediaBusy, 'add') ? (u.mediaBusy['add'] ?? null) : null))
  return (
    <div className={`add-cues ${big ? 'big' : ''}`} role="group" aria-label="Add a cue" aria-busy={picking !== null}>
      {types.map((t) => (
        <button
          key={t}
          type="button"
          className={`add-cue t-${t}`}
          disabled={picking !== null && (t === 'audio' || t === 'video' || t === 'playlist')}
          onClick={() => c.addCue(t)}
          data-testid={big ? `add-${t}-empty` : `add-${t}`}
          title={t === 'playlist' ? `Add a playlist: a folder of music, crossfaded (Ctrl+${key[t]})` : `Add ${t === 'audio' ? 'an' : 'a'} ${t === 'midi' ? 'MIDI' : t === 'spotify' ? 'Spotify' : t} cue (Ctrl+${key[t]})`}
        >
          <TypeIcon type={t} size={16} /> {picking === `add-${t}` ? <ReadingTheFile testId="add-busy" /> : TYPE_LABEL[t]}
        </button>
      ))}
    </div>
  )
}

function SelectionTools() {
  const c = useController()
  const count = useUi((u) => u.selection.length)
  if (count === 0) return null
  return (
    <div className="selection-tools" role="group" aria-label="Selected cues">
      <span className="muted">{count} selected</span>
      <button type="button" onClick={() => c.duplicateSelection()} title="Duplicate (Ctrl+D)" data-testid="duplicate">
        Duplicate
      </button>
      <button type="button" onClick={() => c.toggleEnabledSelection()} title="Turn off or on (Ctrl+E)" data-testid="toggle-enabled">
        Off / on
      </button>
      <button type="button" className="danger-text" onClick={() => c.deleteSelection()} title="Delete (Delete)" data-testid="delete-cues">
        Delete
      </button>
    </div>
  )
}

export function CueList() {
  const c = useController()
  const sceneId = useUi((u) => u.sceneId)
  const scene = useSession((s) => s.show.scenes.find((x) => x.id === sceneId) ?? null)
  const outputs = useSession((s) => s.show.videoOutputs)
  const problems = useSession((s) => s.problems)
  const mode = useUi((u) => u.mode)
  const selection = useUi((u) => u.selection, shallowArrayEqual)
  const focus = useUi((u) => u.focus)
  const fileProblems = useUi((u) => u.fileProblems)
  const missingMedia = useUi((u) => u.missingMedia)
  const playlists = useUi((u) => u.playlists)
  const editable = mode === 'edit'
  const rowH = ROW_H[mode]

  const scroller = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(600)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  // The drop marker never outlives the drag: dropped anywhere, cancelled with Escape, or ended
  // outside the window.
  useEffect(() => {
    const clear = () => setDropIndex(null)
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') clear()
    }
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => e && setViewH(e.contentRect.height))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const cues = useMemo(() => scene?.cues ?? [], [scene])
  const info = useMemo(() => stepInfo(cues), [cues])
  const problemsByCue = useMemo(() => {
    const m = new Map<string, ShowProblem[]>()
    for (const p of problems) {
      if (p.cueId === null) continue
      const list = m.get(p.cueId)
      if (list) list.push(p)
      else m.set(p.cueId, [p])
    }
    return m
  }, [problems])
  const selected = useMemo(() => new Set(selection), [selection])
  const midiOutputName = useSession((s) => s.show.settings.midiOutputName)
  const spotifyNames = useStore(c.spotifyNames, (n) => n)
  const targetShow = useMemo(() => ({ videoOutputs: outputs, settings: { midiOutputName } }), [outputs, midiOutputName])

  // Scrolls the list makes itself are told apart from the operator's own scrolling.
  const ownScroll = useRef(false)
  const userScrolledAt = useRef(0)
  const scrollTo = (top: number) => {
    const el = scroller.current
    if (!el || Math.abs(el.scrollTop - top) < 1) return
    ownScroll.current = true
    el.scrollTop = top
  }

  // Keep the focused row in view.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || focus === null) return
    const i = cues.findIndex((x) => x.id === focus)
    if (i < 0) return
    const top = i * rowH
    if (top < el.scrollTop) scrollTo(top)
    else if (top + rowH > el.scrollTop + el.clientHeight) scrollTo(top + rowH - el.clientHeight)
  }, [focus, cues, rowH])

  // Bring the standby cue into view whenever standby moves: always in Show mode; in Edit mode
  // unless the operator scrolled the list themselves in the last few seconds.
  const standbyId = useStatus((st) => st.status?.playhead?.cueId ?? null)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || standbyId === null) return
    const i = cues.findIndex((x) => x.id === standbyId)
    if (i < 0) return
    if (mode === 'edit' && Date.now() - userScrolledAt.current < STANDBY_FOLLOW_PAUSE_MS) return
    const top = i * rowH
    const visible = top >= el.scrollTop && top + rowH <= el.scrollTop + el.clientHeight
    if (!visible) scrollTo(Math.max(0, top - Math.round(el.clientHeight / 3)))
    // cues changes on every edit; only a standby move or a scene switch should scroll
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [standbyId, sceneId, mode])

  const onRowClick = useCallback(
    (e: MouseEvent, cue: Cue) => {
      c.select(cue.id, { extend: e.shiftKey, toggle: e.metaKey || e.ctrlKey })
      scroller.current?.focus({ preventScroll: true })
    },
    [c],
  )

  const onDragStart = useCallback(
    (e: DragEvent, cue: Cue) => {
      if (!c.editable) {
        e.preventDefault()
        return
      }
      const sel = c.ui.get().selection
      const ids = sel.includes(cue.id) ? c.selectedIds() : [cue.id]
      if (!sel.includes(cue.id)) c.select(cue.id)
      e.dataTransfer.setData(CUE_DRAG_TYPE, JSON.stringify(ids))
      e.dataTransfer.effectAllowed = 'move'
    },
    [c],
  )

  const onDragOverRow = useCallback(
    (e: DragEvent, index: number) => {
      if (!e.dataTransfer.types.includes(CUE_DRAG_TYPE)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      const r = e.currentTarget.getBoundingClientRect()
      const at = e.clientY < r.top + r.height / 2 ? index : index + 1
      setDropIndex(at)
    },
    [],
  )

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    const ids = readDraggedCues(e)
    const at = dropIndex ?? cues.length
    setDropIndex(null)
    if (ids && scene) c.moveCues(ids, scene.id, at)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    const modKey = e.metaKey || e.ctrlKey
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      c.moveFocus(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey)
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      c.moveFocus(e.key === 'Home' ? -1e6 : 1e6, e.shiftKey)
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault()
      const page = Math.max(1, Math.floor(viewH / rowH) - 1)
      c.moveFocus(e.key === 'PageDown' ? page : -page, e.shiftKey)
    } else if (e.key === 'Enter' && focus !== null) {
      e.preventDefault()
      // A held key must not fire again and again.
      if (e.repeat) return
      if (modKey) void c.fire(focus)
      else void c.setStandby(focus)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && !modKey) {
      e.preventDefault()
      c.deleteSelection()
    } else if (modKey && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      c.selectAll()
    }
  }

  const total = cues.length * rowH
  const first = Math.max(0, Math.floor(scrollTop / rowH) - OVERSCAN)
  const last = Math.min(cues.length, Math.ceil((scrollTop + viewH) / rowH) + OVERSCAN)

  const rows = []
  for (let i = first; i < last; i++) {
    const cue = cues[i] as Cue
    const inf = info[i]
    if (!inf) continue
    rows.push(
      <CueRow
        key={cue.id}
        cue={cue}
        index={i}
        position={inf.position}
        lead={inf.lead}
        stepIndex={inf.step.index}
        selected={selected.has(cue.id)}
        focused={focus === cue.id}
        problems={problemsByCue.get(cue.id) ?? EMPTY_PROBLEMS}
        fileProblem={fileProblemOf(cue, fileProblems)}
        missingPath={cuePath(cue) !== null && Object.hasOwn(missingMedia, cue.id) ? (missingMedia[cue.id] ?? null) : null}
        target={targetText(cue, targetShow, playlists, spotifyNames)}
        top={i * rowH}
        height={rowH}
        editable={editable}
        dropEdge={dropIndex === i ? 'before' : dropIndex === i + 1 && i === cues.length - 1 ? 'after' : null}
        onRowClick={onRowClick}
        onDragStart={onDragStart}
        onDragOverRow={onDragOverRow}
      />,
    )
  }

  return (
    <section className={`cue-list-panel mode-${mode}`} aria-label="Cue list">
      <div className="list-head">
        <div className="list-title">
          {scene?.color && <span className="scene-color" style={{ background: scene.color }} aria-hidden="true" />}
          <h2 data-testid="scene-title">{scene ? scene.name || 'Untitled scene' : 'No scene'}</h2>
          {scene && <span className="muted">{cues.length === 1 ? '1 cue' : `${cues.length} cues`}</span>}
        </div>
        {editable && scene && <SelectionTools />}
        {editable && scene && <AddCueButtons />}
      </div>
      <div className="col-head" aria-hidden="true">
        <span className="bracket" />
        <span className="standby-cell" />
        <span className="num">#</span>
        <span className="type">Type</span>
        <span className="name">Name</span>
        <span className="env">Envelope</span>
        <span className="target">Plays</span>
        <span className="live-cell">Live</span>
        <span className="fire-cell" />
      </div>
      <div
        ref={scroller}
        className="cue-scroller"
        role="grid"
        aria-label={scene ? `Cues in ${scene.name}` : 'Cues'}
        aria-multiselectable="true"
        aria-rowcount={cues.length}
        aria-activedescendant={focus !== null && cues.some((x) => x.id === focus) ? `cue-row-${focus}` : undefined}
        tabIndex={0}
        data-testid="cue-list"
        onScroll={(e) => {
          if (ownScroll.current) ownScroll.current = false
          else userScrolledAt.current = Date.now()
          setScrollTop(e.currentTarget.scrollTop)
        }}
        onKeyDown={onKeyDown}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes(CUE_DRAG_TYPE)) e.preventDefault()
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropIndex(null)
        }}
        onDrop={onDrop}
        onDragEnd={() => setDropIndex(null)}
        onClick={(e) => {
          if (e.target === e.currentTarget) c.clearSelection()
        }}
      >
        <div className="cue-canvas" style={{ height: Math.max(total, 1) }}>
          {rows}
        </div>
        {scene && cues.length === 0 && (
          <div className="empty-list">
            <p>No cues in this scene yet.</p>
            {editable ? <AddCueButtons big /> : <p className="muted">Switch to Edit to add cues.</p>}
          </div>
        )}
        {!scene && <div className="empty-list"><p>Choose or add a scene on the left.</p></div>}
      </div>
    </section>
  )
}
