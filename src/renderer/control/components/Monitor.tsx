// Live lighting monitor: a swatch per fixture with its current colour and level, and the 512
// channels of every DMX output. Subscribes to `lighting.frame` only while open.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FixtureState } from '../../../shared/engine'
import { cctToRgb } from '../../../shared/color'
import { own } from '../../../shared/own'
import { DMX_UNIVERSE_SIZE } from '../../../shared/schema'
import { formatPercent } from '../model/format'
import { describeHealth } from '../model/lighting'
import { useLightingFrame } from '../state/frames'
import { useController, useSession } from '../state/hooks'
import { Dialog } from './Dialog'
import { rgbToHex } from './LookEditor'

function stateColor(s: FixtureState): string {
  const base = s.cctK !== null ? cctToRgb(s.cctK) : { r: s.r, g: s.g, b: s.b }
  const k = s.intensity
  return rgbToHex({ r: base.r * k, g: base.g * k, b: base.b * k })
}

const COLS = 32

const BLE_WORDS = { disconnected: 'Bluetooth: not connected', connecting: 'Bluetooth: connecting…', connected: 'Bluetooth: connected', error: 'Bluetooth: problem' } as const

function ChannelGrid({ values, name }: { values: Uint8Array | undefined; name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    const el = canvas.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => e && setW(Math.floor(e.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => {
    const el = canvas.current
    const ctx = el?.getContext('2d')
    if (!el || !ctx || w === 0) return
    const dpr = window.devicePixelRatio || 1
    const cell = w / COLS
    const rows = DMX_UNIVERSE_SIZE / COLS
    el.width = Math.round(w * dpr)
    el.height = Math.round(cell * rows * dpr)
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, w, cell * rows)
    ctx.font = `600 ${Math.max(10, Math.floor(cell * 0.42))}px system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    for (let i = 0; i < DMX_UNIVERSE_SIZE; i++) {
      const v = values?.[i] ?? 0
      const x = (i % COLS) * cell
      const y = Math.floor(i / COLS) * cell
      ctx.fillStyle = '#1b2330'
      ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2)
      if (v > 0) {
        ctx.fillStyle = `rgba(255, 204, 120, ${0.15 + (v / 255) * 0.85})`
        const h = (cell - 2) * (v / 255)
        ctx.fillRect(x + 1, y + cell - 1 - h, cell - 2, h)
        // Numbers only where they fit; the bar height and the hover readout carry the value otherwise.
        if (cell >= 24) {
          ctx.fillStyle = v > 140 ? '#10151c' : '#e6ecf2'
          ctx.fillText(String(v), x + cell / 2, y + cell / 2)
        }
      }
    }
  }, [values, w])
  const [hover, setHover] = useState<number | null>(null)
  const readout = hover === null ? 'Point at a channel to read its value.' : `Channel ${hover + 1}: ${values?.[hover] ?? 0}`
  return (
    <>
      <canvas
        ref={canvas}
        className="channel-grid"
        role="img"
        aria-label={`${name}: channel levels`}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const cell = r.width / COLS
          const i = Math.floor((e.clientY - r.top) / cell) * COLS + Math.floor((e.clientX - r.left) / cell)
          setHover(i >= 0 && i < DMX_UNIVERSE_SIZE ? i : null)
        }}
        onMouseLeave={() => setHover(null)}
      />
      <span className="muted small grid-readout">{readout}</span>
    </>
  )
}

export function LightMonitor() {
  const c = useController()
  const fixtures = useSession((s) => s.show.lighting.fixtures)
  const outputs = useSession((s) => s.show.lighting.outputs)
  const { frame, error } = useLightingFrame(c.frames)
  return (
    <Dialog title="Light monitor" modal={false} onClose={() => c.closeDialog()} className="monitor" testId="monitor">
      {error !== null && (
        <p className="note" data-testid="monitor-unavailable">
          {error}
        </p>
      )}
      {error === null && frame === null && <p className="note">Waiting for the first frame…</p>}
      <h3>Fixtures</h3>
      <ul className="fixture-swatches">
        {fixtures.map((f) => {
          const s = frame ? own(frame.fixtures, f.id) : undefined
          const link = f.kind === 'ble' && frame ? own(frame.ble, f.id) : undefined
          return (
            <li key={f.id} data-testid="monitor-fixture" data-fixture-id={f.id} data-intensity={s ? s.intensity.toFixed(3) : ''}>
              <span className="big-swatch" style={{ background: s ? stateColor(s) : '#000' }} aria-hidden="true" />
              <span className="fx-name">{f.name}</span>
              <span className="muted">{s ? `${formatPercent(s.intensity)}${s.cctK !== null ? `, ${Math.round(s.cctK)} K` : ''}` : '—'}</span>
              {f.kind === 'ble' && (
                <span className={`ble-link ${link?.connection ?? 'disconnected'}`} data-testid="monitor-ble" title={link?.message ?? undefined}>
                  {BLE_WORDS[link?.connection ?? 'disconnected']}
                  {link?.message ? `: ${link.message}` : ''}
                </span>
              )}
            </li>
          )
        })}
      </ul>
      {fixtures.length === 0 && <p className="empty">No fixtures patched.</p>}
      {outputs.map((o) => {
        const health = describeHealth(frame?.outputs[o.id], o.kind)
        return (
          <section key={o.id} className={`universe ${o.enabled ? '' : 'not-sent'}`} data-testid="monitor-output" data-enabled={o.enabled}>
            <h3>
              {o.name || o.kind}{' '}
              <span className={`health ${health.tone}`} data-testid="monitor-health">
                {health.text}
              </span>
            </h3>
            {!o.enabled && (
              <p className="note" data-testid="monitor-not-sent">
                This output is switched off: these are the values it would send, but they are not being sent.
              </p>
            )}
            <ChannelGrid values={frame?.universes[o.id]} name={o.name} />
          </section>
        )
      })}
    </Dialog>
  )
}
