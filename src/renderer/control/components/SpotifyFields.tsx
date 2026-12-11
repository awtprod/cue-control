// Spotify in the control window (DESIGN.md 4.9): the Inspector's section for a Spotify cue (with
// "Test on device"), Setup's Spotify tab (this computer's connection, not the show's), and the file
// bar's badge. Main holds the sign-in; this window never sees a token.

import { useState } from 'react'
import { parseSpotifyLink, SPOTIFY_DASHBOARD_URL, type SpotifyStatus, type SpotifyTestResult } from '../../../shared/spotify'
import type { SpotifyCue } from '../../../shared/schema'
import * as E from '../model/edits'
import { showUsesSpotify, spotifyDeviceOptions, spotifyView } from '../model/spotify'
import { useController, useSession } from '../state/hooks'
import { useStore } from '../state/store'
import { DraftInput, NumberField, Select, Toggle } from './fields'
import { Section } from './Section'

export function useSpotifyStatus(): SpotifyStatus | null {
  return useStore(useController().spotify, (s) => s)
}

export function SpotifyStatusBadge({ testId = 'spotify-status' }: { testId?: string }) {
  const view = spotifyView(useSpotifyStatus())
  return (
    <span className={`health ${view.tone}`} data-testid={testId} data-state={view.state}>
      {view.text}
    </span>
  )
}

/** A text field whose content can be selected and copied (Ctrl+C), never edited. */
function CopyField({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <label className="labelled copy-field">
      <span>{label}</span>
      <input className="field" readOnly value={value} data-testid={testId} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
    </label>
  )
}

function DeviceList({ status }: { status: SpotifyStatus }) {
  const c = useController()
  const [busy, setBusy] = useState(false)
  return (
    <div className="spotify-devices" data-testid="spotify-devices">
      <div className="spotify-row">
        <h4>Devices</h4>
        <button
          type="button"
          disabled={busy || status.state !== 'connected'}
          data-testid="spotify-devices-refresh"
          onClick={() => {
            setBusy(true)
            void c.refreshSpotifyDevices().finally(() => setBusy(false))
          }}
        >
          {busy ? 'Looking…' : 'Refresh'}
        </button>
      </div>
      {status.devicesError !== null && <p className="note warn">{status.devicesError}</p>}
      {status.devices !== null && status.devices.length === 0 && <p className="note">No devices. Open Spotify on the computer or speaker that should play, then press Refresh.</p>}
      {status.devices !== null && status.devices.length > 0 && (
        <ul className="plain-list">
          {status.devices.map((d) => (
            <li key={`${d.id ?? ''}:${d.name}`} data-testid="spotify-device">
              <strong>{d.name}</strong> <span className="muted">{d.type}</span>
              {d.isActive && <span className="health ok"> active</span>}
              {d.isRestricted && <span className="health bad"> does not accept remote control</span>}
              {!d.supportsVolume && <span className="health busy"> no volume control (no fades)</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Setup > Spotify: this computer's connection to the operator's own Spotify app. */
export function SpotifySetup() {
  const c = useController()
  const status = useSpotifyStatus()
  const [result, setResult] = useState<string | null>(null)
  if (status === null) return <p className="note">Reading the Spotify setup…</p>
  const connected = status.state === 'connected'
  return (
    <div className="setup-spotify" data-testid="spotify-setup">
      <p className="note">
        Spotify cues start a playlist in <em>your</em> Spotify app (on this computer, a phone or a speaker) and fade Spotify’s volume. Cue Control does not play Spotify’s sound itself. This setup
        belongs to this computer, not to the show. It needs <strong>Spotify Premium</strong>.
      </p>
      <ol className="spotify-steps">
        <li>
          Create an app at <span className="mono">{SPOTIFY_DASHBOARD_URL}</span> (choose the Web API).
        </li>
        <li>
          <CopyField label="Add this exact Redirect URI to the app" value={status.redirectUri} testId="spotify-redirect-uri" />
        </li>
        <li>If the app is in Development Mode, add your Spotify account under User Management.</li>
        <li>
          <label className="labelled">
            <span>Paste the app’s Client ID</span>
            <DraftInput
              value={status.clientId ?? ''}
              placeholder="Client ID"
              ariaLabel="Spotify Client ID"
              testId="spotify-client-id"
              width={300}
              onCommit={(v) => {
                const id = v.trim()
                if (!/^[A-Za-z0-9]*$/.test(id) || id.length > 64) return false
                void c.setSpotifyClientId(id)
                return true
              }}
            />
          </label>
        </li>
      </ol>
      <div className="spotify-row">
        {status.state === 'connecting' ? (
          <button type="button" data-testid="spotify-cancel" onClick={() => c.cancelSpotifyConnect()}>
            Cancel
          </button>
        ) : (
          <button
            type="button"
            className="primary-soft"
            disabled={status.clientId === null}
            data-testid="spotify-connect"
            title="Opens the Spotify sign-in in your browser"
            onClick={() => {
              setResult(null)
              void c.connectSpotify().then((r) => setResult(r === null || r.ok ? null : r.error))
            }}
          >
            {connected ? 'Connect again' : 'Connect'}
          </button>
        )}
        {connected && (
          <button type="button" data-testid="spotify-disconnect" onClick={() => void c.disconnectSpotify()}>
            Disconnect
          </button>
        )}
        <SpotifyStatusBadge testId="spotify-setup-status" />
      </div>
      {result !== null && status.state !== 'connecting' && (
        <p className="note warn" role="status" data-testid="spotify-connect-result">
          {result}
        </p>
      )}
      {!status.persistent && (
        <p className="note warn" data-testid="spotify-not-persistent">
          This computer offers no encrypted storage, so the sign-in is kept in memory only: Connect again after restarting Cue Control.
        </p>
      )}
      {connected && <DeviceList status={status} />}
      <p className="note">Spotify’s terms are for personal, non-commercial listening: playing it to an audience in a public venue needs your own licence.</p>
    </div>
  )
}

/** The file bar's Spotify badge: shown once the show has a Spotify cue. Opens Setup > Spotify. */
export function SpotifyIndicator() {
  const c = useController()
  const uses = useSession((s) => showUsesSpotify(s.show))
  const status = useSpotifyStatus()
  if (!uses) return null
  const view = spotifyView(status)
  return (
    <button
      type="button"
      className={`midi-indicator health ${view.tone}`}
      data-testid="spotify-indicator"
      data-state={view.state}
      title={view.text}
      onClick={() => c.openDialog('setup', 'spotify')}
    >
      Spotify {view.tone === 'ok' ? '●' : view.tone === 'off' ? '○' : '!'}
    </button>
  )
}

/** The Inspector's section for a Spotify cue. */
export function SpotifyFields({ cue }: { cue: SpotifyCue }) {
  const c = useController()
  const status = useSpotifyStatus()
  const names = useStore(c.spotifyNames, (n) => n)
  const [result, setResult] = useState<SpotifyTestResult | null>(null)
  const [testing, setTesting] = useState(false)
  const set = (fn: (q: SpotifyCue) => SpotifyCue) => c.change((s) => E.updateCue(s, cue.id, (q) => (q.type === 'spotify' ? fn(q) : q)))
  const link = parseSpotifyLink(cue.playlist)
  const name = link !== null && Object.hasOwn(names, link.uri) ? names[link.uri] : null
  const devices = spotifyDeviceOptions(status?.devices ?? null, cue.deviceName)
  const connected = status?.state === 'connected'
  return (
    <Section title="Spotify" testId="spotify-section">
      <label className="labelled">
        <span>Playlist or album link</span>
        <DraftInput
          value={cue.playlist}
          placeholder="https://open.spotify.com/playlist/…"
          ariaLabel="Spotify playlist or album link"
          testId="spotify-playlist"
          onCommit={(v) => {
            const parsed = parseSpotifyLink(v)
            set((q) => ({ ...q, playlist: parsed?.uri ?? v.trim() }))
            if (parsed !== null) void c.lookupSpotifyNames()
            return true
          }}
        />
      </label>
      <p className="note" data-testid="spotify-playlist-info">
        {cue.playlist === ''
          ? 'In Spotify: Share > Copy link to playlist (or album), then paste it here.'
          : link === null
            ? 'Not a Spotify playlist or album link.'
            : `${link.kind === 'album' ? 'Album' : 'Playlist'}${name ? ` “${name}”` : ''} (${link.uri})`}
      </p>
      <div className="midi-grid">
        <Select<string>
          label="Plays on"
          value={cue.deviceName ?? '__active'}
          testId="spotify-device"
          options={[
            { value: '__active', label: 'Whichever Spotify device is active' },
            ...devices.map((d) => ({ value: d.name, label: d.listed ? `${d.name}${d.active ? ' (active now)' : ''}` : `${d.name} (not listed now)` })),
          ]}
          onChange={(v) => set((q) => ({ ...q, deviceName: v === '__active' ? null : v }))}
        />
        <button type="button" disabled={!connected} data-testid="spotify-device-refresh" title="List the Spotify devices again" onClick={() => void c.refreshSpotifyDevices()}>
          Refresh
        </button>
      </div>
      <div className="midi-grid">
        <NumberField label="Volume (%)" value={cue.volumePercent} min={0} max={100} width={64} testId="spotify-volume" onCommit={(v) => set((q) => ({ ...q, volumePercent: Math.round(v) }))} />
        <Select<SpotifyCue['startFrom']>
          label="Starts"
          value={cue.startFrom}
          testId="spotify-start-from"
          options={[
            { value: 'beginning', label: 'From the first track' },
            { value: 'resume', label: 'Where Spotify left off (if on this playlist)' },
          ]}
          onChange={(startFrom) => set((q) => ({ ...q, startFrom }))}
        />
      </div>
      <Toggle label="Shuffle" checked={cue.shuffle} testId="spotify-shuffle" hint={cue.shuffle && cue.startFrom === 'beginning' ? '(Spotify picks the first track)' : undefined} onChange={(shuffle) => set((q) => ({ ...q, shuffle }))} />
      <p className="note" data-testid="spotify-how">
        The sound comes out of whatever device Spotify plays on, not Cue Control’s audio output. Fades are stepped: Spotify takes the volume in whole percent, at most four changes a second, so
        a fade moves in small steps (a device without volume control does not fade at all). The playlist repeats until the cue ends.
      </p>
      <div className="spotify-row">
        <SpotifyStatusBadge testId="spotify-cue-status" />
        {!connected && (
          <button type="button" className="link" data-testid="spotify-open-setup" onClick={() => c.openDialog('setup', 'spotify')}>
            Set up Spotify
          </button>
        )}
      </div>
      <div className="midi-test">
        <button
          type="button"
          disabled={!connected || link === null}
          data-testid="spotify-test"
          title="Play this playlist on the chosen device now, at the cue's volume, without firing the cue"
          onClick={() => {
            setResult(null)
            void c.testSpotify(cue).then((r) => {
              setResult(r)
              setTesting(r.ok)
            })
          }}
        >
          Test on device
        </button>
        {testing && (
          <button
            type="button"
            data-testid="spotify-test-stop"
            onClick={() => {
              void c.stopSpotifyTest().then((r) => {
                setResult(r)
                setTesting(false)
              })
            }}
          >
            Stop test
          </button>
        )}
        {result !== null && (
          <span className={result.ok ? 'muted' : 'note warn'} role="status" data-testid="spotify-test-result">
            {result.ok ? result.message : result.error}
          </span>
        )}
      </div>
    </Section>
  )
}
