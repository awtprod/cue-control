// What an audio or video cue plays and how: file, level, trims, output.

import { useEffect, useMemo, useState } from 'react'
import { isMediaCue, MAX_VIDEO_LAYER, VOLUME_DB_MAX, VOLUME_DB_MIN, type AudioCue, type Cue, type MediaKind, type MediaRef, type VideoCue } from '../../../shared/schema'
import * as E from '../model/edits'
import { basename, formatDb, formatMs, formatPan, formatPercent } from '../model/format'
import { useController, useSession, useUi } from '../state/hooks'
import { NumberField, Select, Slider, TimeField, Toggle } from './fields'
import { Section } from './Section'

/** The label of a media button whose pick or re-read is waiting on main. */
export function ReadingTheFile({ testId = 'media-busy' }: { testId?: string }) {
  return (
    <span className="busy-note" role="status" data-testid={testId}>
      Reading the file…
    </span>
  )
}

function MediaPicker({ cue }: { cue: AudioCue | VideoCue }) {
  const c = useController()
  const show = useSession((s) => s.show)
  const allowed: MediaKind[] = cue.type === 'audio' ? ['audio', 'video'] : ['video', 'image']
  const known = useMemo(() => {
    const seen = new Map<string, MediaRef>()
    for (const s of show.scenes) for (const q of s.cues) if (isMediaCue(q) && q.media && allowed.includes(q.media.kind)) seen.set(q.media.path, q.media)
    return [...seen.values()]
    // allowed is derived from cue.type
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, cue.type])
  const m = cue.media
  const facts = m
    ? [m.kind === 'image' ? 'Still image' : m.kind === 'video' ? 'Video' : 'Audio', m.durationMs !== null ? formatMs(m.durationMs) : m.kind === 'image' ? null : 'length unknown', m.width && m.height ? `${m.width}×${m.height}` : null]
        .filter(Boolean)
        .join(', ')
    : null
  useUi((u) => u.fileProblems)
  const problem = c.fileProblem(cue)
  const missing = useUi((u) => (Object.hasOwn(u.missingMedia, cue.id) ? (u.missingMedia[cue.id] ?? null) : null))
  // A pick or a re-read for this cue is waiting on main (up to 16 s for a slow file).
  const busyAction = useUi((u) => (Object.hasOwn(u.mediaBusy, `cue:${cue.id}`) ? (u.mediaBusy[`cue:${cue.id}`] ?? null) : null))
  const busy = busyAction !== null
  const readError = useUi((u) => (Object.hasOwn(u.mediaReadErrors, cue.id) ? (u.mediaReadErrors[cue.id] ?? null) : null))
  const lengthUnknown = m !== null && m.kind !== 'image' && m.durationMs === null
  return (
    <div className="media-picker">
      <div className="media-file" data-testid="media-file">
        {m ? (
          <>
            <span className="file-name" title={m.path}>
              {basename(m.path)}
            </span>
            <span className="muted">{facts}</span>
            <span className="file-path-full" data-testid="media-path">
              {m.path}
            </span>
            {lengthUnknown && (
              <span className="note" data-testid="media-length-unknown">
                Its length could not be read: the cue plays to the end of the file and then cuts.
                {readError !== null && readError.path === m.path && (
                  <span className="read-error" data-testid="media-read-error">
                    {' '}
                    Read again: still unknown ({readError.error.replace(/\.$/, '')}).
                  </span>
                )}
              </span>
            )}
            {missing !== null && (
              <span className="note bad" data-testid="media-missing">
                File not found at {missing}. Replace the file, or put it back there.
              </span>
            )}
            {problem !== null && missing === null && (
              <span className="note bad" data-testid="media-file-problem">
                Could not play the last time ({problem.message.replace(/\.$/, '')}). Check the file is at {problem.path}.
              </span>
            )}
          </>
        ) : (
          <span className="missing">No file chosen</span>
        )}
      </div>
      <div className="media-actions" aria-busy={busy}>
        <button type="button" disabled={busy} onClick={() => void c.replaceMedia(cue.id, cue.type === 'audio' ? 'audio' : 'video')} data-testid="choose-file">
          {busyAction === 'file' ? <ReadingTheFile /> : m ? 'Replace file…' : 'Choose file…'}
        </button>
        {cue.type === 'video' && (
          <button type="button" disabled={busy} onClick={() => void c.replaceMedia(cue.id, 'image')} data-testid="choose-image">
            {busyAction === 'image' ? <ReadingTheFile /> : m ? 'Use an image…' : 'Choose an image…'}
          </button>
        )}
        {lengthUnknown && (
          <button type="button" disabled={busy} onClick={() => void c.reprobeMedia(cue.id)} data-testid="reprobe" title="Ask the file for its length again">
            {busyAction === 'reprobe' ? <ReadingTheFile /> : 'Read length again'}
          </button>
        )}
        {known.length > 0 && (
          <Select<string>
            className="reuse"
            label="Or reuse a file in this show"
            value={m && known.some((k) => k.path === m.path) ? m.path : ''}
            testId="reuse-media"
            options={known.map((k) => ({ value: k.path, label: basename(k.path) }))}
            onChange={(path) => {
              const ref = known.find((k) => k.path === path)
              if (ref) c.setMedia(cue.id, ref)
            }}
          />
        )}
      </div>
    </div>
  )
}

function useAudioOutputs(): { devices: MediaDeviceInfo[]; error: string | null } {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [failure, setFailure] = useState<string | null>(null)
  const md = navigator.mediaDevices as MediaDevices | undefined
  const supported = typeof md?.enumerateDevices === 'function'
  useEffect(() => {
    if (!md || !supported) return
    let alive = true
    const load = () => {
      md.enumerateDevices().then(
        (all) => alive && setDevices(all.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications')),
        (err: unknown) => alive && setFailure(err instanceof Error ? err.message : String(err)),
      )
    }
    load()
    md.addEventListener('devicechange', load)
    return () => {
      alive = false
      md.removeEventListener('devicechange', load)
    }
  }, [md, supported])
  return { devices, error: supported ? failure : 'This system does not list audio outputs.' }
}

export function AudioDeviceSelect({ value, onChange, defaultLabel, label }: { value: string | null; onChange: (v: string | null) => void; defaultLabel: string; label: string }) {
  const { devices, error } = useAudioOutputs()
  const known = value === null || devices.some((d) => d.deviceId === value)
  const options = [
    { value: '__default', label: defaultLabel },
    ...devices.map((d, i) => ({ value: d.deviceId, label: d.label || `Audio output ${i + 1}` })),
    ...(known ? [] : [{ value: value, label: 'A device that is not connected' }]),
  ]
  return (
    <>
      <Select<string> label={label} value={value ?? '__default'} options={options} testId="audio-device" onChange={(v) => onChange(v === '__default' ? null : v)} />
      {error !== null && <p className="note">{error}</p>}
    </>
  )
}

function Trims({ cue, change }: { cue: AudioCue | VideoCue; change: (fn: (q: Cue) => Cue, key?: string) => void }) {
  if (cue.media?.kind === 'image') return null
  return (
    <div className="pair">
      <TimeField label="Start at (trim in)" valueMs={cue.inMs} onCommit={(ms) => change((q) => ({ ...q, inMs: ms ?? 0 }) as Cue)} testId="trim-in" />
      <TimeField label="Stop at (trim out)" valueMs={cue.outMs} nullText="End of file" onCommit={(ms) => change((q) => ({ ...q, outMs: ms }) as Cue)} testId="trim-out" />
    </div>
  )
}

export function VolumeControl({ cue, change }: { cue: Pick<AudioCue, 'id' | 'volumeDb'>; change: (fn: (q: Cue) => Cue, key?: string) => void }) {
  return (
    <div className="volume">
      <Slider
        label="Volume"
        className="fader"
        min={VOLUME_DB_MIN}
        max={VOLUME_DB_MAX}
        step={0.5}
        value={cue.volumeDb}
        format={formatDb}
        testId="volume-fader"
        showValue={false}
        onChange={(volumeDb) => change((q) => ({ ...q, volumeDb }) as Cue, `vol:${cue.id}`)}
      />
      <NumberField label="Volume in dB" className="label-hidden" unit="dB" value={cue.volumeDb} min={VOLUME_DB_MIN} max={VOLUME_DB_MAX} decimals={1} width={64} testId="volume-db" onCommit={(volumeDb) => change((q) => ({ ...q, volumeDb }) as Cue)} />
    </div>
  )
}

function useChange(cue: Cue) {
  const c = useController()
  return (fn: (q: Cue) => Cue, key?: string) => c.change((s) => E.updateCue(s, cue.id, fn), key)
}

export function AudioFields({ cue }: { cue: AudioCue }) {
  const change = useChange(cue)
  return (
    <Section title="Sound" testId="audio-section">
      <MediaPicker cue={cue} />
      <VolumeControl cue={cue} change={change} />
      <Slider
        label="Pan"
        min={-100}
        max={100}
        step={1}
        value={Math.round(cue.pan * 100)}
        format={(v) => formatPan(v / 100)}
        testId="pan"
        onChange={(v) => change((q) => ({ ...q, pan: v / 100 }) as Cue, `pan:${cue.id}`)}
      />
      <Trims cue={cue} change={change} />
      <Toggle label="Loop" checked={cue.loop} onChange={(loop) => change((q) => ({ ...q, loop }) as Cue)} hint="(plays until something ends it)" />
      <AudioDeviceSelect label="Output device" defaultLabel="Show default" value={cue.outputDeviceId} onChange={(outputDeviceId) => change((q) => ({ ...q, outputDeviceId }) as Cue)} />
    </Section>
  )
}

export function VideoFields({ cue }: { cue: VideoCue }) {
  const change = useChange(cue)
  const outputs = useSession((s) => s.show.videoOutputs)
  const overlay = cue.layer > 0
  return (
    <Section title="Picture" testId="video-section">
      <MediaPicker cue={cue} />
      <Select<string>
        label="Output"
        value={outputs.some((o) => o.id === cue.outputId) ? cue.outputId : ''}
        testId="video-output"
        options={outputs.map((o) => ({ value: o.id, label: o.name || 'Untitled output' }))}
        onChange={(outputId) => change((q) => ({ ...q, outputId }) as Cue)}
      />
      <fieldset className="layer">
        <legend>Layer</legend>
        <label className="radio">
          <input type="radio" name={`layer-${cue.id}`} checked={!overlay} onChange={() => change((q) => ({ ...q, layer: 0 }) as Cue)} data-testid="layer-background" />
          <span>
            <strong>Background</strong>
            <span className="hint"> fills the screen over black; a new background crossfades over it without a dip</span>
          </span>
        </label>
        <label className="radio">
          <input type="radio" name={`layer-${cue.id}`} checked={overlay} onChange={() => change((q) => ({ ...q, layer: Math.max(1, q.type === 'video' ? q.layer : 1) }) as Cue)} data-testid="layer-overlay" />
          <span>
            <strong>Overlay</strong>
            <span className="hint"> sits on top with transparency; higher numbers are in front</span>
          </span>
        </label>
        {overlay && <NumberField label="Overlay number" value={cue.layer} min={1} max={MAX_VIDEO_LAYER} width={64} onCommit={(layer) => change((q) => ({ ...q, layer: Math.round(layer) }) as Cue)} />}
      </fieldset>
      <Select<VideoCue['fit']>
        label="Fit"
        value={cue.fit}
        options={[
          { value: 'contain', label: 'Fit inside (black bars if needed)' },
          { value: 'cover', label: 'Fill the screen (crops the edges)' },
          { value: 'stretch', label: 'Stretch to the screen' },
        ]}
        onChange={(fit) => change((q) => ({ ...q, fit }) as Cue)}
      />
      <Slider label="Opacity at full" min={0} max={100} step={1} value={Math.round(cue.opacity * 100)} format={(v) => formatPercent(v / 100)} onChange={(v) => change((q) => ({ ...q, opacity: v / 100 }) as Cue, `opacity:${cue.id}`)} />
      {cue.media?.kind !== 'image' && <VolumeControl cue={cue} change={change} />}
      <Trims cue={cue} change={change} />
      <Toggle label="Loop" checked={cue.loop} onChange={(loop) => change((q) => ({ ...q, loop }) as Cue)} />
      <Toggle label="Hold the last frame" checked={cue.holdLastFrame} onChange={(holdLastFrame) => change((q) => ({ ...q, holdLastFrame }) as Cue)} hint="(stays up at the end until something ends it)" />
    </Section>
  )
}
