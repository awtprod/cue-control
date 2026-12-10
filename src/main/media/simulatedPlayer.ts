// A stand-in media player used until the media slice lands. It answers the engine the way real
// players will: `started` on play, `ended` at the natural end of the (probed) media, `stopped`
// after a fade-out or stop, and `error` when the file cannot be found. It honours `lateByMs` (seek
// forward and shorten the fade-in when it exceeds 50 ms) and performs the layer-0 handoff of
// `play.replaces`: replaced layers are frozen, then reported `stopped` once the new layer's fade-in
// has completed and its first frame is up; a fade-out or stop of the new layer first cancels the
// handoff. No audio or video is produced.

import { access } from 'node:fs/promises'
import type { MediaCommand, MediaEvent } from '../../shared/engine'
import { LATE_START_THRESHOLD_MS, lateOffsetMs } from '../../shared/mediaTiming'
import type { AudioCue, VideoCue } from '../../shared/schema'
import type { Logger, MediaPaths } from '../context'

const MAX_TIMER_MS = 2_147_483_647
/** How long a non-looping playlist plays in the simulated player. */
export const SIMULATED_PLAYLIST_MS = 10_000
export { LATE_START_THRESHOLD_MS }

export interface SimulatedPlayerDeps {
  onCommand(listener: (cmd: MediaCommand) => void): () => void
  emit(event: MediaEvent): void
  paths: MediaPaths
  log: Logger
}

/** Media length the player itself would reach, ignoring the cue's durationMs (the engine handles that). */
function playableMs(cue: AudioCue | VideoCue): number | null {
  const media = cue.media
  if (media === null || media.kind === 'image' || cue.loop || media.durationMs === null) return null
  if (cue.type === 'video' && cue.holdLastFrame) return null
  const end = Math.min(cue.outMs ?? media.durationMs, media.durationMs)
  return Math.max(0, end - cue.inMs)
}

export function startSimulatedPlayer(deps: SimulatedPlayerDeps): () => void {
  const timers = new Map<string, Set<NodeJS.Timeout>>()
  const live = new Set<string>()
  /** New layer id -> the replaced layers it will remove once its fade-in is done. */
  const handoffs = new Map<string, { ids: string[]; timer: NodeJS.Timeout | null }>()
  const cancelHandoff = (newId: string) => {
    const h = handoffs.get(newId)
    if (h?.timer) clearTimeout(h.timer)
    handoffs.delete(newId)
  }

  const later = (instanceId: string, ms: number, fn: () => void) => {
    const set = timers.get(instanceId) ?? new Set<NodeJS.Timeout>()
    timers.set(instanceId, set)
    const t = setTimeout(() => {
      set.delete(t)
      fn()
    }, Math.min(MAX_TIMER_MS, Math.max(0, ms)))
    set.add(t)
  }
  const clear = (instanceId: string) => {
    for (const t of timers.get(instanceId) ?? []) clearTimeout(t)
    timers.delete(instanceId)
  }
  const finish = (instanceId: string, event: MediaEvent) => {
    clear(instanceId)
    if (!live.delete(instanceId)) return
    deps.emit(event)
  }

  const off = deps.onCommand((cmd) => {
    switch (cmd.kind) {
      case 'preload':
        return
      case 'play': {
        const { instanceId, cue, replaces } = cmd
        const late = lateOffsetMs(cmd.lateByMs)
        live.add(instanceId)
        // Freeze the layers this one takes over: they stop advancing (no natural end) until handed off.
        for (const id of replaces) clear(id)
        if (replaces.length > 0) handoffs.set(instanceId, { ids: [...replaces], timer: null })
        if (cue.type === 'playlist') {
          // No folder is read here: it plays (silently) until released, and a playlist that does not
          // loop ends after a nominal 10 s, so after-previous chains can be tried without sound.
          const folder = cue.folder === null ? null : deps.paths.resolve(cue.folder)
          later(instanceId, 0, () => {
            if (!live.has(instanceId)) return
            if (folder === null) {
              finish(instanceId, { kind: 'error', instanceId, message: 'Playlist folder cannot be resolved (save the show first?)' })
              return
            }
            deps.emit({ kind: 'started', instanceId, durationMs: null })
            deps.emit({ kind: 'track', instanceId, index: 0, count: 1, name: 'Simulated track' })
            if (!cue.loop) later(instanceId, SIMULATED_PLAYLIST_MS - late, () => finish(instanceId, { kind: 'ended', instanceId }))
          })
          return
        }
        const abs = cue.media ? deps.paths.resolve(cue.media.path) : null
        if (abs === null) {
          later(instanceId, 0, () => finish(instanceId, { kind: 'error', instanceId, message: 'Media path cannot be resolved (save the show first?)' }))
          return
        }
        access(abs).then(
          () => {
            if (!live.has(instanceId)) return
            deps.emit({ kind: 'started', instanceId, durationMs: cue.media?.durationMs ?? null })
            const len = playableMs(cue)
            if (len !== null) later(instanceId, len - late, () => finish(instanceId, { kind: 'ended', instanceId }))
            const h = handoffs.get(instanceId)
            if (h) {
              // First frame is up now; remove the replaced layers once the (shortened) fade-in is done.
              h.timer = setTimeout(() => {
                handoffs.delete(instanceId)
                for (const id of h.ids) finish(id, { kind: 'stopped', instanceId: id })
              }, Math.max(0, cmd.fadeInMs - late))
            }
          },
          (err: unknown) => {
            deps.log.warn(`simulated player: cannot read media for cue ${cue.id}`, err)
            cancelHandoff(instanceId)
            finish(instanceId, { kind: 'error', instanceId, message: 'Media file not found' })
          },
        )
        return
      }
      case 'fade-out':
        cancelHandoff(cmd.instanceId)
        clear(cmd.instanceId)
        later(cmd.instanceId, cmd.fadeOutMs, () => finish(cmd.instanceId, { kind: 'stopped', instanceId: cmd.instanceId }))
        return
      case 'stop':
        cancelHandoff(cmd.instanceId)
        clear(cmd.instanceId)
        later(cmd.instanceId, 0, () => finish(cmd.instanceId, { kind: 'stopped', instanceId: cmd.instanceId }))
        return
      case 'skip':
        return
      case 'stop-all':
        for (const id of [...handoffs.keys()]) cancelHandoff(id)
        for (const id of [...timers.keys()]) clear(id)
        live.clear()
        return
    }
  })

  return () => {
    off()
    for (const id of [...handoffs.keys()]) cancelHandoff(id)
    for (const id of [...timers.keys()]) clear(id)
    live.clear()
  }
}
