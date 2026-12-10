// What a playlist cue plays and how (DESIGN.md 3): its folder, order, loop, crossfade, level,
// output device, and the tracks main found in the folder (read-only).

import { MAX_CROSSFADE_MS, type Cue, type PlaylistCue, type PlaylistOrder } from '../../../shared/schema'
import * as E from '../model/edits'
import { basename } from '../model/format'
import { useController, useUi } from '../state/hooks'
import { NumberField, Select, Toggle } from './fields'
import { AudioDeviceSelect, ReadingTheFile, VolumeControl } from './MediaFields'
import { Section } from './Section'

const ORDER_OPTIONS: ReadonlyArray<{ value: PlaylistOrder; label: string }> = [
  { value: 'shuffle', label: 'Shuffle (a new order every GO)' },
  { value: 'name', label: 'By file name' },
]

function TrackList({ cue }: { cue: PlaylistCue }) {
  const c = useController()
  const listing = useUi((u) => (Object.hasOwn(u.playlists, cue.id) ? (u.playlists[cue.id] ?? null) : null))
  const current = listing !== null && listing.folder === cue.folder ? listing : null
  if (cue.folder === null) return null
  return (
    <div className="playlist-track-list" data-testid="playlist-tracks">
      <div className="pair">
        <span className="muted" data-testid="playlist-track-count">
          {current === null
            ? 'Reading the folder…'
            : current.error !== null
              ? `Cannot read the folder: ${current.error.replace(/\.$/, '')}.`
              : current.tracks.length === 0
                ? 'No audio files in this folder.'
                : `${current.tracks.length}${current.truncated ? '+' : ''} track${current.tracks.length === 1 ? '' : 's'}${cue.order === 'shuffle' ? ', played in a random order' : ''}`}
        </span>
        <button type="button" className="link" onClick={() => void c.refreshPlaylist()} data-testid="playlist-refresh" title="Read the folder again (after adding or removing files)">
          Read folder again
        </button>
      </div>
      {current !== null && current.tracks.length > 0 && (
        <ol className="playlist-tracks" aria-label="Tracks in the folder">
          {current.tracks.map((t) => (
            <li key={t} title={t}>
              {t}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

export function PlaylistFields({ cue }: { cue: PlaylistCue }) {
  const c = useController()
  const change = (fn: (q: Cue) => Cue, key?: string) => c.change((s) => E.updateCue(s, cue.id, fn), key)
  const set = (patch: Partial<PlaylistCue>) => change((q) => (q.type === 'playlist' ? { ...q, ...patch } : q))
  const busyAction = useUi((u) => (Object.hasOwn(u.mediaBusy, `cue:${cue.id}`) ? (u.mediaBusy[`cue:${cue.id}`] ?? null) : null))
  const missing = useUi((u) => (Object.hasOwn(u.missingMedia, cue.id) ? (u.missingMedia[cue.id] ?? null) : null))
  return (
    <Section title="Playlist" testId="playlist-section">
      <div className="playlist-folder media-picker">
        <div className="media-file" data-testid="playlist-folder">
          {cue.folder !== null ? (
            <>
              <span className="folder-name file-name" title={cue.folder}>
                {basename(cue.folder)}
              </span>
              <span className="file-path-full" data-testid="playlist-folder-path">
                {cue.folder}
              </span>
              {missing !== null && (
                <span className="note bad" data-testid="playlist-folder-missing">
                  Folder not found at {missing}. Choose it again, or put it back there.
                </span>
              )}
            </>
          ) : (
            <span className="missing">No folder chosen</span>
          )}
        </div>
        <div className="media-actions" aria-busy={busyAction !== null}>
          <button type="button" disabled={busyAction !== null} onClick={() => void c.replaceFolder(cue.id)} data-testid="choose-folder">
            {busyAction === 'folder' ? <ReadingTheFile /> : cue.folder !== null ? 'Change folder…' : 'Choose folder…'}
          </button>
        </div>
      </div>
      <TrackList cue={cue} />
      <Select<PlaylistOrder> label="Order" value={cue.order} options={ORDER_OPTIONS} testId="playlist-order" onChange={(order) => set({ order })} />
      <Toggle label="Loop the folder" checked={cue.loop} testId="playlist-loop" onChange={(loop) => set({ loop })} hint={cue.loop ? '(plays until something ends it)' : '(the cue ends after the last track)'} />
      <NumberField
        label="Crossfade between tracks"
        unit="s"
        value={cue.crossfadeMs / 1000}
        min={0}
        max={MAX_CROSSFADE_MS / 1000}
        decimals={1}
        width={64}
        testId="playlist-crossfade"
        onCommit={(s) => set({ crossfadeMs: Math.round(s * 1000) })}
      />
      {cue.crossfadeMs === 0 && <p className="note">Tracks play back to back.</p>}
      <VolumeControl cue={cue} change={change} />
      <AudioDeviceSelect label="Output device" defaultLabel="Show default" value={cue.outputDeviceId} onChange={(outputDeviceId) => set({ outputDeviceId })} />
    </Section>
  )
}
