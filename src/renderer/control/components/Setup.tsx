// Setup: lighting outputs, fixtures, custom profiles, video outputs and show settings. Every change
// is an ordinary undoable edit of the show.

import { useCallback, useEffect, useState } from 'react'
import { BUILT_IN_PROFILES } from '../../../shared/fixtures'
import type { DisplayInfo, SerialPortInfo } from '../../../shared/ipc'
import {
  ARTNET_MAX_UNIVERSE,
  DMX_UNIVERSE_SIZE,
  SACN_MAX_UNIVERSE,
  SACN_MIN_UNIVERSE,
  type ChannelRole,
  type DmxOutput,
  type Fixture,
  type FixtureProfile,
  type Show,
  type VideoOutput,
} from '../../../shared/schema'
import * as E from '../model/edits'
import { DMX_KIND_LABEL, dmxOutputOfKind, footprint, newBleFixture, newDmxFixture, newProfile, overlaps, type DmxKind } from '../model/setup'
import { useLightingFrame } from '../state/frames'
import { useController, useSession, useUi } from '../state/hooks'
import type { SetupTab } from '../state/ui'
import { BleFixtureSlot } from '../slots'
import { Dialog } from './Dialog'
import { DraftInput, NumberField, Select, TimeField, Toggle } from './fields'
import { AudioDeviceSelect } from './MediaFields'

const TABS: Array<{ id: SetupTab; label: string }> = [
  { id: 'outputs', label: 'Lighting outputs' },
  { id: 'fixtures', label: 'Fixtures' },
  { id: 'profiles', label: 'Fixture profiles' },
  { id: 'video', label: 'Video outputs' },
  { id: 'show', label: 'Show settings' },
]

function errText(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err)
  return m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function useChange() {
  const c = useController()
  return (fn: (s: Show) => Show, key?: string) => c.change(fn, key)
}

function NameField({ value, onCommit, label = 'Name', testId }: { value: string; onCommit: (v: string) => void; label?: string; testId?: string }) {
  return (
    <div className="labelled">
      <label>
        {label}
        <DraftInput value={value} testId={testId} onCommit={(t) => onCommit(t.trim())} />
      </label>
    </div>
  )
}

// ---------- lighting outputs ----------

function SerialPortPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const c = useController()
  const [ports, setPorts] = useState<SerialPortInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(() => {
    c.api.invoke('system.serialPorts').then(
      (list) => {
        setPorts(list)
        setError(null)
      },
      (err: unknown) => {
        setPorts([])
        setError(`Serial ports cannot be listed yet (${errText(err)}). They arrive with the lighting update; you can type the port name meanwhile.`)
      },
    )
  }, [c])
  const refresh = load
  useEffect(load, [load])
  return (
    <div className="serial-picker">
      <div className="pair">
        <Select<string>
          label="USB port"
          value={ports?.some((p) => p.path === value) ? value : ''}
          options={(ports ?? []).map((p) => ({ value: p.path, label: [p.path, p.manufacturer].filter(Boolean).join(' – ') }))}
          onChange={onChange}
        />
        <button type="button" onClick={refresh}>
          Refresh
        </button>
      </div>
      <NameField label="Port name" value={value} onCommit={onChange} />
      {ports?.length === 0 && error === null && <p className="note">No serial ports found. Plug the interface in and press Refresh.</p>}
      {error !== null && <p className="note">{error}</p>}
    </div>
  )
}

function OutputEditor({ output, health }: { output: DmxOutput; health: { ok: boolean; error: string | null } | undefined }) {
  const c = useController()
  const change = useChange()
  const [test, setTest] = useState<string | null>(null)
  const set = (fn: (o: DmxOutput) => DmxOutput, key?: string) => change((s) => ({ ...s, lighting: { ...s.lighting, outputs: E.updateList(s.lighting.outputs, output.id, fn) } }), key)
  const used = c.session.show.lighting.fixtures.filter((f) => f.kind === 'dmx' && f.outputId === output.id).length
  return (
    <li className="setup-item" data-testid="dmx-output">
      <div className="setup-item-head">
        <NameField value={output.name} onCommit={(name) => set((o) => ({ ...o, name }))} />
        <Select<DmxKind>
          label="Kind"
          value={output.kind}
          options={(Object.keys(DMX_KIND_LABEL) as DmxKind[]).map((k) => ({ value: k, label: DMX_KIND_LABEL[k] }))}
          onChange={(kind) => set((o) => (o.kind === kind ? o : dmxOutputOfKind(kind, o)))}
        />
      </div>
      <div className="setup-fields">
        {output.kind === 'artnet' && (
          <>
            <NameField label="Send to (IP or broadcast)" value={output.host} onCommit={(host) => host && set((o) => ({ ...o, host }) as DmxOutput)} />
            <NumberField label="Universe (port-address)" value={output.universe} min={0} max={ARTNET_MAX_UNIVERSE} width={90} onCommit={(universe) => set((o) => ({ ...o, universe: Math.round(universe) }) as DmxOutput)} />
          </>
        )}
        {output.kind === 'sacn' && (
          <>
            <NumberField label="Universe" value={output.universe} min={SACN_MIN_UNIVERSE} max={SACN_MAX_UNIVERSE} width={90} onCommit={(universe) => set((o) => ({ ...o, universe: Math.round(universe) }) as DmxOutput)} />
            <div className="labelled">
              <label>
                Send to
                <DraftInput value={output.host ?? ''} placeholder="Multicast (leave empty)" onCommit={(t) => set((o) => ({ ...o, host: t.trim() === '' ? null : t.trim() }) as DmxOutput)} />
              </label>
            </div>
            <NumberField label="Priority" value={output.priority} min={0} max={200} width={70} onCommit={(priority) => set((o) => ({ ...o, priority: Math.round(priority) }) as DmxOutput)} />
          </>
        )}
        {output.kind === 'enttec-pro' && <SerialPortPicker value={output.portPath} onChange={(portPath) => portPath && set((o) => ({ ...o, portPath }) as DmxOutput)} />}
      </div>
      <div className="setup-item-foot">
        <span className={`health ${health ? (health.ok ? 'ok' : 'bad') : 'unknown'}`} data-testid="output-health">
          {health ? (health.ok ? 'Sending' : `Problem: ${health.error ?? 'not sending'}`) : 'No live status'}
        </span>
        <span className="muted">
          {used} fixture{used === 1 ? '' : 's'}
        </span>
        <button
          type="button"
          onClick={() => {
            setTest('Testing…')
            void c.session
              .flush()
              .then(() => c.api.invoke('lighting.testOutput', { outputId: output.id }))
              .then(
                (r) => setTest(r.ok ? 'Test sent' : `Test failed: ${r.error}`),
                (err: unknown) => setTest(`Cannot test yet: ${errText(err)}`),
              )
          }}
          data-testid="test-output"
        >
          Test
        </button>
        {test !== null && (
          <span className="muted" role="status">
            {test}
          </span>
        )}
        <button
          type="button"
          className="danger-text"
          onClick={() => change((s) => ({ ...s, lighting: { ...s.lighting, outputs: s.lighting.outputs.filter((o) => o.id !== output.id) } }))}
        >
          Remove
        </button>
      </div>
    </li>
  )
}

function OutputsTab() {
  const c = useController()
  const outputs = useSession((s) => s.show.lighting.outputs)
  const change = useChange()
  const { frame, error } = useLightingFrame(c.frames)
  const add = (kind: DmxKind) => change((s) => ({ ...s, lighting: { ...s.lighting, outputs: [...s.lighting.outputs, dmxOutputOfKind(kind)] } }))
  return (
    <div>
      <p className="note">One output sends one DMX universe. Fixtures are patched to an output in the Fixtures tab.</p>
      {error !== null && <p className="note">{error}</p>}
      <ul className="setup-list">
        {outputs.map((o) => (
          <OutputEditor key={o.id} output={o} health={frame?.outputs[o.id]} />
        ))}
      </ul>
      {outputs.length === 0 && <p className="empty">No lighting outputs yet. Add the interface your lights are connected to.</p>}
      <div className="add-row">
        <button type="button" onClick={() => add('artnet')} data-testid="add-artnet">
          + Art-Net
        </button>
        <button type="button" onClick={() => add('sacn')} data-testid="add-sacn">
          + sACN
        </button>
        <button type="button" onClick={() => add('enttec-pro')} data-testid="add-enttec">
          + Enttec USB
        </button>
      </div>
    </div>
  )
}

// ---------- fixtures ----------

function FixtureEditor({ fixture, show, clashes }: { fixture: Fixture; show: Show; clashes: Fixture[] }) {
  const c = useController()
  const change = useChange()
  const set = (fn: (f: Fixture) => Fixture) => change((s) => ({ ...s, lighting: { ...s.lighting, fixtures: E.updateList(s.lighting.fixtures, fixture.id, fn) } }))
  const fp = footprint(show, fixture)
  const profiles = [...BUILT_IN_PROFILES, ...show.lighting.customProfiles]
  return (
    <li className="setup-item fixture-item" data-testid="fixture" data-fixture-id={fixture.id}>
      <div className="fixture-line">
        <NameField value={fixture.name} onCommit={(name) => set((f) => ({ ...f, name }))} testId="fixture-name" />
        {fixture.kind === 'dmx' ? (
          <>
            <Select<string>
              label="Output"
              value={show.lighting.outputs.some((o) => o.id === fixture.outputId) ? fixture.outputId : ''}
              options={show.lighting.outputs.map((o) => ({ value: o.id, label: o.name || DMX_KIND_LABEL[o.kind] }))}
              onChange={(outputId) => set((f) => ({ ...f, outputId }) as Fixture)}
            />
            <NumberField label="Address" value={fixture.address} min={1} max={DMX_UNIVERSE_SIZE} width={62} testId="fixture-address" onCommit={(address) => set((f) => ({ ...f, address: Math.round(address) }) as Fixture)} />
            <Select<string>
              label="Profile"
              value={profiles.some((p) => p.id === fixture.profileId) ? fixture.profileId : ''}
              options={profiles.map((p) => ({ value: p.id, label: `${p.name} (${p.channels.length} ch)` }))}
              onChange={(profileId) => set((f) => ({ ...f, profileId }) as Fixture)}
            />
            <span className="footprint muted">{fp ? (fp.first === fp.last ? `Ch ${fp.first}` : `Ch ${fp.first}–${fp.last}`) : 'Unknown profile'}</span>
          </>
        ) : (
          <span className="kind-tag">Bluetooth</span>
        )}
        <span className="fixture-buttons">
          <button
            type="button"
            onClick={() =>
              void c.session
                .flush()
                .then(() => c.api.invoke('lighting.identify', { fixtureId: fixture.id }))
                .catch((err: unknown) => c.error(`Cannot identify yet: ${errText(err)}`))
            }
          >
            Identify
          </button>
          <button
            type="button"
            className="danger-text icon-btn"
            aria-label={`Remove ${fixture.name}`}
            title="Remove"
            onClick={() => change((s) => ({ ...s, lighting: { ...s.lighting, fixtures: s.lighting.fixtures.filter((f) => f.id !== fixture.id) } }))}
          >
            ×
          </button>
        </span>
      </div>
      {fixture.kind === 'ble' && <BleFixtureSlot fixtureId={fixture.id} />}
      {clashes.length > 0 && (
        <p className="note warn" data-testid="overlap-warning">
          Shares channels with {clashes.map((f) => `“${f.name}”`).join(', ')}. That is fine if they should move together; otherwise change the address.
        </p>
      )}
      {fp && fp.last > DMX_UNIVERSE_SIZE && <p className="note warn">Runs past channel {DMX_UNIVERSE_SIZE}.</p>}
    </li>
  )
}

function FixturesTab() {
  const show = useSession((s) => s.show)
  const change = useChange()
  const clashes = overlaps(show)
  const add = (f: Fixture) => change((s) => ({ ...s, lighting: { ...s.lighting, fixtures: [...s.lighting.fixtures, f] } }))
  return (
    <div>
      <p className="note">Every fixture here appears in each light cue’s look.</p>
      <ul className="setup-list">
        {show.lighting.fixtures.map((f) => (
          <FixtureEditor key={f.id} fixture={f} show={show} clashes={clashes.get(f.id) ?? []} />
        ))}
      </ul>
      {show.lighting.fixtures.length === 0 && <p className="empty">No fixtures yet.</p>}
      <div className="add-row">
        <button type="button" onClick={() => add(newDmxFixture(show))} data-testid="add-dmx-fixture">
          + DMX fixture
        </button>
        <button type="button" onClick={() => add(newBleFixture(show))} data-testid="add-ble-fixture">
          + Bluetooth light
        </button>
      </div>
    </div>
  )
}

// ---------- profiles ----------

const ROLE_LABEL: Record<Exclude<ChannelRole, { fixed: number }>, string> = {
  intensity: 'Intensity',
  red: 'Red',
  green: 'Green',
  blue: 'Blue',
  white: 'White',
  amber: 'Amber',
  cct: 'Colour temperature',
}

function ProfileEditor({ profile }: { profile: FixtureProfile }) {
  const change = useChange()
  const set = (fn: (p: FixtureProfile) => FixtureProfile) => change((s) => ({ ...s, lighting: { ...s.lighting, customProfiles: E.updateList(s.lighting.customProfiles, profile.id, fn) } }))
  const setChannel = (i: number, role: ChannelRole) => set((p) => ({ ...p, channels: p.channels.map((c, k) => (k === i ? role : c)) }))
  return (
    <li className="setup-item">
      <div className="setup-item-head">
        <NameField value={profile.name} onCommit={(name) => set((p) => ({ ...p, name }))} />
      </div>
      <ol className="channels">
        {profile.channels.map((ch, i) => {
          const value = typeof ch === 'string' ? ch : 'fixed'
          return (
            <li key={i}>
              <span className="muted">Ch {i + 1}</span>
              <select className="field" aria-label={`Channel ${i + 1}`} value={value} onChange={(e) => setChannel(i, e.target.value === 'fixed' ? { fixed: 0 } : (e.target.value as ChannelRole))}>
                {Object.entries(ROLE_LABEL).map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
                <option value="fixed">Fixed value</option>
              </select>
              {typeof ch !== 'string' && <NumberField label="Value" value={ch.fixed} min={0} max={255} width={60} onCommit={(v) => setChannel(i, { fixed: Math.round(v) })} />}
              <button type="button" className="icon-btn" aria-label={`Remove channel ${i + 1}`} disabled={profile.channels.length === 1} onClick={() => set((p) => ({ ...p, channels: p.channels.filter((_, k) => k !== i) }))}>
                ×
              </button>
            </li>
          )
        })}
      </ol>
      <div className="setup-item-foot">
        <button type="button" onClick={() => set((p) => ({ ...p, channels: [...p.channels, 'intensity'] }))} disabled={profile.channels.length >= DMX_UNIVERSE_SIZE}>
          + Channel
        </button>
        <button type="button" className="danger-text" onClick={() => change((s) => ({ ...s, lighting: { ...s.lighting, customProfiles: s.lighting.customProfiles.filter((p) => p.id !== profile.id) } }))}>
          Remove profile
        </button>
      </div>
    </li>
  )
}

function ProfilesTab() {
  const profiles = useSession((s) => s.show.lighting.customProfiles)
  const change = useChange()
  return (
    <div>
      <p className="note">
        Built in: {BUILT_IN_PROFILES.map((p) => p.name).join(', ')}. Add your own for fixtures with a different channel layout. A profile without an intensity channel dims through its colour channels.
      </p>
      <ul className="setup-list">
        {profiles.map((p) => (
          <ProfileEditor key={p.id} profile={p} />
        ))}
      </ul>
      <div className="add-row">
        <button type="button" onClick={() => change((s) => ({ ...s, lighting: { ...s.lighting, customProfiles: [...s.lighting.customProfiles, newProfile()] } }))}>
          + Custom profile
        </button>
      </div>
    </div>
  )
}

// ---------- video outputs ----------

function VideoTab() {
  const c = useController()
  const outputs = useSession((s) => s.show.videoOutputs)
  const change = useChange()
  const [displays, setDisplays] = useState<DisplayInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    c.api.invoke('system.displays').then(setDisplays, (err: unknown) => {
      setDisplays([])
      setError(errText(err))
    })
  }, [c])
  const set = (id: string, fn: (o: VideoOutput) => VideoOutput) => change((s) => ({ ...s, videoOutputs: E.updateList(s.videoOutputs, id, fn) }))
  return (
    <div>
      <p className="note">Each output is a screen or projector. Video cues pick one of these.</p>
      {error !== null && <p className="note">Displays cannot be listed: {error}</p>}
      <ul className="setup-list">
        {outputs.map((o) => (
          <li key={o.id} className="setup-item" data-testid="video-output-item">
            <div className="setup-item-head">
              <NameField value={o.name} onCommit={(name) => set(o.id, (x) => ({ ...x, name }))} />
            </div>
            <div className="setup-fields">
              <Select<string>
                label="Display"
                value={o.displayId === null ? 'window' : String(o.displayId)}
                options={[
                  { value: 'window', label: 'A window on the main screen (preview)' },
                  ...(displays ?? []).map((d) => ({ value: String(d.id), label: `${d.label} – ${d.bounds.width}×${d.bounds.height}${d.primary ? ' (main)' : ''}` })),
                  ...(o.displayId !== null && !(displays ?? []).some((d) => d.id === o.displayId) ? [{ value: String(o.displayId), label: 'A display that is not connected' }] : []),
                ]}
                onChange={(v) => set(o.id, (x) => ({ ...x, displayId: v === 'window' ? null : Number(v) }))}
              />
              <Toggle label="Fullscreen" checked={o.fullscreen} onChange={(fullscreen) => set(o.id, (x) => ({ ...x, fullscreen }))} />
            </div>
            <div className="setup-item-foot">
              <button type="button" className="danger-text" onClick={() => change((s) => ({ ...s, videoOutputs: s.videoOutputs.filter((x) => x.id !== o.id) }))}>
                Remove
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div className="add-row">
        <button type="button" onClick={() => change((s) => E.addVideoOutput(s))}>
          + Video output
        </button>
      </div>
    </div>
  )
}

// ---------- show settings ----------

function ShowTab() {
  const show = useSession((s) => s.show)
  const change = useChange()
  const settings = show.settings
  const setSettings = (patch: Partial<Show['settings']>) => change((s) => ({ ...s, settings: { ...s.settings, ...patch } }))
  return (
    <div className="setup-show">
      <NameField label="Show name" value={show.name} testId="show-name-input" onCommit={(name) => change((s) => ({ ...s, name }))} />
      <NumberField label="Ignore a second GO within (ms)" value={settings.goDebounceMs} min={0} max={5000} width={80} onCommit={(goDebounceMs) => setSettings({ goDebounceMs })} />
      <TimeField label="“Fade all out” takes" valueMs={settings.panicFadeMs} onCommit={(ms) => setSettings({ panicFadeMs: Math.min(60_000, ms ?? 0) })} />
      <AudioDeviceSelect label="Audio output for the show" defaultLabel="System default" value={settings.audioOutputDeviceId} onChange={(audioOutputDeviceId) => setSettings({ audioOutputDeviceId })} />
      <Toggle
        label="Move standby to the next scene after a scene’s last step"
        checked={settings.autoAdvanceScenes}
        onChange={(autoAdvanceScenes) => setSettings({ autoAdvanceScenes })}
      />
    </div>
  )
}

export function SetupDialog() {
  const c = useController()
  const tab = useUi((u) => u.setupTab)
  const show = useSession((s) => s.show)
  const problems = useSession((s) => s.problems.filter((p) => p.cueId === null))
  return (
    <Dialog title="Setup" onClose={() => c.closeDialog()} className="setup" testId="setup">
      <div className="setup-layout">
        <nav className="setup-tabs" role="tablist" aria-label="Setup sections" aria-orientation="vertical">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? 'on' : ''}
              data-testid={`setup-tab-${t.id}`}
              onClick={() => c.ui.set((u) => ({ ...u, setupTab: t.id }))}
            >
              {t.label}
              {t.id === 'fixtures' && <span className="muted"> {show.lighting.fixtures.length}</span>}
              {t.id === 'outputs' && <span className="muted"> {show.lighting.outputs.length}</span>}
            </button>
          ))}
        </nav>
        <div className="setup-panel" role="tabpanel">
          {problems.length > 0 && (
            <ul className="insp-problems">
              {problems.map((p, i) => (
                <li key={i} className={p.severity}>
                  {p.message}
                </li>
              ))}
            </ul>
          )}
          {tab === 'outputs' && <OutputsTab />}
          {tab === 'fixtures' && <FixturesTab />}
          {tab === 'profiles' && <ProfilesTab />}
          {tab === 'video' && <VideoTab />}
          {tab === 'show' && <ShowTab />}
        </div>
      </div>
    </Dialog>
  )
}

