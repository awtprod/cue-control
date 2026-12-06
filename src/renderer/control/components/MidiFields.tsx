// MIDI in the control window (DESIGN.md 4.7): what a MIDI cue sends and where, with Send / Send off
// for teaching lighting software the message ("Learn"); the show's MIDI output picker; and the
// MIDI output's status badge.

import { useState } from 'react'
import type { MidiStatus, MidiTestResult } from '../../../shared/ipc'
import { holdsNote, midiPortOf, noteName } from '../../../shared/midi'
import { MIDI_CHANNEL_MAX, MIDI_CHANNEL_MIN, type MidiCue, type MidiMessage, type MidiMessageKind, type Show } from '../../../shared/schema'
import * as E from '../model/edits'
import { midiPortOptions, midiPortView } from '../model/midi'
import { useController, useSession } from '../state/hooks'
import { useStore } from '../state/store'
import { NumberField, Select, Toggle } from './fields'
import { Section } from './Section'

const KIND_OPTIONS: ReadonlyArray<{ value: MidiMessageKind; label: string }> = [
  { value: 'note', label: 'Note (a button)' },
  { value: 'control-change', label: 'Control change (a fader or switch)' },
  { value: 'program-change', label: 'Program change' },
]

/** The same channel, with sensible values for the new kind. Note 0 on channel 1 is avoided on purpose. */
function withKind(m: MidiMessage, kind: MidiMessageKind): MidiMessage {
  if (m.kind === kind) return m
  switch (kind) {
    case 'note':
      return { kind, channel: m.channel, note: 1, velocity: 127 }
    case 'control-change':
      return { kind, channel: m.channel, controller: 1, value: 127 }
    case 'program-change':
      return { kind, channel: m.channel, program: 0 }
  }
}

const int = (v: number) => Math.round(v)

export function useMidiStatus(): MidiStatus | null {
  return useStore(useController().midi, (s) => s)
}

export function MidiStatusBadge({ port, testId = 'midi-status' }: { port: string | null; testId?: string }) {
  const view = midiPortView(useMidiStatus(), port)
  return (
    <span className={`health ${view.tone}`} data-testid={testId} data-state={view.state}>
      {view.text}
    </span>
  )
}

/** An output port picker: the connected ports, plus the current choice if it is not connected now. */
function PortSelect({ label, value, defaultLabel, onChange, testId }: { label: string; value: string | null; defaultLabel: string; onChange: (v: string | null) => void; testId: string }) {
  const status = useMidiStatus()
  const options = midiPortOptions(status, value)
  return (
    <Select<string>
      label={label}
      value={value ?? '__none'}
      testId={testId}
      options={[{ value: '__none', label: defaultLabel }, ...options.map((o) => ({ value: o.name, label: o.connected ? o.name : `${o.name} (not connected)` }))]}
      onChange={(v) => onChange(v === '__none' ? null : v)}
    />
  )
}

/** Setup > Show: the MIDI output MIDI cues use unless they name their own. */
export function MidiOutputSetting() {
  const c = useController()
  const show = useSession((s) => s.show)
  const [refreshing, setRefreshing] = useState(false)
  const value = show.settings.midiOutputName
  const setValue = (midiOutputName: string | null) => c.change((s) => ({ ...s, settings: { ...s.settings, midiOutputName } }))
  return (
    <div className="midi-setting" data-testid="midi-setting">
      <div className="midi-setting-row">
        <PortSelect label="MIDI output for the show" value={value} defaultLabel="None" onChange={setValue} testId="midi-output" />
        <button
          type="button"
          disabled={refreshing}
          data-testid="midi-refresh"
          onClick={() => {
            setRefreshing(true)
            void c.refreshMidi().finally(() => setRefreshing(false))
          }}
        >
          {refreshing ? 'Looking…' : 'Refresh'}
        </button>
      </div>
      <MidiStatusBadge port={value} testId="midi-setting-status" />
      <p className="note">
        MIDI cues send notes, control changes and program changes to this port. Use a USB MIDI interface, or a virtual loopback port (Windows MIDI Services loopback, loopMIDI) to reach lighting
        software on this computer.
      </p>
    </div>
  )
}

/** The file bar's MIDI badge: shown once the show uses MIDI at all. Opens Setup > Show. */
export function MidiIndicator() {
  const c = useController()
  const uses = useSession((s) => showUsesMidi(s.show))
  const port = useSession((s) => s.show.settings.midiOutputName)
  const status = useMidiStatus()
  if (!uses) return null
  const view = midiPortView(status, port)
  return (
    <button
      type="button"
      className={`midi-indicator health ${view.tone}`}
      data-testid="midi-indicator"
      data-state={view.state}
      title={`MIDI output: ${view.text}`}
      onClick={() => c.openDialog('setup', 'show')}
    >
      MIDI {view.state === 'connected' ? '●' : view.state === 'not-chosen' ? '○' : '!'}
    </button>
  )
}

function showUsesMidi(show: Show): boolean {
  return show.settings.midiOutputName !== null || show.scenes.some((s) => s.cues.some((q) => q.type === 'midi'))
}

/** The Inspector's section for a MIDI cue. */
export function MidiFields({ cue }: { cue: MidiCue }) {
  const c = useController()
  const show = useSession((s) => s.show)
  const [result, setResult] = useState<MidiTestResult | null>(null)
  const set = (fn: (q: MidiCue) => MidiCue) => c.change((s) => E.updateCue(s, cue.id, (q) => (q.type === 'midi' ? fn(q) : q)))
  const setMessage = (m: MidiMessage) => set((q) => ({ ...q, message: m }))
  const m = cue.message
  const port = midiPortOf(cue, show.settings)
  const send = (off: boolean) => {
    void c.testMidi(cue, off).then(setResult)
  }
  return (
    <Section title="MIDI" testId="midi-section">
      <div className="midi-grid">
        <Select<MidiMessageKind> label="Sends" value={m.kind} options={KIND_OPTIONS} testId="midi-kind" onChange={(kind) => setMessage(withKind(m, kind))} />
        <NumberField label="Channel" value={m.channel} min={MIDI_CHANNEL_MIN} max={MIDI_CHANNEL_MAX} width={56} testId="midi-channel" onCommit={(v) => setMessage({ ...m, channel: int(v) })} />
        {m.kind === 'note' && (
          <>
            <NumberField label={`Note (${noteName(m.note)})`} value={m.note} min={0} max={127} width={56} testId="midi-note" onCommit={(v) => setMessage({ ...m, note: int(v) })} />
            <NumberField label="Velocity" value={m.velocity} min={1} max={127} width={56} testId="midi-velocity" onCommit={(v) => setMessage({ ...m, velocity: int(v) })} />
          </>
        )}
        {m.kind === 'control-change' && (
          <>
            <NumberField label="Controller" value={m.controller} min={0} max={127} width={56} testId="midi-controller" onCommit={(v) => setMessage({ ...m, controller: int(v) })} />
            <NumberField label="Value" value={m.value} min={0} max={127} width={56} testId="midi-value" onCommit={(v) => setMessage({ ...m, value: int(v) })} />
          </>
        )}
        {m.kind === 'program-change' && <NumberField label="Program" value={m.program} min={0} max={127} width={56} testId="midi-program" onCommit={(v) => setMessage({ ...m, program: int(v) })} />}
      </div>
      {m.kind === 'note' && (
        <Toggle
          label="Turn the note off when the cue ends"
          checked={cue.offAtEnd}
          testId="midi-off-at-end"
          hint={holdsNote(cue) ? '(sends the same note with velocity 0)' : '(off: the cue sends the note once and finishes)'}
          onChange={(offAtEnd) => set((q) => ({ ...q, offAtEnd }))}
        />
      )}
      {m.kind === 'note' && m.channel === 1 && m.note === 0 && (
        <p className="note warn" data-testid="midi-note-zero">
          Some lighting software treats note 0 on channel 1 specially (in ShowXpress it is reported to toggle many buttons at once). Pick another note unless you mean it.
        </p>
      )}
      <PortSelect
        label="Output"
        value={cue.outputName}
        defaultLabel={show.settings.midiOutputName === null ? 'The show’s output (none chosen)' : `The show’s output (${show.settings.midiOutputName})`}
        testId="midi-cue-output"
        onChange={(outputName) => set((q) => ({ ...q, outputName }))}
      />
      <MidiStatusBadge port={port} testId="midi-cue-status" />
      <div className="midi-test">
        <button type="button" onClick={() => send(false)} data-testid="midi-send" title="Send this message now without firing the cue (for “Learn” in lighting software)">
          Send
        </button>
        {m.kind === 'note' && (
          <button type="button" onClick={() => send(true)} data-testid="midi-send-off" title="Send this note with velocity 0 now">
            Send off
          </button>
        )}
        {result !== null && (
          <span className={result.ok ? 'muted' : 'note warn'} role="status" data-testid="midi-test-result">
            {result.ok ? result.message : result.error}
          </span>
        )}
      </div>
    </Section>
  )
}
