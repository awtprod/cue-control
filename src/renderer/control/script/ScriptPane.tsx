// The script pane (DESIGN.md 3.4): the show's script (PDF, Word, text or image) with every placed
// cue drawn as a line across it. Standby is amber, running cues green, as in the cue list. In Show
// mode it scrolls to the standby cue's line whenever standby moves; in Edit mode a click marks the
// selected cue, a mark can be dragged, and right-click adds a new cue at that point of the script.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { CueType, ScriptAnchor, ScriptSceneRange } from '../../../shared/schema'
import type { ScriptFormat } from '../../../shared/script'
import { cueLabel } from '../model/describe'
import { inShowOrder } from '../model/edits'
import { describeAnchor, followTarget, groupMarks, markLabel, outOfOrder, scriptMarks, type ScriptMark } from '../model/script'
import { useController, useScript, useSession, useStatus, useUi } from '../state/hooks'
import { PROMPT_MAX, PROMPT_MIN, ZOOM_MAX, ZOOM_MIN, type ScriptDoc } from '../state/script'
import { CloseIcon } from '../components/icons'
import { anchorAt, scrollTopFor } from './geometry'
import { ImageView, PdfView, TextView, WordView, type BlockExtras } from './views'
import './script.css'

const GUTTER = 52 // px left of each block for the cue tags
const FLOW_MARK_GAP = 20 // px, roughly the height of a cue tag

function formatOf(doc: ScriptDoc): ScriptFormat | null {
  return doc.status === 'ready' && doc.ok ? doc.content.format : null
}

interface MarkInfo {
  /** The cues marked here, in show order; the first one names the tag. */
  marks: ScriptMark[]
  label: string
  title: string
  outOfOrder: boolean
}

interface MarkProps {
  info: MarkInfo
  editable: boolean
  onPick: (info: MarkInfo) => void
  /** While dragging: where it would land (null when the drag ends). */
  onDragOver: (e: PointerEvent | null) => void
  onDragTo: (info: MarkInfo, e: PointerEvent) => void
}

const Mark = memo(function Mark({ info, editable, onPick, onDragOver, onDragTo }: MarkProps) {
  const first = info.marks[0] as ScriptMark
  const ids = info.marks.map((m) => m.cueId)
  const standbyId = useStatus((s) => {
    const id = s.status?.playhead?.cueId
    return id !== undefined && id !== null && ids.includes(id) ? id : null
  })
  const live = useStatus((s) => ids.some((id) => s.byCue.has(id)))
  const selected = useUi((u) => ids.some((id) => u.selection.includes(id)))
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  // The click that ends a drag is not a click on the mark.
  const suppressClick = useRef(false)
  const [dragging, setDragging] = useState(false)
  const enabled = info.marks.some((m) => m.cue.enabled)

  const down = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    if (!editable || e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, moved: false }
  }
  const move = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    if (d === null) return
    if (!d.moved && Math.abs(e.clientY - d.y) + Math.abs(e.clientX - d.x) > 4) {
      d.moved = true
      setDragging(true)
    }
    if (d.moved) onDragOver(e.nativeEvent)
  }
  const up = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current
    drag.current = null
    setDragging(false)
    onDragOver(null)
    if (d?.moved === true) {
      suppressClick.current = true
      onDragTo(info, e.nativeEvent)
    }
  }
  return (
    <button
      type="button"
      tabIndex={-1}
      className={['script-mark', `t-${first.cue.type}`, standbyId !== null ? 'standby' : '', live ? 'live' : '', selected ? 'selected' : '', enabled ? '' : 'disabled', info.outOfOrder ? 'out-of-order' : '', dragging ? 'dragging' : ''].join(' ')}
      style={{ top: `${first.anchor.y * 100}%`, left: -GUTTER, ['--mark-color' as string]: first.cue.color ?? undefined }}
      title={info.title}
      aria-label={info.title}
      data-testid="script-mark"
      data-cue-id={standbyId ?? first.cueId}
      data-cue-ids={ids.join(' ')}
      data-standby={standbyId !== null ? 'true' : 'false'}
      data-live={live ? 'true' : 'false'}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={() => {
        drag.current = null
        setDragging(false)
        onDragOver(null)
      }}
      onClick={(e) => {
        e.stopPropagation()
        if (suppressClick.current) suppressClick.current = false
        else onPick(info)
      }}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <span className="mark-tag">
        {info.outOfOrder && <span aria-hidden="true">! </span>}
        {info.label}
        {info.marks.length > 1 && <span className="mark-more">+{info.marks.length - 1}</span>}
      </span>
      <span className="mark-line" aria-hidden="true" />
    </button>
  )
})

function Guide({ y }: { y: number }) {
  return <span className="script-guide" style={{ top: `${y * 100}%`, left: -GUTTER }} aria-hidden="true" />
}

interface Menu {
  x: number
  y: number
  anchor: ScriptAnchor
}

function AddMenu({ menu, selectedLabel, onClose, onMarkSelected, onAdd }: { menu: Menu; selectedLabel: string | null; onClose: () => void; onMarkSelected: () => void; onAdd: (t: CueType) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    // Esc closes the menu and still fades all out: non-modal panels never take Esc (shortcuts.ts).
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', key, true)
    ref.current?.querySelector('button')?.focus()
    return () => {
      window.removeEventListener('pointerdown', away, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [onClose])
  const item = (label: string, run: () => void, testId: string) => (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      onClick={() => {
        onClose()
        run()
      }}
    >
      {label}
    </button>
  )
  return (
    // Clicks stay in the menu: the script under it must not take them as a click to mark a cue.
    <div ref={ref} className="script-menu" role="menu" style={{ left: menu.x, top: menu.y }} data-testid="script-menu" onClick={(e) => e.stopPropagation()} onPointerMove={(e) => e.stopPropagation()}>
      {selectedLabel !== null && item(`Mark ${selectedLabel} here`, onMarkSelected, 'script-menu-mark')}
      {item('Add a light cue here', () => onAdd('light'), 'script-menu-light')}
      {item('Add an audio cue here…', () => onAdd('audio'), 'script-menu-audio')}
      {item('Add a video cue here…', () => onAdd('video'), 'script-menu-video')}
      {item('Add a MIDI cue here', () => onAdd('midi'), 'script-menu-midi')}
    </div>
  )
}

function Body({ doc, width, scroller, extras, onLayout, range }: { doc: ScriptDoc; width: number; scroller: HTMLElement | null; extras: BlockExtras; onLayout: (n: number) => void; range?: ScriptSceneRange | undefined }) {
  if (doc.status !== 'ready' || !doc.ok) return null
  const c = doc.content
  switch (c.format) {
    case 'pdf':
      return <PdfView bytes={c.bytes} width={width} root={scroller} extras={extras} onLayout={onLayout} />
    case 'image':
      return <ImageView bytes={c.bytes} mime={c.mime} width={width} extras={extras} onLayout={onLayout} />
    case 'text':
      return <TextView text={c.text} extras={extras} onLayout={onLayout} range={range} />
    case 'word':
      return <WordView html={c.html} extras={extras} onLayout={onLayout} />
  }
}

const docKeys = new WeakMap<object, number>()
let docKeySeq = 0
/** A key per document object, so a reloaded file remounts its view. */
function loadKey(doc: ScriptDoc): number {
  let k = docKeys.get(doc)
  if (k === undefined) {
    k = ++docKeySeq
    docKeys.set(doc, k)
  }
  return k
}

function Empty({ doc, editable }: { doc: ScriptDoc; editable: boolean }) {
  const c = useController()
  if (doc.status === 'loading')
    return (
      <p className="script-note" data-testid="script-loading">
        Reading the script…
      </p>
    )
  if (doc.status === 'error' || (doc.status === 'ready' && !doc.ok))
    return (
      <div className="script-empty" role="alert" data-testid="script-error">
        <p>
          <strong>Could not show {doc.name}.</strong> {'error' in doc ? doc.error : ''}.
        </p>
        <div className="script-empty-actions">
          <button type="button" onClick={() => void c.scripts.load()} data-testid="script-retry">
            Try again
          </button>
          {editable && (
            <>
              <button type="button" onClick={() => void c.scripts.pick()} data-testid="script-open">
                Choose another file…
              </button>
              <button type="button" onClick={() => c.scripts.remove()} data-testid="script-remove">
                Remove from the show
              </button>
            </>
          )}
        </div>
      </div>
    )
  return (
    <div className="script-empty" data-testid="script-empty">
      <p>
        <strong>No script yet.</strong> Open the script (PDF, Word .docx, text, Markdown, Fountain or an image) to follow along while you run the show, and to mark where each cue goes.
      </p>
      {editable ? (
        <button type="button" className="primary-soft" onClick={() => void c.scripts.pick()} data-testid="script-open-empty">
          Open script…
        </button>
      ) : (
        <p className="muted small">Switch to Edit to choose one.</p>
      )}
    </div>
  )
}

export function ScriptPane() {
  const c = useController()
  const doc = useScript((s) => s.doc)
  const zoom = useScript((s) => s.zoom)
  const follow = useScript((s) => s.follow)
  const prompter = useScript((s) => s.promptEnabled)
  const speed = useScript((s) => s.promptSpeed)
  const autoStart = useScript((s) => s.promptAutoStart)
  const scrollStopSeq = useScript((s) => s.scrollStopSeq)
  const placing = useScript((s) => s.placing)
  const reveal = useScript((s) => s.reveal)
  const editable = useUi((u) => u.mode === 'edit')
  const show = useSession((s) => s.show)
  const standbyId = useStatus((s) => s.status?.playhead?.cueId ?? null)
  // The cue a click marks (ScriptController.placeSelectedAt): the first selected, in show order.
  const selection = useUi((u) => u.selection)
  const selectedId = useMemo(() => inShowOrder(show, selection)[0] ?? null, [show, selection])

  const scrollRef = useRef<HTMLDivElement>(null)
  const docRef = useRef<HTMLDivElement>(null)
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const [paneWidth, setPaneWidth] = useState(400)
  const [guide, setGuide] = useState<ScriptAnchor | null>(null)
  const [menu, setMenu] = useState<Menu | null>(null)
  const [layout, setLayout] = useState<{ doc: ScriptDoc; n: number } | null>(null)
  // Counts layouts of the document shown now; another document starts again from 0.
  const onLayout = useCallback(() => setLayout((l) => ({ doc, n: l !== null && l.doc === doc ? l.n + 1 : 1 })), [doc])
  const laidOut = layout !== null && layout.doc === doc ? layout.n : 0

  const sceneId = useUi((u) => u.sceneId)
  const format = formatOf(doc)
  const ranges = format === 'text' ? show.script?.sceneRanges : undefined
  const sceneRange = sceneId === null ? undefined : ranges?.[sceneId]
  const [wholeScript, setWholeScript] = useState(false)
  const [scrollRun, setScrollRun] = useState<{ doc: ScriptDoc; sceneId: string | null; wholeScript: boolean; reveal: number | undefined; scrollStopSeq: number } | null>(null)
  const matchingRun = scrollRun !== null && scrollRun.doc === doc && scrollRun.sceneId === sceneId && scrollRun.wholeScript === wholeScript && scrollRun.reveal === reveal?.seq && scrollRun.scrollStopSeq === scrollStopSeq && !placing
  if (scrollRun !== null && !matchingRun) setScrollRun(null)
  const scrolling = matchingRun
  const speedRef = useRef(speed)
  useLayoutEffect(() => { speedRef.current = speed }, [speed])
  useEffect(() => {
    if (!prompter || !scrolling || placing) return
    const el = scrollRef.current
    if (el === null) return
    let last: number | null = null
    let remain = 0
    let frame = 0
    const step = (now: number) => {
      if (c.scripts.store.get().scrollStopSeq !== scrollStopSeq) return
      if (el.getClientRects().length === 0) {
        setScrollRun(null)
        return
      }
      const max = Math.max(0, el.scrollHeight - el.clientHeight)
      if (el.scrollTop >= max - 1) {
        setScrollRun(null)
        return
      }
      if (last !== null) {
        // Carry subpixels between frames; cap elapsed time after the window is suspended.
        remain += Math.min(50, now - last) * speedRef.current / 1_000
        const delta = Math.floor(remain)
        if (delta > 0) {
          remain -= delta
          el.scrollTop = Math.min(max, el.scrollTop + delta)
        }
      }
      last = now
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [c, prompter, scrolling, placing, scrollStopSeq])
  const visibleRange = wholeScript ? undefined : sceneRange
  const sceneName = show.scenes.find((s) => s.id === sceneId)?.name
  const unmapped = !wholeScript && ranges !== undefined && ranges[sceneId ?? ''] === undefined
  const firstCue = show.scenes.find((s) => s.id === sceneId)?.cues.find((cue) => cue.enabled)?.id
  const liveFirstIds = useStatus((s) => firstCue === undefined ? '' : (s.byCue.get(firstCue) ?? [])
    .filter((i) => i.state !== 'prewait').map((i) => i.instanceId).join(' '))
  const lastFirst = useRef({ sceneId, doc, firstCue, live: liveFirstIds.split(' ') })
  useEffect(() => {
    const prior = lastFirst.current
    const live = liveFirstIds.split(' ')
    const same = prior.sceneId === sceneId && prior.doc === doc && prior.firstCue === firstCue
    // Watch each new start, not just the first rehearsal pass. Entering a scene or stopping
    // an older instance is not a start; only an instance newly past prewait counts.
    const justStarted = same && live.some((id) => id !== '' && !prior.live.includes(id))
    lastFirst.current = { sceneId, doc, firstCue, live }
    if (!justStarted || !prompter || !autoStart || placing || unmapped || format === null) return
    const frame = requestAnimationFrame(() => {
      if (c.scripts.store.get().scrollStopSeq !== scrollStopSeq) return
      setScrollRun((run) => run ?? { doc, sceneId, wholeScript, reveal: reveal?.seq, scrollStopSeq })
    })
    return () => cancelAnimationFrame(frame)
  }, [c, sceneId, doc, firstCue, liveFirstIds, prompter, autoStart, placing, unmapped, format, wholeScript, reveal, scrollStopSeq])
  useLayoutEffect(() => {
    if (ranges === undefined || wholeScript) return
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [ranges, sceneId, wholeScript])
  const fixedWidth = format === 'pdf' || format === 'image'
  const contentWidth = Math.max(120, Math.round((paneWidth - GUTTER - 24) * (fixedWidth ? zoom : 1)))

  useLayoutEffect(() => {
    const el = scrollRef.current
    setScroller(el)
    if (el === null) return
    const ro = new ResizeObserver(() => setPaneWidth(el.clientWidth))
    ro.observe(el)
    setPaneWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  // Placing ends with Edit mode (the add menu is only drawn in Edit mode).
  useEffect(() => {
    if (!editable) c.scripts.setPlacing(false)
  }, [editable, c])

  // ---- marks
  const marks = useMemo(() => scriptMarks(show).filter((m) => visibleRange === undefined || m.sceneId === sceneId), [show, sceneId, visibleRange])
  const [blockHeights, setBlockHeights] = useState<ReadonlyMap<number, number>>(() => new Map())
  useEffect(() => {
    const root = docRef.current
    if (fixedWidth || laidOut === 0 || root === null) return
    const seen = new Set<number>()
    const shared = new Set<number>()
    for (const { anchor: { block } } of marks) {
      if (seen.has(block)) shared.add(block)
      seen.add(block)
    }
    if (shared.size === 0) return
    const blocks = [...shared].map((block) => ({
      block,
      el: root.querySelector<HTMLElement>(`.script-flow .script-block[data-block="${block}"]`),
    }))
    const observer = new ResizeObserver(() => {
      const heights = blocks.map(({ block, el }) => [block, el?.offsetHeight] as const)
      setBlockHeights((previous) => {
        const measured = new Map<number, number>()
        for (const [block, current] of heights) {
          const height = current || previous.get(block)
          if (height) measured.set(block, height)
        }
        return measured
      })
    })
    for (const { el } of blocks) if (el !== null) observer.observe(el)
    return () => observer.disconnect()
  }, [doc, fixedWidth, laidOut, marks])

  const infos = useMemo(() => {
    const bad = outOfOrder(show)
    const order = new Map<string, number>()
    let n = 0
    for (const sc of show.scenes) for (const q of sc.cues) order.set(q.id, n++)
    const near = fixedWidth ? 0.025 : (block: number) => {
      const height = blockHeights.get(block)
      return height === undefined ? Number.EPSILON : FLOW_MARK_GAP / height
    }
    const byBlock = new Map<number, MarkInfo[]>()
    for (const [block, groups] of groupMarks(marks, near)) {
      byBlock.set(
        block,
        groups.map((marks) => {
          const lines = marks.map((m) => `${cueLabel(m.cue)}${m.cue.enabled ? '' : ' (off)'}${bad.has(m.cueId) ? ': earlier in the script than a cue above it in the list' : ''}`)
          const where = describeAnchor((marks[0] as ScriptMark).anchor, format)
          return { marks, label: markLabel((marks[0] as ScriptMark).cue, order.get((marks[0] as ScriptMark).cueId) ?? 0), title: `${lines.join('\n')}\n(${where})`, outOfOrder: marks.some((m) => bad.has(m.cueId)) }
        }),
      )
    }
    return byBlock
  }, [show, format, fixedWidth, blockHeights, marks])

  // A click selects the tag's cue; on a tag of several, each click selects the next of them.
  const pick = useCallback(
    (info: MarkInfo) => {
      const sel = c.ui.get().selection
      const at = info.marks.findIndex((m) => sel.length === 1 && sel[0] === m.cueId)
      const m = info.marks[(at + 1) % info.marks.length] as ScriptMark
      if (c.ui.get().sceneId !== m.sceneId) c.selectScene(m.sceneId)
      c.select(m.cueId)
    },
    [c],
  )
  const dragOver = useCallback((e: PointerEvent | null) => {
    const root = docRef.current
    setGuide(e === null || root === null ? null : anchorAt(root, e.clientX, e.clientY))
  }, [])
  const dragTo = useCallback(
    (info: MarkInfo, e: PointerEvent) => {
      const root = docRef.current
      const a = root ? anchorAt(root, e.clientX, e.clientY) : null
      if (a !== null)
        c.scripts.placeMany(
          info.marks.map((m) => m.cueId),
          a,
        )
    },
    [c],
  )

  const extras = useCallback<BlockExtras>(
    (block) => {
      const list = infos.get(block)
      const g = guide !== null && guide.block === block ? <Guide y={guide.y} /> : null
      if (!list && g === null) return null
      const out: ReactNode[] = list ? list.map((i) => <Mark key={(i.marks[0] as ScriptMark).cueId} info={i} editable={editable} onPick={pick} onDragOver={dragOver} onDragTo={dragTo} />) : []
      if (g !== null) out.push(<Guide key="guide" y={guide?.y ?? 0} />)
      return out
    },
    [infos, guide, editable, pick, dragOver, dragTo],
  )

  // ---- scrolling to marks
  const scrollToCue = useCallback(
    (cueId: string, smooth: boolean) => {
      const el = scrollRef.current
      const target = followTarget(c.session.show, cueId)
      if (el === null || target === null) return false
      const top = scrollTopFor(el, target.anchor)
      if (top === null) return false
      el.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' })
      return true
    },
    [c],
  )

  // Follow standby: whenever it moves, and once the document is laid out. Not while cues are being
  // marked: the script must stay where the operator is clicking.
  useEffect(() => {
    if (prompter || !follow || standbyId === null || laidOut === 0 || c.scripts.store.get().placing) return
    scrollToCue(standbyId, true)
  }, [prompter, follow, standbyId, laidOut, scrollToCue, c])

  useEffect(() => {
    if (reveal === null || laidOut === 0) return
    scrollToCue(reveal.cueId, true)
  }, [reveal, laidOut, scrollToCue])

  // Zoom keeps the same part of the script in view.
  const lastZoom = useRef(zoom)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el === null || lastZoom.current === zoom) return
    const ratio = zoom / lastZoom.current
    lastZoom.current = zoom
    el.scrollTop = (el.scrollTop + el.clientHeight * 0.3) * ratio - el.clientHeight * 0.3
  }, [zoom])


  // ---- placing
  const hit = (e: { clientX: number; clientY: number }) => (docRef.current ? anchorAt(docRef.current, e.clientX, e.clientY) : null)
  const selectedCue = selectedId === null ? null : (show.scenes.flatMap((s) => s.cues).find((q) => q.id === selectedId) ?? null)

  const ready = doc.status === 'ready' && doc.ok
  const name = 'name' in doc ? doc.name : null
  const setZoom = (z: number) => c.scripts.setPrefs({ zoom: Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100 })

  return (
    <section className={`script-pane ${placing ? 'placing' : ''}`} aria-label="Script" data-testid="script-pane" data-format={format ?? 'none'}>
      <header className="script-head">
        <h2 className="script-title" title={'path' in doc ? doc.path : undefined}>
          Script{(visibleRange ? sceneName : name) && <span className="script-file"> · {visibleRange ? sceneName : name}</span>}
        </h2>
        <div className="script-tools">
          {doc.status !== 'none' && (
            <button type="button" className="icon-btn" onClick={() => void c.scripts.load()} aria-label="Read the script file again" title="Read the file again (after it was edited)" data-testid="script-reload">
              ↻
            </button>
          )}
          <span className="script-zoom" role="group" aria-label="Zoom">
            <button type="button" className="icon-btn" onClick={() => setZoom(zoom - 0.1)} disabled={!ready || zoom <= ZOOM_MIN} aria-label="Zoom out" data-testid="script-zoom-out">
              −
            </button>
            <button type="button" className="zoom-value" onClick={() => setZoom(1)} disabled={!ready} title="Back to fit width" data-testid="script-zoom-reset">
              {Math.round(zoom * 100)}%
            </button>
            <button type="button" className="icon-btn" onClick={() => setZoom(zoom + 0.1)} disabled={!ready || zoom >= ZOOM_MAX} aria-label="Zoom in" data-testid="script-zoom-in">
              +
            </button>
          </span>
        </div>
        <button type="button" className="icon-btn script-close" onClick={() => c.scripts.toggleOpen(false)} aria-label="Close the script pane" data-testid="script-close">
          <CloseIcon />
        </button>
      </header>
      {ready && (
        <div className="script-bar">
          {ranges !== undefined && (
            <button type="button" aria-pressed={wholeScript} onClick={() => setWholeScript((v) => !v)} data-testid="script-whole">
              {wholeScript ? 'Show selected scene only' : 'Show full script'}
            </button>
          )}
          <button type="button" aria-pressed={prompter} className={prompter ? 'on' : ''} data-testid="teleprompter-mode"
            onClick={() => { setScrollRun(null); c.scripts.setPrefs({ promptEnabled: !prompter }) }}>
            Teleprompter
          </button>
          {!prompter && <button type="button" aria-pressed={follow} className={follow ? 'on' : ''} onClick={() => c.scripts.setPrefs({ follow: !follow })} data-testid="script-follow" title="Scroll to the standby cue's mark whenever standby moves">
            Follow standby
          </button>}
          <button type="button" onClick={() => c.scripts.revealStandby()} data-testid="script-jump" title="Scroll to the standby cue's mark now">
            Go to standby
          </button>
          {editable && (
            <button
              type="button"
              aria-pressed={placing}
              className={placing ? 'on placing' : ''}
              onClick={() => c.scripts.setPlacing(!placing)}
              data-testid="script-place"
              title="Click the script to mark the selected cue there; the next cue in the list is selected after each click"
            >
              {placing ? 'Marking cues: click the script' : 'Mark cues'}
            </button>
          )}
          {editable && (
            <span className="script-file-actions">
              <button type="button" onClick={() => void c.scripts.pick()} data-testid="script-open" title="Choose another script file (PDF, Word, text or image); cue marks are kept">
                Replace…
              </button>
              <button type="button" onClick={() => c.scripts.remove()} data-testid="script-remove" title="Take the script out of the show (cue marks are kept)">
                Remove
              </button>
            </span>
          )}
          {placing && <span className="script-hint">{selectedCue ? `Next click marks ${cueLabel(selectedCue)}` : 'Select a cue in the list'}</span>}
          {doc.content.format === 'word' && doc.content.warnings.length > 0 && <span className="script-hint muted" title={doc.content.warnings.join('\n')}>Some formatting could not be shown</span>}
        </div>
      )}
      {ready && prompter && (
        <div className="prompt-controls" role="group" aria-label="Teleprompter controls">
          <button type="button" data-testid="prompt-start-pause" aria-pressed={scrolling} disabled={unmapped || placing}
            onClick={() => setScrollRun(scrolling ? null : { doc, sceneId, wholeScript, reveal: reveal?.seq, scrollStopSeq })}>
            {scrolling ? 'Pause scroll' : 'Start scroll'}
          </button>
          <button type="button" data-testid="prompt-reset" disabled={unmapped} onClick={() => {
            setScrollRun(null)
            if (scrollRef.current) scrollRef.current.scrollTop = 0
          }}>Back to top</button>
          <label className="prompt-pace" htmlFor="prompt-pace">
            <span className="prompt-dial" aria-hidden="true" style={{ '--dial-turn': `${-130 + 260 * (speed - PROMPT_MIN) / (PROMPT_MAX - PROMPT_MIN)}deg` } as React.CSSProperties} />
            Speed
          </label>
          <input id="prompt-pace" data-testid="prompt-speed" aria-label="Teleprompter scroll speed" aria-valuetext={`${speed} pixels per second`}
            type="range" min={PROMPT_MIN} max={PROMPT_MAX} step={5} value={speed} onChange={(e) => c.scripts.setPrefs({ promptSpeed: Number(e.currentTarget.value) })} />
          <output htmlFor="prompt-pace">{speed} px/s</output>
          <label className="prompt-auto">
            <input type="checkbox" checked={autoStart} data-testid="prompt-auto" onChange={(e) => c.scripts.setPrefs({ promptAutoStart: e.currentTarget.checked })} />
            Start on first cue
          </label>
        </div>
      )}
      <div
        ref={scrollRef}
        className="script-scroll"
        data-testid="script-scroll"
        onWheel={() => { if (scrolling) setScrollRun(null) }}
        onTouchStart={() => { if (scrolling) setScrollRun(null) }}
        onPointerMove={(e) => {
          if (!placing) return
          const a = hit(e)
          setGuide((g) => (a === null ? null : g !== null && g.block === a.block && Math.abs(g.y - a.y) < 0.002 ? g : a))
        }}
        onPointerLeave={() => setGuide(null)}
        onClick={(e) => {
          if (!placing || !editable) return
          const a = hit(e)
          if (a !== null) c.scripts.placeSelectedAt(a)
        }}
        onContextMenu={(e) => {
          if (!editable || !ready) return
          const a = hit(e)
          if (a === null) return
          e.preventDefault()
          const box = e.currentTarget.getBoundingClientRect()
          setMenu({ x: Math.min(e.clientX - box.left, box.width - 230), y: e.clientY - box.top + e.currentTarget.scrollTop, anchor: a })
        }}
      >
        <div ref={docRef} className="script-doc" style={{ ['--gutter' as string]: `${GUTTER}px`, ['--script-zoom' as string]: String(zoom), ['--page-w' as string]: `${contentWidth}px` }}>
          {ready && unmapped ? <p className="script-note">No script section for this scene.</p> : ready ? <Body key={'path' in doc ? `${doc.path}:${loadKey(doc)}:${visibleRange?.start ?? 'all'}` : 'none'} doc={doc} width={contentWidth} scroller={scroller} extras={extras} onLayout={onLayout} range={visibleRange} /> : <Empty doc={doc} editable={editable} />}
        </div>
        {menu !== null && editable && (
          <AddMenu
            menu={menu}
            selectedLabel={selectedCue ? cueLabel(selectedCue) : null}
            onClose={() => setMenu(null)}
            onMarkSelected={() => selectedCue && c.scripts.place(selectedCue.id, menu.anchor)}
            onAdd={(t) => c.scripts.addAt(t, menu.anchor)}
          />
        )}
      </div>
    </section>
  )
}
