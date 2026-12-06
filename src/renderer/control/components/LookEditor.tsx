// The look of a light cue: which fixtures it sets, and to what. Fixtures not in the look keep
// whatever they were doing (lighting tracks), so the "in this look" toggle matters.

import { cctToRgb, WHITE } from '../../../shared/color'
import { findProfile, hasColourChannels } from '../../../shared/fixtures'
import { own } from '../../../shared/own'
import { type Fixture, type LightCue, type LookEntry, type Rgb, type Show } from '../../../shared/schema'
import * as E from '../model/edits'
import { formatPercent } from '../model/format'
import { useController, useSession } from '../state/hooks'
import { NumberField } from './fields'
import { FireButton } from './FireButton'
import { colourCaps, colourModeOf, colourModes, withCct, withColourMode, type ColourMode } from '../model/lighting'
import { Section } from './Section'

export function rgbToHex({ r, g, b }: Rgb): string {
  const h = (v: number) =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${h(r)}${h(g)}${h(b)}`
}

export function hexToRgb(hex: string): Rgb {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!m) return { ...WHITE }
  return { r: parseInt(m[1] as string, 16) / 255, g: parseInt(m[2] as string, 16) / 255, b: parseInt(m[3] as string, 16) / 255 }
}

/** The colour an entry shows, for swatches (intensity applied). */
export function entrySwatch(entry: { intensity: number; color: Rgb | null; cctK: number | null }): string {
  const base = entry.cctK !== null ? cctToRgb(entry.cctK) : (entry.color ?? WHITE)
  const k = Math.max(0.06, entry.intensity)
  return rgbToHex({ r: base.r * k, g: base.g * k, b: base.b * k })
}

export function fixtureKind(show: Pick<Show, 'lighting'>, f: Fixture): { label: string; colour: boolean } {
  if (f.kind === 'ble') return { label: 'Bluetooth', colour: true }
  const p = findProfile(show, f.profileId)
  return { label: `${p?.name ?? 'Unknown profile'} @ ${f.address}`, colour: p ? hasColourChannels(p) : false }
}

function FixtureRow({ cue, fixture, show }: { cue: LightCue; fixture: Fixture; show: Show }) {
  const c = useController()
  const entry = own(cue.look, fixture.id)
  const kind = fixtureKind(show, fixture)
  const setEntry = (next: LookEntry | null, key?: string) =>
    c.change(
      (s) =>
        E.updateCue(s, cue.id, (q) => {
          if (q.type !== 'light') return q
          const look = { ...q.look }
          if (next === null) delete look[fixture.id]
          else look[fixture.id] = next
          return { ...q, look }
        }),
      key,
    )
  const inLook = entry !== undefined
  const e: LookEntry = entry ?? { intensity: 1, color: null, cctK: null }
  const caps = colourCaps(show, fixture)
  const modes = colourModes(caps)
  const mode = colourModeOf(e)
  return (
    <li className={`look-row ${inLook ? 'in' : 'out'}`} data-testid="look-row" data-fixture-id={fixture.id}>
      <label className="look-in">
        <input type="checkbox" checked={inLook} onChange={(ev) => setEntry(ev.target.checked ? e : null)} data-testid="look-in" />
        <span className="swatch-dot" style={{ background: inLook ? entrySwatch(e) : 'transparent' }} aria-hidden="true" />
        <span className="fx-name">{fixture.name || 'Untitled fixture'}</span>
        <span className="fx-kind muted">{kind.label}</span>
      </label>
      {inLook ? (
        <div className="look-controls">
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(e.intensity * 100)}
            aria-label={`${fixture.name} intensity`}
            aria-valuetext={formatPercent(e.intensity)}
            data-testid="look-intensity"
            onChange={(ev) => setEntry({ ...e, intensity: Number(ev.target.value) / 100 }, `look:${cue.id}:${fixture.id}:i`)}
          />
          <span className="look-pct">{formatPercent(e.intensity)}</span>
          {modes.length > 1 ? (
            <>
              <select
                className="field"
                aria-label={`${fixture.name} colour mode`}
                data-testid="look-colour-mode"
                value={mode}
                onChange={(ev) => setEntry(withColourMode(e, ev.target.value as ColourMode, caps))}
              >
                {modes.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
              {mode === 'colour' && (
                <input
                  type="color"
                  className="color-input"
                  aria-label={`${fixture.name} colour`}
                  value={rgbToHex(e.color ?? WHITE)}
                  onChange={(ev) => setEntry({ ...e, color: hexToRgb(ev.target.value) }, `look:${cue.id}:${fixture.id}:c`)}
                />
              )}
              {mode === 'temperature' && caps.cct && (
                <span className="kelvin">
                  <input
                    type="range"
                    min={caps.cct.min}
                    max={caps.cct.max}
                    step={50}
                    value={Math.min(caps.cct.max, Math.max(caps.cct.min, e.cctK ?? 3200))}
                    aria-label={`${fixture.name} white temperature`}
                    aria-valuetext={`${e.cctK ?? ''} K`}
                    data-testid="look-kelvin-slider"
                    onChange={(ev) => setEntry(withCct(e, Number(ev.target.value), caps), `look:${cue.id}:${fixture.id}:k`)}
                  />
                  <NumberField label="K" value={e.cctK} min={caps.cct.min} max={caps.cct.max} width={70} testId="look-kelvin" onCommit={(k) => setEntry(withCct(e, k, caps))} />
                </span>
              )}
            </>
          ) : (
            <span className="muted small">Intensity only</span>
          )}
          {mode === 'temperature' && caps.cct && (
            <span className="note kelvin-note" data-testid="look-kelvin-range">
              {caps.cct.min}–{caps.cct.max} K. {caps.cctNote}
              {e.cctK !== null && (e.cctK < caps.cct.min || e.cctK > caps.cct.max) ? ` ${e.cctK} K is outside it and is shown at the nearest end.` : ''}
            </span>
          )}
          {e.cctK !== null && e.color !== null && (
            <span className="note warn" data-testid="look-hidden-colour">
              A colour is also stored, but the white temperature overrides it.{' '}
              <button type="button" className="link" onClick={() => setEntry({ ...e, color: null })}>
                Remove the hidden colour
              </button>
            </span>
          )}
          {modes.length === 1 && (e.color !== null || e.cctK !== null) && <span className="note">This light shows intensity only; the stored colour is ignored.</span>}
        </div>
      ) : (
        <div className="look-controls muted small">Not in this look: keeps whatever it had</div>
      )}
    </li>
  )
}

export function LookEditor({ cue }: { cue: LightCue }) {
  const c = useController()
  const show = useSession((s) => s.show)
  const fixtures = show.lighting.fixtures
  const known = new Set(fixtures.map((f) => f.id))
  const dangling = Object.keys(cue.look).filter((id) => !known.has(id))
  const setLook = (look: Record<string, LookEntry>) => c.change((s) => E.updateCue(s, cue.id, (q) => (q.type === 'light' ? ({ ...q, look }) : q)))
  const count = Object.keys(cue.look).length
  return (
    <Section title="Look" testId="look-section">
      <p className="note tracking">
        Lights not in this look keep whatever they had: looks track. Tick a light to set it here, including to zero.
      </p>
      <div className="look-actions">
        <FireButton cueId={cue.id} className="primary-soft" testId="look-try" title="Fire this look and its followers once">
          Fire look + followers
        </FireButton>
        <button
          type="button"
          onClick={() => setLook(Object.fromEntries(fixtures.map((f) => [f.id, { intensity: 0, color: null, cctK: null }])))}
          disabled={fixtures.length === 0}
          data-testid="look-zero"
          title="Put every light in the look at zero: a blackout look"
        >
          All lights to zero
        </button>
        <button type="button" className="danger-text" onClick={() => setLook({})} disabled={count === 0}>
          Clear look
        </button>
        <span className="muted">
          {count} of {fixtures.length} in look
        </span>
      </div>
      {fixtures.length === 0 ? (
        <p className="empty">
          No lights are patched yet.{' '}
          <button type="button" className="link" onClick={() => c.openDialog('setup', 'fixtures')}>
            Add fixtures in Setup
          </button>
        </p>
      ) : (
        <ul className="look-list">
          {fixtures.map((f) => (
            <FixtureRow key={f.id} cue={cue} fixture={f} show={show} />
          ))}
        </ul>
      )}
      {dangling.length > 0 && (
        <div className="note warn">
          This look sets {dangling.length} fixture{dangling.length === 1 ? '' : 's'} that no longer exist.{' '}
          <button
            type="button"
            className="link"
            onClick={() => setLook(Object.fromEntries(Object.entries(cue.look).filter(([id]) => known.has(id))))}
          >
            Remove them
          </button>
        </div>
      )}
    </Section>
  )
}
