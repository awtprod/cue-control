// Pure checks for things that load fine but will not work as the operator expects.

import { findProfile } from './fixtures'
import { midiPortOf } from './midi'
import { DMX_UNIVERSE_SIZE, type Show } from './schema'
import { parseSpotifyLink } from './spotify'

export type ProblemSeverity = 'error' | 'warning'

export interface ShowProblem {
  severity: ProblemSeverity
  /** The cue the problem belongs to, null for show-level problems (fixtures, outputs). */
  cueId: string | null
  sceneId: string | null
  fixtureId: string | null
  message: string
}

/** What findProblems may know beyond the show itself. */
export interface ProblemContext {
  /**
   * Names of the MIDI output ports connected right now, or null when that is not known (main's
   * copy of the problems, a control window whose MIDI host has not reported yet). With null, only
   * a missing choice of output is reported, never a port that is not connected.
   */
  midiOutputs?: readonly string[] | null
  /**
   * What the playlist cues' folders hold, by cue id, as main last listed them (`playlist.list`):
   * the number of playable tracks, or why the folder could not be read. A cue missing here (main's
   * copy of the problems, a listing not back yet) is only checked for a missing folder choice.
   */
  playlists?: Readonly<Record<string, { tracks: number } | { error: string }>> | null
  /**
   * This computer's Spotify connection (app-level, not in the show), or null when not known (main's
   * copy of the problems). With null, only the cues' own fields are checked.
   */
  spotify?: { clientId: boolean; connected: boolean } | null
}

export function findProblems(show: Show, context: ProblemContext = {}): ShowProblem[] {
  const problems: ShowProblem[] = []
  const cueIds = new Set(show.scenes.flatMap((s) => s.cues.map((c) => c.id)))
  const videoOutputIds = new Set(show.videoOutputs.map((o) => o.id))
  const dmxOutputIds = new Set(show.lighting.outputs.map((o) => o.id))
  const fixtureIds = new Set(show.lighting.fixtures.map((f) => f.id))
  const midiOutputs = context.midiOutputs == null ? null : new Set(context.midiOutputs)
  const spotify = context.spotify ?? null

  for (const scene of show.scenes) {
    for (const cue of scene.cues) {
      const add = (severity: ProblemSeverity, message: string, fixtureId: string | null = null) =>
        problems.push({ severity, cueId: cue.id, sceneId: scene.id, fixtureId, message })

      if (cue.release.on === 'cue-start') {
        if (!cueIds.has(cue.release.cueId)) add('error', 'Released by a cue that does not exist.')
        else if (cue.release.cueId === cue.id) add('warning', 'Released by its own start, so the release never happens.')
      }
      switch (cue.type) {
        case 'audio':
          if (cue.media === null) add('error', 'No media file.')
          else if (cue.media.kind === 'image') add('error', 'An audio cue cannot play an image.')
          if (cue.outMs !== null && cue.outMs <= cue.inMs) add('warning', 'Trim out is not after trim in: nothing will play.')
          break
        case 'video':
          if (cue.media === null) add('error', 'No media file.')
          else if (cue.media.kind === 'audio') add('error', 'A video cue cannot show an audio file.')
          if (!videoOutputIds.has(cue.outputId)) add('error', 'Its video output does not exist.')
          if (cue.outMs !== null && cue.outMs <= cue.inMs) add('warning', 'Trim out is not after trim in: nothing will play.')
          break
        case 'light':
          if (Object.keys(cue.look).length === 0) add('warning', 'The look is empty: the cue finishes as soon as it starts.')
          for (const fixtureId of Object.keys(cue.look)) {
            if (!fixtureIds.has(fixtureId)) add('error', 'The look sets a fixture that does not exist.', fixtureId)
          }
          break
        case 'playlist': {
          if (cue.folder === null) {
            add('error', 'No folder chosen.')
            break
          }
          const listed = context.playlists != null && Object.hasOwn(context.playlists, cue.id) ? context.playlists[cue.id] : undefined
          if (listed === undefined) break
          if ('error' in listed) add('error', `${listed.error.replace(/\.$/, '')}.`)
          else if (listed.tracks === 0) add('error', 'The folder has no audio files to play.')
          break
        }
        case 'midi': {
          const port = midiPortOf(cue, show.settings)
          if (port === null) add('error', 'No MIDI output: choose one for the show (Setup) or for this cue.')
          else if (midiOutputs !== null && !midiOutputs.has(port)) add('warning', `MIDI output "${port}" is not connected.`)
          break
        }
        case 'spotify':
          if (cue.playlist === '') add('error', 'No playlist: paste a Spotify playlist or album link.')
          else if (parseSpotifyLink(cue.playlist) === null) add('error', 'This is not a Spotify playlist or album link (copy it with Share > Copy link).')
          if (spotify !== null && !spotify.clientId) add('error', 'Spotify is not set up on this computer: add your Client ID in Setup > Spotify.')
          else if (spotify !== null && !spotify.connected) add('error', 'Spotify is not connected on this computer: Connect in Setup > Spotify.')
          break
      }
    }
  }

  // DMX footprint overlap is legal (two fixtures on one address are sometimes intended), so only
  // missing references and out-of-universe footprints are reported.
  for (const fixture of show.lighting.fixtures) {
    if (fixture.kind !== 'dmx') continue
    const add = (severity: ProblemSeverity, message: string) =>
      problems.push({ severity, cueId: null, sceneId: null, fixtureId: fixture.id, message })
    if (!dmxOutputIds.has(fixture.outputId)) add('error', `Fixture "${fixture.name}" is patched to a DMX output that does not exist.`)
    const profile = findProfile(show, fixture.profileId)
    if (profile === null) add('error', `Fixture "${fixture.name}" uses an unknown profile "${fixture.profileId}".`)
    else if (fixture.address + profile.channels.length - 1 > DMX_UNIVERSE_SIZE) {
      add('error', `Fixture "${fixture.name}" runs past channel ${DMX_UNIVERSE_SIZE}.`)
    }
  }
  return problems
}
