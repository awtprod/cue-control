// The inspector: one cue's whole life on one panel. Basics, how it starts, the envelope, how it
// ends (in words), then what it plays. With several cues selected, the shared timing fields edit
// all of them at once.

import { useId, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { FireButton } from './FireButton'
import { Section } from './Section'
import { holdsNote } from '../../../shared/midi'
import type { Cue, CueRelease, CueTiming, CueTrigger, Scene, Show } from '../../../shared/schema'
import { cueLabel, describeEnding, describeStart, releaseOptions, TRIGGER_OPTIONS, TYPE_LABEL, type ReleaseKind } from '../model/describe'
import * as E from '../model/edits'
import { mediaLiveMs } from '../model/envelope'
import { formatMs } from '../model/format'
import { describeAnchor } from '../model/script'
import { useController, useScript, useSession, useUi } from '../state/hooks'
import { shallowArrayEqual } from '../state/store'
import { CurvePicker, EnvelopeEditor } from './Envelope'
import { DraftInput, Select, TimeField, Toggle } from './fields'
import { TypeIcon } from './icons'
import { LookEditor } from './LookEditor'
import { AudioFields, VideoFields } from './MediaFields'
import { MidiFields } from './MidiFields'
import { PlaylistFields } from './PlaylistFields'
import { SpotifyFields } from './SpotifyFields'
import { SCENE_COLORS } from './SceneSidebar'

function ColorSwatches({ value, onChange, label }: { value: string | null; onChange: (v: string | null) => void; label: string }) {
  return (
    <div className="swatches" role="radiogroup" aria-label={label}>
      <button type="button" role="radio" aria-checked={value === null} aria-label="No colour" className={`swatch none ${value === null ? 'on' : ''}`} onClick={() => onChange(null)} />
      {SCENE_COLORS.map((col) => (
        <button key={col} type="button" role="radio" aria-checked={value === col} aria-label={`Colour ${col}`} className={`swatch ${value === col ? 'on' : ''}`} style={{ background: col }} onClick={() => onChange(col)} />
      ))}
    </div>
  )
}

/** Release kind + target cue picker, worded for the cue type. */
function ReleasePicker({ show, type, release, onChange, selfIds, mixed }: { show: Show; type: Cue['type']; release: CueRelease | null; onChange: (r: CueRelease) => void; selfIds: string[]; mixed?: boolean }) {
  const kind = release?.on ?? ''
  const options = releaseOptions(type)
  const candidates = useMemo(
    () => show.scenes.flatMap((s) => s.cues.filter((q) => !selfIds.includes(q.id)).map((q) => ({ value: q.id, label: `${s.name || 'Untitled scene'} › ${cueLabel(q)}` }))),
    [show, selfIds],
  )
  return (
    <div className="release-picker">
      <Select<ReleaseKind>
        label="Also ends"
        value={kind}
        mixed={mixed}
        testId="release-kind"
        options={options}
        onChange={(v) => {
          if (v === 'cue-start') onChange({ on: 'cue-start', cueId: release?.on === 'cue-start' ? release.cueId : (candidates[0]?.value ?? '') })
          else onChange({ on: v })
        }}
      />
      {release?.on === 'cue-start' && !mixed && (
        <Select<string>
          label="Which cue"
          value={candidates.some((x) => x.value === release.cueId) ? release.cueId : ''}
          testId="release-cue"
          options={candidates}
          onChange={(cueId) => onChange({ on: 'cue-start', cueId })}
        />
      )}
    </div>
  )
}

function LengthControl({ cue, onTiming }: { cue: Cue; onTiming: (p: Partial<CueTiming>, key?: string) => void }) {
  const natural = mediaLiveMs(cue)
  const fixed = cue.timing.durationMs !== null
  const naturalText =
    cue.type === 'light'
      ? 'Until it is ended'
      : cue.type === 'midi'
        ? holdsNote(cue)
          ? 'Until it is ended'
          : 'Sends once and finishes'
        : cue.type === 'playlist'
          ? cue.loop
            ? 'Loops the folder until ended'
            : 'Until the last track ends'
          : cue.type === 'spotify'
            ? 'Until it is ended (the playlist repeats)'
        : cue.media === null
        ? 'Length of the file'
        : natural === null
          ? cue.media.kind === 'image'
            ? 'Stays up until ended'
            : cue.loop
              ? 'Loops until ended'
              : cue.type === 'video' && cue.holdLastFrame
                ? 'Holds last frame until ended'
                : 'Length of the file'
          : `Whole file, ${formatMs(natural)}`
  const name = useId()
  return (
    <fieldset className="length">
      <legend>How long it lives</legend>
      <label className="radio">
        <input type="radio" name={name} checked={!fixed} onChange={() => onTiming({ durationMs: null })} data-testid="length-natural" />
        {naturalText}
      </label>
      <label className="radio">
        <input
          type="radio"
          name={name}
          checked={fixed}
          data-testid="length-fixed"
          onChange={() => onTiming({ durationMs: Math.max(natural ?? 10_000, cue.timing.fadeInMs + cue.timing.fadeOutMs) })}
        />
        Fixed length
      </label>
      {fixed && <TimeField label="Length" valueMs={cue.timing.durationMs} onCommit={(ms) => onTiming({ durationMs: ms ?? 0 })} testId="timing-duration" />}
    </fieldset>
  )
}

function TimingFields({ cue, onTiming }: { cue: Cue; onTiming: (p: Partial<CueTiming>, key?: string) => void }) {
  const t = cue.timing
  return (
    <div className="timing-grid">
      <TimeField label="Pre-wait" valueMs={t.preWaitMs} onCommit={(ms) => onTiming({ preWaitMs: ms ?? 0 })} testId="timing-prewait" />
      <div className="fade-field">
        <TimeField label="Fade in" valueMs={t.fadeInMs} onCommit={(ms) => onTiming({ fadeInMs: ms ?? 0 })} testId="timing-fadein" />
        <CurvePicker label="Fade-in shape" value={t.fadeInCurve} down={false} onChange={(fadeInCurve) => onTiming({ fadeInCurve })} />
      </div>
      <div className="fade-field">
        <TimeField label="Fade out" valueMs={t.fadeOutMs} onCommit={(ms) => onTiming({ fadeOutMs: ms ?? 0 })} testId="timing-fadeout" />
        <CurvePicker label="Fade-out shape" value={t.fadeOutCurve} down onChange={(fadeOutCurve) => onTiming({ fadeOutCurve })} />
      </div>
    </div>
  )
}

function CueInspector({ cue, scene, index }: { cue: Cue; scene: Scene; index: number }) {
  const c = useController()
  const show = useSession((s) => s.show)
  const problems = useSession((s) => s.problems.filter((p) => p.cueId === cue.id), (a, b) => a.length === b.length && a.every((p, i) => p.message === b[i]?.message))
  const change = (fn: (q: Cue) => Cue, key?: string) => c.change((s) => E.updateCue(s, cue.id, fn), key)
  const onTiming = (patch: Partial<CueTiming>, key?: string) => c.change((s) => E.patchTiming(s, [cue.id], patch), key)
  const previous = scene.cues[index - 1] ?? null
  const selfIds = useMemo(() => [cue.id], [cue.id])

  return (
    <div className={`inspector-body t-${cue.type}`} data-testid="inspector" data-cue-id={cue.id}>
      <div className="insp-title">
        <span className={`type-chip t-${cue.type}`}>
          <TypeIcon type={cue.type} size={18} /> {TYPE_LABEL[cue.type]}
        </span>
        <DraftInput className="insp-number" ariaLabel="Cue number" testId="cue-number-input" value={cue.number} placeholder="#" onCommit={(number) => change((q) => (q.number === number.trim() ? q : { ...q, number: number.trim() }))} />
        <DraftInput className="insp-name" ariaLabel="Cue name" testId="cue-name-input" value={cue.name} placeholder="Name" onCommit={(name) => change((q) => (q.name === name ? q : { ...q, name }))} />
      </div>
      <div className="insp-actions">
        <FireButton cueId={cue.id} className="primary-soft" testId="inspector-fire" title="Fire this cue and its followers once">
          {cue.type === 'light' ? 'Fire look + followers' : 'Fire + followers'}
        </FireButton>
        <button type="button" onClick={() => void c.setStandby(cue.id)} data-testid="inspector-standby">
          Set standby here
        </button>
        <Toggle label="On" checked={cue.enabled} onChange={(enabled) => change((q) => ({ ...q, enabled }))} testId="cue-enabled" hint={cue.enabled ? undefined : '(off: GO skips it)'} />
      </div>
      {problems.length > 0 && (
        <ul className="insp-problems" data-testid="inspector-problems">
          {problems.map((p, i) => (
            <li key={i} className={p.severity}>
              {p.message}
            </li>
          ))}
        </ul>
      )}

      <Section title="Starts">
        <Select<CueTrigger>
          label="Starts"
          className="label-hidden"
          value={cue.start.trigger}
          options={TRIGGER_OPTIONS}
          testId="start-trigger"
          onChange={(trigger) => c.change((s) => E.setTrigger(s, [cue.id], trigger))}
        />
        <p className="sentence" data-testid="start-sentence">
          {describeStart(cue, previous, index === 0)}.
        </p>
      </Section>

      <Section title="Its life" className="life" testId="life-section">
        {cue.type === 'midi' ? (
          // MIDI has no fades (DESIGN.md 4.7): only the pre-wait and how long it lives.
          <div className="timing-grid">
            <TimeField label="Pre-wait" valueMs={cue.timing.preWaitMs} onCommit={(ms) => onTiming({ preWaitMs: ms ?? 0 })} testId="timing-prewait" />
          </div>
        ) : (
          <>
            <EnvelopeEditor cue={cue} onTiming={onTiming} />
            <TimingFields cue={cue} onTiming={onTiming} />
          </>
        )}
        <LengthControl cue={cue} onTiming={onTiming} />
      </Section>

      <Section title="Ends">
        <ReleasePicker show={show} type={cue.type} release={cue.release} selfIds={selfIds} onChange={(r) => c.change((s) => E.setRelease(s, [cue.id], r))} />
        <p className="sentence ending" data-testid="ending-sentence">
          {describeEnding(cue, show)}
        </p>
      </Section>

      {cue.type === 'audio' && <AudioFields cue={cue} />}
      {cue.type === 'video' && <VideoFields cue={cue} />}
      {cue.type === 'light' && <LookEditor cue={cue} />}
      {cue.type === 'midi' && <MidiFields cue={cue} />}
      {cue.type === 'playlist' && <PlaylistFields cue={cue} />}
      {cue.type === 'spotify' && <SpotifyFields cue={cue} />}

      <ScriptSection cue={cue} />

      <Section title="Notes and colour">
        <ColorSwatches label="Cue colour" value={cue.color} onChange={(color) => change((q) => ({ ...q, color }))} />
        <NotesField value={cue.notes} onCommit={(notes) => change((q) => (q.notes === notes ? q : { ...q, notes }))} />
      </Section>
    </div>
  )
}

/** Where the cue is marked in the show's script, with a way to show, mark or unmark it. */
function ScriptSection({ cue }: { cue: Cue }) {
  const c = useController()
  const hasScript = useSession((s) => s.show.script !== null)
  const format = useScript((s) => (s.doc.status === 'ready' && s.doc.ok ? s.doc.content.format : null))
  if (!hasScript && cue.script === null) return null
  return (
    <Section title="Script" testId="script-section">
      <div className="insp-script">
        {cue.script !== null ? (
          <>
            <span data-testid="cue-script-where">Marked at {describeAnchor(cue.script, format)}</span>
            <button type="button" onClick={() => c.scripts.reveal(cue.id)} data-testid="cue-script-show">
              Show
            </button>
            <button
              type="button"
              onClick={() => {
                c.scripts.reveal(cue.id)
                c.scripts.setPlacing(true)
              }}
            >
              Move…
            </button>
            <button type="button" onClick={() => c.scripts.place(cue.id, null)} data-testid="cue-script-clear">
              Unmark
            </button>
          </>
        ) : (
          <>
            <span className="muted">Not marked in the script.</span>
            <button
              type="button"
              onClick={() => {
                c.scripts.toggleOpen(true)
                c.scripts.setPlacing(true)
              }}
              data-testid="cue-script-mark"
            >
              Mark in script…
            </button>
          </>
        )}
      </div>
    </Section>
  )
}

function NotesField({ value, onCommit, label = 'Notes' }: { value: string; onCommit: (v: string) => void; label?: string }) {
  const id = useId()
  return (
    <div className="labelled notes">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        key={value}
        className="field"
        defaultValue={value}
        rows={3}
        onBlur={(e) => {
          if (e.target.value !== value) onCommit(e.target.value)
        }}
        onKeyDown={(e) => {
          // Escape cancels a change; with nothing to cancel it reaches the window (fade all).
          if (e.key === 'Escape' && !e.shiftKey && e.currentTarget.value !== value) {
            e.stopPropagation()
            e.preventDefault()
            e.currentTarget.value = value
          }
        }}
      />
    </div>
  )
}

function common<T>(values: T[], eq: (a: T, b: T) => boolean = Object.is): { value: T | null; mixed: boolean } {
  const first = values[0]
  if (first === undefined) return { value: null, mixed: false }
  const mixed = values.some((v) => !eq(v, first))
  return { value: mixed ? null : first, mixed }
}

function MultiInspector({ cues }: { cues: Cue[] }) {
  const c = useController()
  const show = useSession((s) => s.show)
  const ids = useMemo(() => cues.map((q) => q.id), [cues])
  const onTiming = (patch: Partial<CueTiming>, key?: string) => c.change((s) => E.patchTiming(s, ids, patch), key)
  const pick = <K extends keyof CueTiming>(k: K) => common(cues.map((q) => q.timing[k]))
  const pre = pick('preWaitMs')
  const fi = pick('fadeInMs')
  const fo = pick('fadeOutMs')
  const fic = pick('fadeInCurve')
  const foc = pick('fadeOutCurve')
  const dur = pick('durationMs')
  const trig = common(cues.map((q) => q.start.trigger))
  const rel = common(
    cues.map((q) => q.release),
    (a, b) => a.on === b.on && (a.on !== 'cue-start' || (b.on === 'cue-start' && a.cueId === b.cueId)),
  )
  const enabled = common(cues.map((q) => q.enabled))
  const types = [...new Set(cues.map((q) => q.type))]
  const counts = types.map((t) => `${cues.filter((q) => q.type === t).length} ${TYPE_LABEL[t].toLowerCase()}`).join(', ')
  return (
    <div className="inspector-body multi" data-testid="inspector-multi">
      <div className="insp-title">
        <h2>{cues.length} cues selected</h2>
        <span className="muted">{counts}</span>
      </div>
      <p className="note">Changes here apply to every selected cue. Fields marked “Mixed” differ between them; type a value to set them all.</p>
      <div className="insp-actions">
        <Toggle label="On" checked={enabled.value === true} mixed={enabled.mixed} onChange={(v) => c.change((s) => E.setEnabled(s, ids, v))} />
      </div>
      <Section title="Starts">
        <Select<CueTrigger> label="Starts" className="label-hidden" value={trig.value ?? ''} mixed={trig.mixed} options={TRIGGER_OPTIONS} onChange={(trigger) => c.change((s) => E.setTrigger(s, ids, trigger))} />
      </Section>
      <Section title="Timing">
        <div className="timing-grid">
          <TimeField label="Pre-wait" valueMs={pre.value} mixed={pre.mixed} onCommit={(ms) => onTiming({ preWaitMs: ms ?? 0 })} testId="multi-prewait" />
          <div className="fade-field">
            <TimeField label="Fade in" valueMs={fi.value} mixed={fi.mixed} onCommit={(ms) => onTiming({ fadeInMs: ms ?? 0 })} testId="multi-fadein" />
            <CurvePicker label="Fade-in shape" value={(fic.value ?? 'linear')} mixed={fic.mixed} down={false} onChange={(fadeInCurve) => onTiming({ fadeInCurve })} />
          </div>
          <div className="fade-field">
            <TimeField label="Fade out" valueMs={fo.value} mixed={fo.mixed} onCommit={(ms) => onTiming({ fadeOutMs: ms ?? 0 })} testId="multi-fadeout" />
            <CurvePicker label="Fade-out shape" value={(foc.value ?? 'linear')} mixed={foc.mixed} down onChange={(fadeOutCurve) => onTiming({ fadeOutCurve })} />
          </div>
          <TimeField label="Fixed length" valueMs={dur.value} mixed={dur.mixed} nullText="Natural" onCommit={(ms) => onTiming({ durationMs: ms })} hint="Empty = natural length" />
        </div>
      </Section>
      <Section title="Ends">
        <ReleasePicker
          show={show}
          type={types.length === 1 ? (types[0] as Cue['type']) : 'audio'}
          release={rel.value}
          mixed={rel.mixed}
          selfIds={ids}
          onChange={(r) => c.change((s) => E.setRelease(s, ids, r))}
        />
      </Section>
    </div>
  )
}

function SceneInspector({ scene }: { scene: Scene }) {
  const c = useController()
  const steps = scene.cues.filter((q, i) => i === 0 || q.start.trigger === 'go').length
  return (
    <div className="inspector-body" data-testid="inspector-scene">
      <div className="insp-title">
        <h2>{scene.name || 'Untitled scene'}</h2>
      </div>
      <p className="note">
        {scene.cues.length === 0
          ? 'This scene is empty. Add a cue with the buttons above the list.'
          : `${scene.cues.length} cue${scene.cues.length === 1 ? '' : 's'} in ${steps} step${steps === 1 ? '' : 's'}. Select a cue to edit it.`}
      </p>
      <Section title="Scene">
        <div className="labelled">
          <label htmlFor="scene-name-field">Name</label>
          <DraftInput id="scene-name-field" value={scene.name} onCommit={(name) => c.renameScene(scene.id, name)} />
        </div>
        <ColorSwatches label="Scene colour" value={scene.color} onChange={(col) => c.setSceneColor(scene.id, col)} />
        <NotesField value={scene.notes} onCommit={(notes) => c.setSceneNotes(scene.id, notes)} />
      </Section>
      <Section title="Tips">
        <ul className="tips">
          <li>Click a cue to edit it; Shift or Ctrl-click to select several and change their timing together.</li>
          <li>The ▷ at the left of a row sets standby there. Use the Fire button to run that cue and its followers.</li>
          <li>Drag rows to reorder them, or onto a scene on the left to move them there.</li>
        </ul>
      </Section>
    </div>
  )
}

export function Inspector() {
  const selection = useUi((u) => u.selection, shallowArrayEqual)
  const sceneId = useUi((u) => u.sceneId)
  const show = useSession((s) => s.show)
  const picked = useMemo(() => {
    const ids = E.inShowOrder(show, selection)
    return ids.map((id) => E.locateCue(show, id)).filter((x): x is E.CueLocation => x !== null)
  }, [show, selection])
  const scene = show.scenes.find((s) => s.id === sceneId) ?? null
  // A different cue (or selection) starts at the top of the inspector: its name, start and envelope.
  const panel = useRef<HTMLElement>(null)
  const subject = picked.length === 1 ? (picked[0] as E.CueLocation).cue.id : picked.length > 1 ? 'multi' : `scene:${sceneId ?? ''}`
  useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = 0
  }, [subject])
  let body: ReactNode
  if (picked.length === 1) {
    const loc = picked[0] as E.CueLocation
    body = <CueInspector key={loc.cue.id} cue={loc.cue} scene={loc.scene} index={loc.index} />
  } else if (picked.length > 1) {
    body = <MultiInspector cues={picked.map((p) => p.cue)} />
  } else if (scene) {
    body = <SceneInspector scene={scene} />
  } else {
    body = <p className="empty">Nothing selected.</p>
  }
  return (
    <aside className="inspector" aria-label="Inspector" ref={panel}>
      {body}
    </aside>
  )
}
