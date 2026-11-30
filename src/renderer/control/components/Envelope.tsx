// The envelope: the drawn life of one cue. MiniEnvelope is the read-only glyph in each cue row;
// EnvelopeEditor is the inspector's centrepiece, dragged by its corners or typed as numbers.

import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { applyCurve } from '../../../shared/curves'
import type { Cue, CueTiming, Curve } from '../../../shared/schema'
import {
  computeEnvelope,
  dragHandle,
  envelopePoints,
  layoutEnvelope,
  mediaLiveMs,
  nudgeHandle,
  playheadX,
  pointsAttr,
  type EnvelopeHandle,
  type EnvelopeLayout,
} from '../model/envelope'
import { formatMs } from '../model/format'
import { useStatus } from '../state/hooks'
import { instancesOf, sameInstances } from '../state/ui'

// ---------- mini ----------

export const MiniEnvelope = memo(function MiniEnvelope({ cue, width = 112, height = 30 }: { cue: Cue; width?: number; height?: number }) {
  const env = useMemo(() => computeEnvelope(cue), [cue])
  const layout = layoutEnvelope(env, width - 4, { openShare: 0.4, minSpanMs: 500 })
  const top = 4
  const bottom = height - 4
  const pts = envelopePoints(env, layout, top, bottom, 10).map(([x, y]) => [x + 2, y] as [number, number])
  const fill = `${pointsAttr(pts)} ${(layout.xEnd + 2).toFixed(1)},${bottom} 2,${bottom}`
  const open = env.ending === 'open'
  return (
    <svg className={`mini-env t-${cue.type}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" data-testid="mini-envelope">
      <line x1="2" x2={width - 2} y1={bottom + 0.5} y2={bottom + 0.5} className="baseline" />
      {env.preWaitMs > 0 && <line x1="2" x2={layout.xStart + 2} y1={bottom - 1} y2={bottom - 1} className="prewait" />}
      <polygon points={fill} className="area" />
      <polyline points={pointsAttr(pts)} className="stroke" />
      {open && (
        <g className="open-mark">
          <line x1={layout.xFull + 2 + layout.openPx * 0.45} x2={layout.xFull + 2 + layout.openPx * 0.38} y1={top - 2} y2={top + 6} />
          <line x1={layout.xFull + 2 + layout.openPx * 0.6} x2={layout.xFull + 2 + layout.openPx * 0.53} y1={top - 2} y2={top + 6} />
        </g>
      )}
    </svg>
  )
})

// ---------- curve picker ----------

export const CURVE_LABEL: Record<Curve, string> = {
  linear: 'Linear',
  's-curve': 'S-curve (smooth start and end)',
  'ease-in': 'Ease in (slow start)',
  'ease-out': 'Ease out (fast start)',
}
const CURVES: Curve[] = ['linear', 's-curve', 'ease-in', 'ease-out']

function curveGlyph(curve: Curve, down: boolean): string {
  const pts: string[] = []
  for (let i = 0; i <= 12; i++) {
    const t = i / 12
    const v = down ? 1 - applyCurve(curve, t) : applyCurve(curve, t)
    pts.push(`${(2 + t * 20).toFixed(1)},${(18 - v * 14).toFixed(1)}`)
  }
  return pts.join(' ')
}

export function CurvePicker({ value, onChange, down, label, mixed, disabled }: { value: Curve; onChange: (c: Curve) => void; down: boolean; label: string; mixed?: boolean; disabled?: boolean }) {
  return (
    <div className="curve-picker" role="radiogroup" aria-label={label}>
      {CURVES.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={!mixed && value === c}
          aria-label={CURVE_LABEL[c]}
          title={CURVE_LABEL[c]}
          disabled={disabled}
          className={!mixed && value === c ? 'on' : ''}
          onClick={() => onChange(c)}
        >
          <svg width="24" height="20" viewBox="0 0 24 20" aria-hidden="true">
            <polyline points={curveGlyph(c, down)} />
          </svg>
        </button>
      ))}
    </div>
  )
}

// ---------- editor ----------

const HEIGHT = 150
const TOP = 22
const BOTTOM = 112
/** Room at both ends so handles at 0 and at the end are not clipped. */
const PAD = 14

const HANDLE_LABEL: Record<EnvelopeHandle, string> = {
  prewait: 'Pre-wait',
  fadein: 'Fade in',
  fadeout: 'Fade out',
  end: 'Length',
}

function handleValue(cue: Cue, h: EnvelopeHandle): number {
  const t = cue.timing
  switch (h) {
    case 'prewait':
      return t.preWaitMs
    case 'fadein':
      return t.fadeInMs
    case 'fadeout':
      return t.fadeOutMs
    case 'end':
      return t.durationMs ?? mediaLiveMs(cue) ?? 0
  }
}

interface EditorProps {
  cue: Cue
  onTiming: (patch: Partial<CueTiming>, key: string) => void
  readOnly?: boolean
}

export function EnvelopeEditor({ cue, onTiming, readOnly }: EditorProps) {
  const wrap = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const [width, setWidth] = useState(280)
  const patternId = useId().replace(/:/g, '')
  useLayoutEffect(() => {
    const el = wrap.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(200, Math.floor(entry.contentRect.width)))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const env = useMemo(() => computeEnvelope(cue), [cue])
  const inner = width - 2 * PAD
  const live = useMemo(() => layoutEnvelope(env, inner, { headroom: env.liveMs === null ? 0.04 : 0.14, openShare: 0.3 }), [env, inner])
  // While dragging, the scale is frozen so the handle stays under the pointer.
  const [drag, setDrag] = useState<{ handle: EnvelopeHandle; layout: EnvelopeLayout } | null>(null)
  const L = drag ? rescaleTo(env, drag.layout, inner) : live
  const open = env.ending === 'open'
  const fileEnd = env.ending === 'file-end'

  const pts = envelopePoints(env, L, TOP, BOTTOM, 28)
  const area = `${pointsAttr(pts)} ${L.xEnd.toFixed(1)},${BOTTOM} 0,${BOTTOM}`

  const instances = useStatus((s) => instancesOf(s, cue.id), sameInstances)
  const inst = instances[instances.length - 1]
  const px = inst ? playheadX(L, env, inst.state, inst.elapsedMs) : null

  const onPointerDown = (handle: EnvelopeHandle) => (e: ReactPointerEvent) => {
    if (readOnly) return
    e.preventDefault()
    ;(e.currentTarget).setPointerCapture(e.pointerId)
    ;(e.currentTarget as SVGGElement).focus()
    setDrag({ handle, layout: live })
  }
  const onPointerMove = (e: ReactPointerEvent) => {
    if (!drag || !svg.current) return
    const rect = svg.current.getBoundingClientRect()
    const x = Math.max(0, Math.min(inner, e.clientX - rect.left - PAD))
    onTiming(dragHandle(cue, drag.handle, x, drag.layout, e.shiftKey ? 10 : 50), `env:${cue.id}:${drag.handle}`)
  }
  const endDrag = () => setDrag(null)
  useEffect(() => {
    if (!drag) return
    window.addEventListener('pointerup', endDrag)
    return () => window.removeEventListener('pointerup', endDrag)
  }, [drag])

  const handles: Array<{ h: EnvelopeHandle; x: number; y: number }> = [
    { h: 'prewait', x: L.xStart, y: BOTTOM },
    { h: 'fadein', x: L.xFull, y: TOP },
    // Open-ended cues have no fixed end, so their fade-out is dragged from its far end.
    open ? { h: 'fadeout', x: L.xEnd, y: BOTTOM } : { h: 'fadeout', x: L.xOutStart, y: TOP },
  ]
  // A file whose length is unknown ends with a cut: no fade-out corner to drag on the drawing.
  if (fileEnd) handles.pop()
  if (env.liveMs !== null) handles.push({ h: 'end', x: L.xEnd, y: BOTTOM })

  const onKey = (h: EnvelopeHandle) => (e: React.KeyboardEvent) => {
    if (readOnly) return
    const step = e.shiftKey ? 1000 : e.altKey ? 10 : 100
    let delta: number
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = step
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -step
    else return
    e.preventDefault()
    e.stopPropagation()
    // On a cue with an end, the fade-out grows to the left.
    if (h === 'fadeout' && !open) delta = -delta
    onTiming(nudgeHandle(cue, h, delta), `env:${cue.id}:${h}`)
  }

  const bands = [
    { key: 'wait', x0: 0, x1: L.xStart, label: env.preWaitMs > 0 ? `Wait ${formatMs(env.preWaitMs)}` : '' },
    { key: 'in', x0: L.xStart, x1: L.xFull, label: env.fadeInMs > 0 ? `In ${formatMs(env.fadeInMs)}` : '' },
    {
      key: 'hold',
      x0: L.xFull,
      x1: L.xOutStart,
      label: env.holdMs === null ? (fileEnd ? 'Until the file ends, then cut' : 'Until it is ended') : env.holdMs > 0 ? `Full ${formatMs(env.holdMs)}` : '',
    },
    { key: 'out', x0: L.xOutStart, x1: L.xEnd, label: env.fadeOutMs > 0 ? `Out ${formatMs(env.fadeOutMs)}` : '' },
  ]

  return (
    <div className={`env-editor t-${cue.type}`} ref={wrap}>
      <svg
        ref={svg}
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        className={drag ? 'dragging' : ''}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        role="group"
        aria-label="Envelope: drag the corners or use the arrow keys on them"
        data-testid="envelope-editor"
      >
        <defs>
          <pattern id={`hatch-${patternId}`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" className="hatch" />
          </pattern>
        </defs>
        <g transform={`translate(${PAD} 0)`}>
        <line x1={-PAD} x2={inner + PAD} y1={TOP} y2={TOP} className="grid" />
        <line x1={-PAD} x2={inner + PAD} y1={BOTTOM} y2={BOTTOM} className="axis" />
        {L.xStart > 0 && <rect x="0" y={TOP} width={L.xStart} height={BOTTOM - TOP} fill={`url(#hatch-${patternId})`} className="wait-band" />}
        <polygon points={area} className="area" />
        <polyline points={pointsAttr(pts)} className="stroke" />
        {open && (
          <g className="open-mark" aria-hidden="true">
            <path d={`M${L.xFull + L.openPx * 0.44} ${TOP - 7} l-6 14 M${L.xFull + L.openPx * 0.56} ${TOP - 7} l-6 14`} />
          </g>
        )}
        {bands.map(
          (b) =>
            b.label !== '' &&
            b.x1 - b.x0 > 28 && (
              <text key={b.key} x={(b.x0 + b.x1) / 2} y={BOTTOM + 18} className={`band-label ${b.key}`} textAnchor="middle">
                {b.label}
              </text>
            ),
        )}
        {bands.map((b) => b.label !== '' && b.x1 - b.x0 <= 28 && b.x1 - b.x0 > 0 && <title key={`t-${b.key}`}>{b.label}</title>)}
        {px !== null && <line x1={px} x2={px} y1={TOP - 10} y2={BOTTOM + 4} className="playhead" data-testid="envelope-playhead" />}
        {!readOnly &&
          handles.map(({ h, x, y }) => {
            const v = handleValue(cue, h)
            return (
              <g
                key={h}
                className={`handle h-${h} ${drag?.handle === h ? 'active' : ''}`}
                transform={`translate(${x.toFixed(1)} ${y})`}
                tabIndex={0}
                role="slider"
                aria-label={HANDLE_LABEL[h]}
                aria-valuemin={0}
                aria-valuenow={Math.round(v)}
                aria-valuetext={formatMs(v)}
                data-testid={`env-handle-${h}`}
                onPointerDown={onPointerDown(h)}
                onKeyDown={onKey(h)}
              >
                <rect x="-11" y="-11" width="22" height="22" className="hit" />
                <circle r="6" />
              </g>
            )
          })}
        </g>
      </svg>
      {env.scaled && <p className="note warn">The fades are longer than the cue, so they are shortened to fit.</p>}
    </div>
  )
}

/** Keep the frozen drag scale but recompute positions for the current values. */
function rescaleTo(env: ReturnType<typeof computeEnvelope>, frozen: EnvelopeLayout, width: number): EnvelopeLayout {
  const k = frozen.pxPerMs
  const xStart = env.preWaitMs * k
  const xFull = xStart + env.fadeInMs * k
  if (env.liveMs === null) {
    const xOutStart = xFull + frozen.openPx
    const xEnd = env.ending === 'file-end' ? xOutStart : xOutStart + env.fadeOutMs * k
    return { width, pxPerMs: k, xStart, xFull, xOutStart, xEnd, openPx: frozen.openPx }
  }
  const xEnd = xStart + env.liveMs * k
  return { width, pxPerMs: k, xStart, xFull, xOutStart: xEnd - env.fadeOutMs * k, xEnd, openPx: 0 }
}
