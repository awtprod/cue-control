// Media routing (DESIGN.md 2, 5, 6): owns the hidden audio window and one output window per
// `show.videoOutputs` entry, and turns the engine's MediaCommands into `media.command` messages for
// the right window. Electron-free: windows, displays and the clock are injected, so routing,
// reconcile and every error path are unit tested with fakes.
//
// Guarantees the engine relies on:
// - Every `play` either reaches a player or comes back as an `error` event (unknown output, media
//   that cannot be served, a window that died or never loaded), so one problem never wedges a cue.
// - Errors are emitted asynchronously, after the engine has settled (never re-entering a flush).
// - A window that crashes, is closed by someone else, or reloads reports `error` for each instance
//   it was playing, and is recreated (with bounded backoff).
// - Commands sent while a window is loading are queued and delivered in order once it is ready;
//   a queued `play` has its `lateByMs` increased by the time it waited.

import type { MediaCommand, MediaEvent } from '../../shared/engine'
import type { MediaProbeRequest, PreloadItem, RendererMediaCommand, SendRequest } from '../../shared/ipc'
import type { PlaylistTrack } from '../../shared/playlist'
import { isMediaCue, type AudioCue, type Cue, type MediaKind, type MediaRef, type PlaylistCue, type Show, type VideoCue, type VideoOutput } from '../../shared/schema'
import type { Logger } from '../context'
import { placeOutput, samePlacement, type DisplayGeometry, type Placement } from './placement'
import { ProbeQueue, type ProbeResult } from './probeQueue'

export type { ProbeResult } from './probeQueue'

export const AUDIO_KEY = 'audio'
export const outputKey = (outputId: string) => `output:${outputId}`

/** A window that has not finished loading after this long is treated as dead and recreated. */
export const LOAD_TIMEOUT_MS = 15_000
/** Recreate backoff: 200 ms doubling to 5 s; reset once a window has stayed up this long. */
export const RECREATE_BASE_MS = 200
export const RECREATE_MAX_MS = 5_000
export const STABLE_AFTER_MS = 10_000
/** Commands queued for a loading window beyond this are refused (plays become errors). */
export const MAX_QUEUE = 1_000
/** A window still unresponsive this long after it hung is treated as crashed and recreated. */
export const UNRESPONSIVE_LIMIT_MS = 4_000

export type WindowSpec =
  | { key: string; kind: 'audio' }
  | { key: string; kind: 'output'; output: VideoOutput; placement: Placement; index: number }

export interface PlayerWindow {
  send(cmd: RendererMediaCommand): void
  probe(req: MediaProbeRequest): void
  /** Move/resize an output window in place. */
  place(placement: Placement): void
  setTitle(title: string): void
  /** Our own close (show edit, dispose): never reported as `gone`. */
  close(): void
}

export interface PlayerWindowEvents {
  /** The page has loaded and is listening. */
  ready(): void
  /** The page lost its state (it reloaded); the window stays and becomes ready again. */
  lost(reason: string): void
  /** The window is dead (closed by someone else, or its renderer crashed). */
  gone(reason: string): void
  /** The renderer stopped answering (Electron's `unresponsive`). */
  unresponsive(): void
  /** It answers again (Electron's `responsive`). */
  responsive(): void
}

export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface RouterDeps {
  createWindow(spec: WindowSpec, events: PlayerWindowEvents): PlayerWindow
  displays(): DisplayGeometry[]
  show(): Show
  urlFor(ref: MediaRef): string | null
  /**
   * The tracks of a playlist cue's folder, each with its cue-media:// URL (main lists the folder
   * and allows exactly those files). Never rejects.
   */
  playlistTracks?(folder: string): Promise<{ ok: true; tracks: PlaylistTrack[] } | { ok: false; error: string }>
  emit(event: MediaEvent): void
  log: Logger
  clock: Clock
}


interface Queued {
  cmd: RendererMediaCommand
  at: number
}

interface Entry {
  key: string
  label: string
  output: VideoOutput | null
  placement: Placement | null
  win: PlayerWindow | null
  state: 'loading' | 'ready' | 'down'
  queue: Queued[]
  live: Set<string>
  lastPreload: RendererMediaCommand | null
  failures: number
  readyAt: number | null
  loadTimer: unknown
  hangTimer: unknown
  recreateTimer: unknown
  removed: boolean
}

const isTerminal = (e: MediaEvent) => e.kind === 'ended' || e.kind === 'stopped' || e.kind === 'error'

function cancelQueuedPlay(queue: Array<{ cmd: MediaCommand }>, instanceId: string): boolean {
  if (!queue.some(({ cmd }) => cmd.kind === 'play' && cmd.instanceId === instanceId)) return false
  for (let i = queue.length - 1; i >= 0; i--) {
    const cmd = queue[i]?.cmd
    if (cmd && 'instanceId' in cmd && cmd.instanceId === instanceId) queue.splice(i, 1)
  }
  return true
}

export class MediaRouter {
  private readonly entries = new Map<string, Entry>()
  /** instanceId -> window key, for every instance a player is (or is about to be) playing. */
  private readonly live = new Map<string, string>()
  private readonly deferred = new Set<unknown>()
  /** Probes for the audio window: queued until it is ready, resent if it dies, retried once. */
  private readonly probeQueue: ProbeQueue
  private disposed = false
  private started = false
  /** Commands that arrived before the windows were opened (start()), replayed in order. */
  private early: Array<{ cmd: MediaCommand; at: number }> = []
  private readonly warnedMissing = new Map<string, number | null>()
  /** Playlists whose folder is being listed before their `play` goes out (instanceId -> window key). */
  private readonly listing = new Map<string, string>()

  constructor(private readonly deps: RouterDeps) {
    this.probeQueue = new ProbeQueue(deps.clock, deps.log)
  }

  /** Create the audio window and the output windows of the current show. */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.ensure({ key: AUDIO_KEY, kind: 'audio' }, 'audio window', null, null)
    this.reconcile()
    const early = this.early
    this.early = []
    const now = this.deps.clock.now()
    for (const q of early) {
      const cmd = q.cmd
      this.handle(cmd.kind === 'play' ? { ...cmd, lateByMs: cmd.lateByMs + Math.max(0, now - q.at) } : cmd)
    }
  }

  /** Bring output windows in line with `show.videoOutputs` and the connected displays. */
  reconcile(): void {
    if (this.disposed || !this.started) return
    const outputs = this.deps.show().videoOutputs
    const displays = this.deps.displays()
    const wanted = new Set(outputs.map((o) => outputKey(o.id)))
    for (const e of [...this.entries.values()]) {
      if (e.output !== null && !wanted.has(e.key)) this.remove(e, `Video output "${e.output.name}" was removed`)
    }
    outputs.forEach((output, index) => {
      const key = outputKey(output.id)
      const placement = placeOutput(output, displays, index)
      this.warnMissingDisplay(output, placement)
      const e = this.entries.get(key)
      if (!e) {
        this.ensure({ key, kind: 'output', output, placement, index }, `output "${output.name}"`, output, placement)
        return
      }
      const renamed = e.output?.name !== output.name
      e.output = output
      e.label = `output "${output.name}"`
      if (e.win && renamed) e.win.setTitle(outputTitle(output))
      if (e.placement !== null && samePlacement(e.placement, placement)) return
      const modeChanged = e.placement?.mode !== placement.mode
      e.placement = placement
      if (e.win === null) return // being recreated: it will be created with the new placement
      if (modeChanged && e.live.size === 0 && e.queue.length === 0) {
        // Nothing on screen: recreate so the window gets the right frame for its new mode.
        this.deps.log.info(`recreating ${e.label} for its new placement`)
        const win = e.win
        e.win = null
        this.clearTimers(e)
        win.close()
        this.create(e, { key, kind: 'output', output, placement, index })
      } else {
        e.win.place(placement)
      }
    })
  }

  handle(cmd: MediaCommand): void {
    if (this.disposed) return
    if (!this.started) {
      if (cmd.kind === 'stop-all') this.early = []
      if (this.early.length < MAX_QUEUE) this.early.push({ cmd, at: this.deps.clock.now() })
      else if (cmd.kind === 'play') this.failLater(cmd.instanceId, 'The media windows are not open yet')
      else if (cmd.kind === 'stop' && cancelQueuedPlay(this.early, cmd.instanceId)) this.emitLater({ kind: 'stopped', instanceId: cmd.instanceId })
      return
    }
    switch (cmd.kind) {
      case 'play':
        this.play(cmd)
        return
      case 'fade-out':
      case 'stop':
      case 'skip': {
        if (this.listing.has(cmd.instanceId)) {
          // Nothing is playing yet: its play is dropped when the listing comes back. A skip is moot.
          if (cmd.kind !== 'skip') this.dropListing(cmd.instanceId)
          return
        }
        const key = this.live.get(cmd.instanceId)
        const e = key === undefined ? undefined : this.entries.get(key)
        if (e) this.deliver(e, cmd)
        return
      }
      case 'stop-all':
        this.live.clear()
        this.listing.clear()
        for (const e of this.entries.values()) {
          e.live.clear()
          // Anything still queued belongs to instances the engine just dropped.
          e.queue = []
          this.deliver(e, cmd)
        }
        return
      case 'preload':
        this.preload(cmd.cueIds)
        return
    }
  }

  /**
   * The single path from players to the engine: a `media.event` is forwarded only when it comes
   * from the window the instance was routed to (`senderKey` is that window's role) and the
   * instance is still live there. Anything else (another window, a stale or unknown instance, a
   * window that was already replaced) is dropped. Returns whether it was forwarded.
   */
  onPlayerEvent(event: MediaEvent, senderKey: string | null): boolean {
    const key = this.live.get(event.instanceId)
    if (key === undefined) return false // finished, failed by us, or never routed
    if (senderKey !== key) {
      this.deps.log.warn(`ignored a media.event ${event.kind} for ${event.instanceId} from ${senderKey ?? 'an unknown sender'} (it plays in ${key})`)
      return false
    }
    if (isTerminal(event)) {
      this.live.delete(event.instanceId)
      this.entries.get(key)?.live.delete(event.instanceId)
    }
    this.deps.emit(event)
    return true
  }

  /**
   * Probe a file through the audio window's media elements. Never rejects. Queued until the audio
   * window is ready (also before the windows are opened, and while it is being recreated); bounded
   * by ProbeQueue's attempts.
   */
  probe(url: string, kind: MediaKind): Promise<ProbeResult> {
    return this.probeQueue.probe(url, kind)
  }

  onProbeResult(result: SendRequest<'media.probeResult'>): void {
    this.probeQueue.onResult(result)
  }

  /** Instance ids currently routed to `key` (tests and diagnostics). */
  liveIn(key: string): string[] {
    return [...(this.entries.get(key)?.live ?? [])]
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const t of this.deferred) this.deps.clock.clearTimeout(t)
    this.deferred.clear()
    this.probeQueue.dispose()
    for (const e of this.entries.values()) {
      this.clearTimers(e)
      const win = e.win
      e.win = null
      e.state = 'down'
      win?.close()
    }
    this.entries.clear()
    this.live.clear()
  }

  // ------------------------------------------------------------------ commands

  private play(cmd: Extract<MediaCommand, { kind: 'play' }>): void {
    const { cue, instanceId } = cmd
    if (cue.type === 'playlist') {
      this.playPlaylist(cmd, cue)
      return
    }
    const key = cue.type === 'audio' ? AUDIO_KEY : outputKey(cue.outputId)
    const e = this.entries.get(key)
    if (!e || e.removed) {
      this.failLater(instanceId, cue.type === 'video' ? `Video output "${cue.outputId}" does not exist` : 'The audio window is not available')
      return
    }
    if (cue.media === null) {
      this.failLater(instanceId, 'No media file')
      return
    }
    const url = this.deps.urlFor(cue.media)
    if (url === null) {
      this.failLater(instanceId, `Media file cannot be played: ${cue.media.path} (missing, unsaved show, or not a supported ${cue.media.kind} file)`)
      return
    }
    this.live.set(instanceId, key)
    e.live.add(instanceId)
    this.deliver(e, { ...cmd, cue: this.effectiveCue(cue), url })
  }

  /**
   * A playlist: list its folder first (main allows exactly the files it finds), then send the play
   * with the tracks to the audio window. The instance counts as routed meanwhile, so a fade-out or
   * stop cancels it and a window that dies fails it; the wait is added to its `lateByMs`.
   */
  private playPlaylist(cmd: Extract<MediaCommand, { kind: 'play' }>, cue: PlaylistCue): void {
    const { instanceId } = cmd
    const e = this.entries.get(AUDIO_KEY)
    if (!e || e.removed) {
      this.failLater(instanceId, 'The audio window is not available')
      return
    }
    if (cue.folder === null) {
      this.failLater(instanceId, 'No folder chosen')
      return
    }
    if (this.deps.playlistTracks === undefined) {
      this.failLater(instanceId, 'Playlists cannot be played here')
      return
    }
    this.live.set(instanceId, AUDIO_KEY)
    e.live.add(instanceId)
    this.listing.set(instanceId, AUDIO_KEY)
    const at = this.deps.clock.now()
    void this.deps.playlistTracks(cue.folder).then(
      (r) => this.listed(cmd, cue, at, r),
      (err: unknown) => this.listed(cmd, cue, at, { ok: false, error: err instanceof Error ? err.message : String(err) }),
    )
  }

  private listed(cmd: Extract<MediaCommand, { kind: 'play' }>, cue: PlaylistCue, at: number, r: { ok: true; tracks: PlaylistTrack[] } | { ok: false; error: string }): void {
    const { instanceId } = cmd
    // Stopped, faded, failed with its window or swept by stop-all while the folder was read.
    if (this.disposed || !this.listing.delete(instanceId) || this.live.get(instanceId) !== AUDIO_KEY) return
    const e = this.entries.get(AUDIO_KEY)
    if (!e || e.removed || !e.live.has(instanceId)) return
    if (!r.ok || r.tracks.length === 0) {
      this.failInstance(e, instanceId, !r.ok ? `Playlist folder: ${r.error}` : `The playlist folder has no audio files: ${cue.folder ?? ''}`)
      return
    }
    const waited = Math.max(0, this.deps.clock.now() - at)
    this.deliver(e, { ...cmd, cue: this.effectiveCue(cue), url: null, tracks: r.tracks, lateByMs: cmd.lateByMs + waited })
  }

  /** A playlist still being listed is stopped: nothing played, so it is simply over. */
  private dropListing(instanceId: string): void {
    const key = this.listing.get(instanceId)
    this.listing.delete(instanceId)
    this.live.delete(instanceId)
    if (key !== undefined) this.entries.get(key)?.live.delete(instanceId)
    this.emitLater({ kind: 'stopped', instanceId })
  }

  /** Audio cues and playlists carry the device actually to use: the cue's own, else the show's, else null (system default). */
  private effectiveCue<C extends AudioCue | VideoCue | PlaylistCue>(cue: C): C {
    if (cue.type === 'video' || cue.outputDeviceId !== null) return cue
    return { ...cue, outputDeviceId: this.deps.show().settings.audioOutputDeviceId }
  }

  private preload(cueIds: readonly string[]): void {
    const byId = new Map<string, Cue>()
    for (const scene of this.deps.show().scenes) for (const c of scene.cues) byId.set(c.id, c)
    const perKey = new Map<string, PreloadItem[]>()
    for (const id of cueIds) {
      const cue = byId.get(id)
      if (!cue || !isMediaCue(cue) || cue.media === null) continue
      const url = this.deps.urlFor(cue.media)
      if (url === null) continue
      const key = cue.type === 'audio' ? AUDIO_KEY : outputKey(cue.outputId)
      const list = perKey.get(key) ?? []
      list.push({ cueId: id, cue: this.effectiveCue(cue), url })
      perKey.set(key, list)
    }
    for (const e of this.entries.values()) {
      const items = perKey.get(e.key) ?? []
      const cmd: RendererMediaCommand = { kind: 'preload', cueIds: items.map((i) => i.cueId), items }
      e.lastPreload = cmd
      this.deliver(e, cmd)
    }
  }

  private deliver(e: Entry, cmd: RendererMediaCommand): void {
    if (e.state === 'ready' && e.win) {
      try {
        e.win.send(cmd)
      } catch (err) {
        this.deps.log.error(`could not send ${cmd.kind} to ${e.label}`, err)
        if (cmd.kind === 'play') this.failInstance(e, cmd.instanceId, `Could not reach the ${e.label}`)
        else if (cmd.kind === 'stop' || cmd.kind === 'fade-out' || cmd.kind === 'stop-all') this.onGone(e, `could not receive ${cmd.kind}`)
      }
      return
    }
    if (cmd.kind === 'preload') {
      // Only the latest preload matters; it is sent first once the window is ready.
      e.queue = e.queue.filter((q) => q.cmd.kind !== 'preload')
      return
    }
    if (e.queue.length >= MAX_QUEUE) {
      if (cmd.kind === 'stop' && cancelQueuedPlay(e.queue, cmd.instanceId)) {
        e.live.delete(cmd.instanceId)
        this.live.delete(cmd.instanceId)
        this.emitLater({ kind: 'stopped', instanceId: cmd.instanceId })
        return
      }
      this.deps.log.error(`${e.label} is not ready and its queue is full; refusing ${cmd.kind}`)
      if (cmd.kind === 'play') this.failInstance(e, cmd.instanceId, `The ${e.label} is not ready`)
      return
    }
    e.queue.push({ cmd, at: this.deps.clock.now() })
  }

  // ------------------------------------------------------------------ windows

  private ensure(spec: WindowSpec, label: string, output: VideoOutput | null, placement: Placement | null): void {
    const e: Entry = {
      key: spec.key,
      label,
      output,
      placement,
      win: null,
      state: 'down',
      queue: [],
      live: new Set(),
      lastPreload: null,
      failures: 0,
      readyAt: null,
      loadTimer: null,
      recreateTimer: null,
      hangTimer: null,
      removed: false,
    }
    this.entries.set(spec.key, e)
    this.create(e, spec)
  }

  private create(e: Entry, spec: WindowSpec): void {
    if (this.disposed || e.removed) return
    e.state = 'loading'
    e.readyAt = null
    let win: PlayerWindow | null = null
    const current = () => win !== null && e.win === win
    const events: PlayerWindowEvents = {
      ready: () => {
        if (current()) this.onReady(e)
      },
      lost: (reason) => {
        if (current()) this.onLost(e, reason)
      },
      gone: (reason) => {
        if (current()) this.onGone(e, reason)
      },
      unresponsive: () => {
        if (!current() || e.hangTimer !== null) return
        this.deps.log.warn(`${e.label} is not responding`)
        e.hangTimer = this.deps.clock.setTimeout(() => {
          e.hangTimer = null
          if (current()) this.onGone(e, `stopped responding for ${UNRESPONSIVE_LIMIT_MS / 1000} s`)
        }, UNRESPONSIVE_LIMIT_MS)
      },
      responsive: () => {
        if (!current() || e.hangTimer === null) return
        this.deps.clock.clearTimeout(e.hangTimer)
        e.hangTimer = null
        this.deps.log.info(`${e.label} is responding again`)
      },
    }
    try {
      win = this.deps.createWindow(spec, events)
    } catch (err) {
      this.deps.log.error(`could not create the ${e.label}`, err)
      e.state = 'down'
      this.failAll(e, `Could not open the ${e.label}`)
      this.scheduleRecreate(e)
      return
    }
    e.win = win
    this.armLoadTimer(e)
  }

  private armLoadTimer(e: Entry): void {
    if (e.loadTimer !== null) this.deps.clock.clearTimeout(e.loadTimer)
    e.loadTimer = this.deps.clock.setTimeout(() => {
      e.loadTimer = null
      if (e.state !== 'loading' || e.win === null) return
      this.deps.log.error(`${e.label} did not load within ${LOAD_TIMEOUT_MS} ms; recreating it`)
      if (e.key === AUDIO_KEY) this.probeQueue.windowLost()
      const win = e.win
      e.win = null
      e.state = 'down'
      this.clearTimers(e)
      try {
        win.close()
      } catch (err) {
        this.deps.log.error(`could not close the timed-out ${e.label}`, err)
      }
      this.failAll(e, `The ${e.label} did not load`)
      this.scheduleRecreate(e)
    }, LOAD_TIMEOUT_MS)
  }

  private onReady(e: Entry): void {
    if (e.loadTimer !== null) this.deps.clock.clearTimeout(e.loadTimer)
    e.loadTimer = null
    e.state = 'ready'
    e.readyAt = this.deps.clock.now()
    const win = e.win
    if (!win) return
    const now = this.deps.clock.now()
    const queued = e.queue
    e.queue = []
    if (e.lastPreload) this.deliver(e, e.lastPreload)
    for (const q of queued) {
      const cmd = q.cmd.kind === 'play' ? { ...q.cmd, lateByMs: q.cmd.lateByMs + Math.max(0, now - q.at) } : q.cmd
      this.deliver(e, cmd)
      if (e.win !== win) return
    }
    if (e.key === AUDIO_KEY) this.probeQueue.ready((req) => win.probe(req))
  }

  private onLost(e: Entry, reason: string): void {
    if (e.key === AUDIO_KEY) this.probeQueue.windowLost()
    this.deps.log.warn(`${e.label} lost its page (${reason})`)
    this.failAll(e, `The ${e.label} reloaded (${reason})`)
    e.state = 'loading'
    this.armLoadTimer(e)
  }

  private onGone(e: Entry, reason: string): void {
    if (e.key === AUDIO_KEY) this.probeQueue.windowLost()
    this.deps.log.error(`${e.label} is gone (${reason}); recreating it`)
    const win = e.win
    e.win = null
    e.state = 'down'
    this.clearTimers(e)
    this.failAll(e, `The ${e.label} ${reason}`)
    if (e.readyAt !== null && this.deps.clock.now() - e.readyAt >= STABLE_AFTER_MS) e.failures = 0
    // A crashed renderer leaves its BrowserWindow behind: close it before opening the new one.
    try {
      win?.close()
    } catch (err) {
      this.deps.log.error(`could not close the dead ${e.label}`, err)
    }
    this.scheduleRecreate(e)
  }

  private scheduleRecreate(e: Entry): void {
    if (this.disposed || e.removed || e.recreateTimer !== null) return
    const delay = Math.min(RECREATE_MAX_MS, RECREATE_BASE_MS * 2 ** e.failures)
    e.failures++
    e.recreateTimer = this.deps.clock.setTimeout(() => {
      e.recreateTimer = null
      if (this.disposed || e.removed || e.win !== null) return
      const spec: WindowSpec =
        e.output === null
          ? { key: e.key, kind: 'audio' }
          : { key: e.key, kind: 'output', output: e.output, placement: e.placement ?? placeOutput(e.output, this.deps.displays()), index: this.outputIndex(e.output.id) }
      this.create(e, spec)
    }, delay)
  }

  private remove(e: Entry, reason: string): void {
    e.removed = true
    this.entries.delete(e.key)
    this.clearTimers(e)
    this.failAll(e, reason)
    const win = e.win
    e.win = null
    e.state = 'down'
    win?.close()
  }

  private clearTimers(e: Entry): void {
    if (e.hangTimer !== null) this.deps.clock.clearTimeout(e.hangTimer)
    e.hangTimer = null
    if (e.loadTimer !== null) this.deps.clock.clearTimeout(e.loadTimer)
    if (e.recreateTimer !== null) this.deps.clock.clearTimeout(e.recreateTimer)
    e.loadTimer = null
    e.recreateTimer = null
  }

  private outputIndex(outputId: string): number {
    return Math.max(0, this.deps.show().videoOutputs.findIndex((o) => o.id === outputId))
  }

  private warnMissingDisplay(output: VideoOutput, placement: Placement): void {
    const missing = placement.missingDisplayId
    if (this.warnedMissing.get(output.id) === missing) return
    this.warnedMissing.set(output.id, missing)
    if (missing !== null) {
      this.deps.log.warn(`display ${missing} for output "${output.name}" is not connected; showing it as a window on the primary display until it is`)
    }
  }

  // ------------------------------------------------------------------ errors

  /** Report errors for everything the window was playing or about to play. */
  private failAll(e: Entry, message: string): void {
    const ids = new Set(e.live)
    for (const q of e.queue) if (q.cmd.kind === 'play') ids.add(q.cmd.instanceId)
    e.queue = []
    for (const id of ids) this.failInstance(e, id, message)
  }

  private failInstance(e: Entry, instanceId: string, message: string): void {
    e.live.delete(instanceId)
    this.live.delete(instanceId)
    this.listing.delete(instanceId)
    this.failLater(instanceId, message)
  }

  private failLater(instanceId: string, message: string): void {
    this.deps.log.warn(`media error for ${instanceId}: ${message}`)
    this.emitLater({ kind: 'error', instanceId, message })
  }

  private emitLater(event: MediaEvent): void {
    const t = this.deps.clock.setTimeout(() => {
      this.deferred.delete(t)
      this.deps.emit(event)
    }, 0)
    this.deferred.add(t)
  }
}

export function outputTitle(output: Pick<VideoOutput, 'name'>): string {
  return `${output.name} - Cue Control output`
}
