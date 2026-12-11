// Everything the operator can do, in one place: transport, file actions, edits and selection.
// Components call these; they never talk to window.cue or the session directly for actions.

import type { EngineStatus } from '../../../shared/engine'
import { invokeErrorMessage as message } from './invokeError'
import type { CueApi, EventPayloads, MenuCommand, MidiStatus, MidiTestResult, ReprobeResult, ShowState } from '../../../shared/ipc'
import type { ProblemContext } from '../../../shared/problems'
import { parseSpotifyLink, type SpotifyConnectResult, type SpotifyStatus, type SpotifyTestResult } from '../../../shared/spotify'
import { isTyping } from '../shortcuts'
import { cuePath, isMediaCue, type Cue, type CueType, type MediaKind, type MediaRef, type MidiCue, type Scene, type ScriptAnchor, type Show, type SpotifyCue } from '../../../shared/schema'
import { copyCues, pasteCues, readClipboard } from '../model/clipboard'
import { cueLabel } from '../model/describe'
import { basename, formatMs } from '../model/format'
import { firstEnabledStepIndex, goPlan, nextGoReleaseLabels, type GoPlan } from '../model/steps'
import * as E from '../model/edits'
import { placementFor } from '../model/script'
import { createFrameFeed, type FrameFeed } from './frames'
import { ScriptController } from './script'
import { ShowSession, stableJson } from './session'
import { createStore, type Store } from './store'
import { createStatusStore, createUiStore, indexStatus, saveLayout, type ConfirmRequest, type Layout, type MediaAction, type Mode, type PlaylistListing, type StatusState, type UiState } from './ui'


/** A cue added at a point of the script: it goes in the cue list in script order (placementFor). */
export interface CuePlacement {
  script: ScriptAnchor
}

export class Controller {
  readonly session: ShowSession
  readonly ui: Store<UiState> = createUiStore()
  readonly status: Store<StatusState> = createStatusStore()
  /** The MIDI output as main last reported it; null until the first report. */
  readonly midi: Store<MidiStatus | null> = createStore<MidiStatus | null>(null)
  /** This computer's Spotify connection as main last reported it; null until the first report. */
  readonly spotify: Store<SpotifyStatus | null> = createStore<SpotifyStatus | null>(null)
  /** Playlist and album names by `spotify:` URI, as far as main could look them up (null: unknown). */
  readonly spotifyNames: Store<Readonly<Record<string, string | null>>> = createStore<Readonly<Record<string, string | null>>>({})
  private problemContext: ProblemContext = {}
  private spotifyLookup: Promise<void> | null = null
  private toastSeq = 0
  private clipboard: { text: string; filePath: string | null } | null = null
  private lastPlayheadScene: string | null = null
  private masterTimer: ReturnType<typeof setTimeout> | null = null
  private masterPending: number | null = null

  readonly frames: FrameFeed
  /** The script pane: its document, preferences and cue marks. */
  readonly scripts: ScriptController

  constructor(
    readonly api: CueApi,
    initial: ShowState,
  ) {
    this.frames = createFrameFeed(api)
    this.session = new ShowSession(initial, {
      replace: (show) => api.invoke('show.replace', show),
      mapMediaPaths: (paths, from, to) => api.invoke('show.mapMediaPaths', { paths, from, to }).catch((err: unknown) => {
        throw new Error(message(err), { cause: err })
      }),
    })
    this.ui.set((u) => ({ ...u, sceneId: initial.show.scenes[0]?.id ?? null }))
    this.scripts = new ScriptController(this, api)
  }

  /** Wire main's events. Returns an unsubscribe. */
  connect(): () => void {
    const offs = [
      this.api.on('show.changed', (state) => this.showChanged(state)),
      this.api.on('show.dirty', ({ dirty }) => this.session.onDirty(dirty)),
      // Main is deciding whether closing needs Save / Don't Save: send pending edits first.
      this.api.on('show.flushRequest', ({ requestId }) => {
        // A half-typed field counts: commit it first, as Ctrl+S does.
        this.commitTyping()
        void this.session.flush().then(
          (inSync) => this.api.send('show.flushed', { requestId, unapplied: !inSync && this.session.store.get().blocked }),
          () => this.api.send('show.flushed', { requestId, unapplied: this.session.store.get().blocked }),
        )
      }),
      this.api.on('engine.status', (s) => this.onStatus(s)),
      this.api.on('menu.command', ({ command }) => this.runMenu(command)),
      this.api.on('midi.status', (s) => this.onMidiStatus(s)),
      this.api.on('spotify.status', (s) => this.onSpotifyStatus(s)),
      this.reportPending(),
      this.scripts.connect(),
    ]
    void this.checkMedia()
    this.api.invoke('midi.status').then(
      (s) => {
        // A main without the MIDI slice (older test doubles) answers nothing.
        if (s !== undefined) this.onMidiStatus(s)
      },
      (err: unknown) => this.error(`Could not read the MIDI output's state: ${message(err)}`),
    )
    this.api.invoke('spotify.status').then(
      (s) => {
        // A main without the Spotify slice (older test doubles) answers nothing.
        if (s !== undefined) this.onSpotifyStatus(s)
      },
      (err: unknown) => this.error(`Could not read the Spotify connection: ${message(err)}`),
    )
    this.api.invoke('transport.status').then(
      (s) => this.onStatus(s),
      (err: unknown) => this.error(`Could not read the engine status: ${message(err)}`),
    )
    return () => offs.forEach((off) => off())
  }

  /** Main's `show.changed`. */
  showChanged(state: EventPayloads['show.changed']): void {
    const generation = this.session.generation
    this.session.onShowChanged(state)
    if (this.session.generation !== generation) this.afterReset()
    // Main replaced the show without this window asking and drops this window's edits until it hears
    // that the new show was taken. Answered here, in the same step: every edit sent before was for
    // the previous show, every edit sent after is for this one.
    if (state.replaced !== undefined) this.api.send('show.flushed', { requestId: state.replaced, unapplied: false })
  }

  /** Tell main whether this window holds unsent or rejected edits, so a clean close needs no round trip. */
  private reportPending(): () => void {
    let last = ''
    const send = () => {
      const st = this.session.store.get()
      // A text field being typed in holds an edit too: closing must ask this window first.
      const state = { pending: st.pending || this.typing, unapplied: st.blocked, editingText: this.typing }
      const key = `${state.pending}:${state.unapplied}:${state.editingText}`
      if (key === last) return
      last = key
      this.api.send('show.pending', state)
    }
    send()
    this.resendPending = send
    return this.session.store.subscribe(send)
  }

  private typing = false
  private resendPending: () => void = () => undefined

  /** A text field gained or lost the keyboard (the window reports it as pending while typing). */
  setTyping(typing: boolean): void {
    if (this.typing === typing) return
    this.typing = typing
    this.resendPending()
  }

  /** Blur the text field the operator is typing in, so it commits (DraftInput and Notes commit on blur). */
  commitTyping(): void {
    const el = (globalThis as { document?: { activeElement?: unknown } }).document?.activeElement
    if (isTyping(el as EventTarget | null)) (el as { blur(): void }).blur()
  }

  /** The application menu, through the same handlers as the buttons. */
  runMenu(command: MenuCommand): void {
    const typing = isTyping(((globalThis as { document?: { activeElement?: unknown } }).document?.activeElement ?? null))
    switch (command) {
      case 'new':
        this.commitTyping()
        void this.newShow()
        return
      case 'open':
        this.commitTyping()
        void this.openShow()
        return
      case 'save':
      case 'saveAs':
        this.commitTyping()
        void this.save(command === 'saveAs')
        return
      case 'undo':
      case 'redo':
        // In a text field the menu's Undo is the field's own undo.
        if (typing) (globalThis as { document?: { execCommand(c: string): boolean } }).document?.execCommand(command)
        else if (command === 'undo') this.undo()
        else this.redo()
        return
      case 'cut':
      case 'copy':
      case 'paste':
      case 'selectAll': {
        const { dialog, confirm } = this.ui.get()
        if (typing || confirm !== null || (dialog !== null && dialog !== 'monitor')) return
        if (command === 'paste') void this.paste()
        else if (command === 'selectAll') this.selectAll()
        else void this.copySelection(command === 'cut')
        return
      }
      case 'shortcuts':
        this.openDialog('shortcuts')
        return
    }
  }

  private checking: Promise<void> | null = null
  private checkAgain = false

  /**
   * Ask main which media files of the show cannot be read (media.check), so a missing file shows
   * before the show. Runs once at a time; a request while one runs schedules one more.
   */
  checkMedia(): Promise<void> {
    if (this.checking) {
      this.checkAgain = true
      return this.checking
    }
    const run = async () => {
      do {
        this.checkAgain = false
        if (!(await this.session.flush())) return
        try {
          const r = await this.api.invoke('media.check')
          const missing: Record<string, string> = {}
          for (const m of r.missing) missing[m.cueId] = m.path
          // Same result: change nothing (no re-render in the middle of, say, a drag).
          const before = this.ui.get().missingMedia
          const same = Object.keys(before).length === Object.keys(missing).length && Object.entries(missing).every(([k, v]) => Object.hasOwn(before, k) && before[k] === v)
          if (!same) this.ui.set((u) => ({ ...u, missingMedia: missing }))
        } catch (err) {
          this.error(`Could not check the media files: ${message(err)}`)
          return
        }
        await this.listPlaylists()
      } while (this.checkAgain)
    }
    const p = run().finally(() => {
      this.checking = null
    })
    this.checking = p
    return p
  }

  /**
   * Ask main what each playlist cue's folder holds (`playlist.list`, folder taken from main's show),
   * for the Inspector's track list, the cue row and the problems. Called from checkMedia, so main
   * already has this window's edits.
   */
  private async listPlaylists(): Promise<void> {
    const cues = this.session.show.scenes.flatMap((s) => s.cues.filter((q) => q.type === 'playlist'))
    const next: Record<string, PlaylistListing> = {}
    await Promise.all(
      cues.map(async (q) => {
        if (q.type !== 'playlist' || q.folder === null) return
        try {
          const r = await this.api.invoke('playlist.list', { cueId: q.id })
          // A main without playlists (older test doubles) answers nothing.
          if (r === undefined || r.folder === null) return
          next[q.id] = r.ok ? { folder: r.folder, tracks: r.tracks, truncated: r.truncated, error: null } : { folder: r.folder, tracks: [], truncated: false, error: r.error }
        } catch (err) {
          next[q.id] = { folder: q.folder, tracks: [], truncated: false, error: message(err) }
        }
      }),
    )
    const before = this.ui.get().playlists
    if (stableJson(before) !== stableJson(next)) this.ui.set((u) => ({ ...u, playlists: next }))
    // Problems only for answers about the folder each cue has now.
    const counts: Record<string, { tracks: number } | { error: string }> = {}
    for (const q of cues) {
      const l = next[q.id]
      if (q.type !== 'playlist' || l === undefined || l.folder !== q.folder) continue
      counts[q.id] = l.error !== null ? { error: l.error } : { tracks: l.tracks.length }
    }
    this.session.setProblemContext({ playlists: counts })
  }

  private afterReset(): void {
    void this.checkMedia()
    void this.lookupSpotifyNames()
    // Another show (or the same file opened again): read its script afresh.
    void this.scripts.load()
    const show = this.session.show
    const playScene = this.status.get().status?.playhead?.sceneId ?? null
    const sceneId = show.scenes.some((s) => s.id === playScene) ? playScene : (show.scenes[0]?.id ?? null)
    this.ui.set((u) => ({ ...u, sceneId, selection: [], anchor: null, focus: null }))
  }

  private onMidiStatus(status: MidiStatus): void {
    this.midi.set(status)
    // "Not connected" problems are only known while the MIDI host is up and has reported its ports.
    this.problemContext = { ...this.problemContext, midiOutputs: status.host === 'ready' ? status.outputs : null }
    this.session.setProblemContext(this.problemContext)
  }

  private onSpotifyStatus(status: SpotifyStatus): void {
    const was = this.spotify.get()?.state
    this.spotify.set(status)
    this.problemContext = { ...this.problemContext, spotify: { clientId: status.clientId !== null, connected: status.state === 'connected' } }
    this.session.setProblemContext(this.problemContext)
    if (status.state === 'connected' && was !== 'connected') void this.lookupSpotifyNames()
  }

  /** Ask main for the names of the show's playlists and albums it does not know yet (for the cue list). */
  async lookupSpotifyNames(): Promise<void> {
    if (this.spotify.get()?.state !== 'connected') return
    if (this.spotifyLookup !== null) return this.spotifyLookup
    const known = this.spotifyNames.get()
    const uris = new Set<string>()
    for (const s of this.session.show.scenes) {
      for (const q of s.cues) {
        if (q.type !== 'spotify') continue
        const link = parseSpotifyLink(q.playlist)
        if (link !== null && !Object.hasOwn(known, link.uri)) uris.add(link.uri)
      }
    }
    if (uris.size === 0) return
    const run = this.api
      .invoke('spotify.lookup', { uris: [...uris].slice(0, 200) })
      .then((names) => this.spotifyNames.set((n) => ({ ...n, ...names })))
      .catch((err: unknown) => this.error(`Could not look up Spotify playlist names: ${message(err)}`))
      .finally(() => (this.spotifyLookup = null))
    this.spotifyLookup = run
    return run
  }

  async setSpotifyClientId(clientId: string): Promise<void> {
    try {
      this.onSpotifyStatus(await this.api.invoke('spotify.setClientId', { clientId }))
    } catch (err) {
      this.error(`Could not save the Spotify Client ID: ${message(err)}`)
    }
  }

  /** Setup's Connect: the browser sign-in (main opens it and waits, at most 3 minutes). */
  async connectSpotify(): Promise<SpotifyConnectResult | null> {
    try {
      const r = await this.api.invoke('spotify.connect')
      this.onSpotifyStatus(r.status)
      return r
    } catch (err) {
      this.error(`Could not connect to Spotify: ${message(err)}`)
      return null
    }
  }

  cancelSpotifyConnect(): void {
    void this.api.invoke('spotify.cancelConnect').catch(() => undefined)
  }

  async disconnectSpotify(): Promise<void> {
    try {
      this.onSpotifyStatus(await this.api.invoke('spotify.disconnect'))
    } catch (err) {
      this.error(`Could not disconnect Spotify: ${message(err)}`)
    }
  }

  async refreshSpotifyDevices(): Promise<void> {
    try {
      this.onSpotifyStatus(await this.api.invoke('spotify.devices'))
    } catch (err) {
      this.error(`Could not list Spotify devices: ${message(err)}`)
    }
  }

  /** The Inspector's "Test on device": play the cue's playlist now without firing it. */
  async testSpotify(cue: SpotifyCue): Promise<SpotifyTestResult> {
    try {
      return await this.api.invoke('spotify.test', { cue })
    } catch (err) {
      return { ok: false, error: message(err) }
    }
  }

  async stopSpotifyTest(): Promise<SpotifyTestResult> {
    try {
      return await this.api.invoke('spotify.testStop')
    } catch (err) {
      return { ok: false, error: message(err) }
    }
  }

  /** Setup's "Refresh": ask the system for its MIDI ports again. */
  async refreshMidi(): Promise<void> {
    try {
      this.onMidiStatus(await this.api.invoke('midi.refresh'))
    } catch (err) {
      this.error(`Could not list MIDI outputs: ${message(err)}`)
    }
  }

  /**
   * The Inspector's "Send" / "Send off": the cue's message (or its note's off) now, without firing
   * the cue, so lighting software can learn it.
   */
  async testMidi(cue: MidiCue, off: boolean): Promise<MidiTestResult> {
    try {
      return await this.api.invoke('midi.test', { message: cue.message, outputName: cue.outputName, off })
    } catch (err) {
      return { ok: false, error: message(err) }
    }
  }

  private onStatus(status: EngineStatus): void {
    const prev = this.status.get().status
    this.status.set(indexStatus(status))
    this.trackFileProblems(status)
    const scene = status.playhead?.sceneId ?? null
    if (scene !== null && scene !== this.lastPlayheadScene) {
      // Follow standby into a new scene when the operator was looking where standby was, or always in Show mode.
      const u = this.ui.get()
      if (u.mode === 'show' || u.sceneId === this.lastPlayheadScene || u.sceneId === null || prev === null) {
        this.selectScene(scene)
      }
    }
    this.lastPlayheadScene = scene
  }

  private seenErrors = new Set<string>()

  /** Remember media cues whose file failed to play; forget once the cue plays or its file changes. */
  private trackFileProblems(status: EngineStatus): void {
    const show = this.session.show
    let next: Record<string, { path: string; message: string }> | null = null
    const current = this.ui.get().fileProblems
    for (const e of status.errors) {
      const key = `${e.instanceId}@${e.atMs}`
      if (this.seenErrors.has(key)) continue
      this.seenErrors.add(key)
      if (e.warning === true) continue // the cue is playing: nothing is wrong with its file
      const cue = E.findCue(show, e.cueId)
      if (!cue || !isMediaCue(cue) || !cue.media) continue
      next ??= { ...current }
      next[e.cueId] = { path: cue.media.path, message: e.message }
    }
    for (const i of status.instances) {
      if ((i.state === 'running' || i.state === 'fading-in') && i.error === null && Object.hasOwn(next ?? current, i.cueId)) {
        next ??= { ...current }
        delete next[i.cueId]
      }
    }
    if (next !== null) {
      const problems = next
      this.ui.set((u) => ({ ...u, fileProblems: problems }))
    }
  }

  /** The recorded file problem of a cue, if its file is still the one that failed. */
  fileProblem(cue: Cue): { path: string; message: string } | null {
    if (!isMediaCue(cue) || !cue.media) return null
    const p = Object.hasOwn(this.ui.get().fileProblems, cue.id) ? this.ui.get().fileProblems[cue.id] : undefined
    return p && p.path === cue.media.path ? p : null
  }

  // ---------- messages ----------

  /** A short message in the corner. Identical messages already showing are not repeated. */
  toast(text: string, kind: 'info' | 'error' = 'info'): void {
    if (this.ui.get().toasts.some((t) => t.text === text)) return
    const id = ++this.toastSeq
    this.ui.set((u) => ({ ...u, toasts: [...u.toasts.slice(-3), { id, kind, text }] }))
    setTimeout(() => this.dismissToast(id), kind === 'info' ? 5_000 : 12_000)
  }

  error(text: string): void {
    this.toast(text, 'error')
  }

  dismissToast(id: number): void {
    this.ui.set((u) => ({ ...u, toasts: u.toasts.filter((t) => t.id !== id) }))
  }

  dismissEngineError(key: string): void {
    this.ui.set((u) => ({ ...u, dismissedErrors: [...u.dismissedErrors.slice(-50), key] }))
  }

  ask(req: ConfirmRequest): void {
    this.ui.set((u) => ({ ...u, confirm: req }))
  }

  closeConfirm(): void {
    this.ui.set((u) => ({ ...u, confirm: null }))
  }

  private run(p: Promise<unknown>, what: string): Promise<void> {
    return p.then(
      () => undefined,
      (err: unknown) => this.error(`${what}: ${message(err)}`),
    )
  }

  // ---------- transport ----------

  private launchEpoch = 0

  /**
   * Send pending edits and confirm main runs exactly the show on screen. When main rejected the
   * working copy, refuse: acting would run (or save) a show the operator is not looking at.
   */
  async ready(action: string): Promise<boolean> {
    const document = this.session.generation
    const applied = await this.session.flush()
    if (this.session.generation !== document) {
      this.error(`${action} was not sent because the show changed.`)
      return false
    }
    if (applied) return true
    this.error(`${action} was not sent: the show on screen has not been applied to the running show. Fix or undo the rejected change shown in the red bar first.`)
    return false
  }

  /** What one GO would do right now; the GO button and Space both follow it. */
  goPlan(): GoPlan {
    const st = this.status.get()
    return goPlan(this.session.show, st.status?.playhead ?? null, nextGoReleaseLabels(st.status?.instances ?? []))
  }

  async go(): Promise<void> {
    if (!this.goPlan().enabled) return
    const epoch = this.launchEpoch
    if (!(await this.ready('GO'))) return
    if (epoch !== this.launchEpoch) return
    await this.run(this.api.invoke('transport.go'), 'GO failed')
  }

  async fire(cueId: string): Promise<void> {
    const epoch = this.launchEpoch
    if (!(await this.ready('Fire'))) return
    if (epoch !== this.launchEpoch) return
    await this.run(this.api.invoke('transport.fire', { cueId }), 'Could not fire the cue')
  }

  async setStandby(cueId: string | null): Promise<void> {
    if (!(await this.ready('Set standby'))) return
    await this.run(this.api.invoke('transport.setPlayhead', { cueId }), 'Could not set standby')
  }

  fadeAll(): Promise<void> {
    this.launchEpoch++
    return this.run(this.api.invoke('transport.stopAll'), 'Fade all out failed')
  }

  panic(): Promise<void> {
    this.launchEpoch++
    return this.run(this.api.invoke('transport.panic'), 'Panic cut failed')
  }

  release(instanceId: string): Promise<void> {
    return this.run(this.api.invoke('transport.release', { instanceId, manualFade: true }), 'Could not fade the cue out')
  }

  stop(instanceId: string): Promise<void> {
    return this.run(this.api.invoke('transport.stop', { instanceId }), 'Could not cut the cue')
  }

  /** A playlist's Skip: crossfade to its next track (ignored once it is fading out). */
  skip(instanceId: string): Promise<void> {
    return this.run(this.api.invoke('transport.skip', { instanceId }), 'Could not skip the track')
  }

  /** Light master, throttled to ~30 updates a second while a fader is dragged. */
  setLightMaster(level: number): void {
    this.masterPending = level
    if (this.masterTimer !== null) return
    const sendNow = () => {
      const v = this.masterPending
      this.masterPending = null
      if (v === null) {
        this.masterTimer = null
        return
      }
      void this.run(this.api.invoke('transport.setLightMaster', { level: v }), 'Could not set the light master')
      this.masterTimer = setTimeout(sendNow, 33)
    }
    sendNow()
  }

  setBlackout(on: boolean): Promise<void> {
    return this.run(this.api.invoke('transport.setBlackout', { on }), 'Could not switch blackout')
  }

  // ---------- file ----------

  /** New and Open replace the running show: never in Show mode, and confirm dropping rejected edits. */
  private async guardSwap(what: string, then: () => Promise<void>): Promise<void> {
    if (!this.editable) {
      this.toast(`Show mode is on: switch to Edit to ${what}.`)
      return
    }
    const document = this.session.generation
    const stillCurrent = () => this.editable && this.session.generation === document
    const applied = await this.session.flush()
    if (!stillCurrent()) return
    if (!applied) {
      this.ask({
        title: 'Drop the changes that were not applied?',
        body: 'The running show never accepted your latest changes (see the red bar). They will be lost.',
        confirmLabel: what === 'start a new show' ? 'Start a new show' : 'Open another show',
        danger: true,
        onConfirm: () => {
          if (stillCurrent()) void then()
        },
      })
      return
    }
    await then()
  }

  newShow(): Promise<void> {
    return this.guardSwap('start a new show', () => this.run(this.api.invoke('show.new'), 'Could not start a new show'))
  }

  openShow(): Promise<void> {
    return this.guardSwap('open a show', () => this.doOpenShow())
  }

  private async doOpenShow(): Promise<void> {
    try {
      const r = await this.api.invoke('show.open')
      if (!r.ok && !r.canceled) this.error(`Could not open the show: ${r.error}`)
    } catch (err) {
      this.error(`Could not open the show: ${message(err)}`)
    }
  }

  async save(as = false): Promise<void> {
    this.commitTyping()
    try {
      const r = await this.session.fileAction('save', () => this.api.invoke(as ? 'show.saveAs' : 'show.save'))
      if (r.ok) this.toast('Saved')
      else if (!r.canceled) this.error(`Could not save: ${r.error}`)
    } catch (err) {
      this.error(`Could not save: ${message(err)}`)
    }
  }

  // ---------- mode, layout ----------

  setMode(mode: Mode): void {
    this.commitTyping()
    this.ui.set((u) => ({ ...u, mode, dialog: mode === 'show' && u.dialog === 'setup' ? null : u.dialog, renamingSceneId: null }))
  }

  get editable(): boolean {
    return this.ui.get().mode === 'edit'
  }

  /** Run an edit only in Edit mode. */
  private edit(fn: (show: Show) => Show, key?: string): boolean {
    if (!this.editable) {
      this.toast('Show mode is on: switch to Edit to change the show.')
      return false
    }
    const parkedWithoutStep = this.parkedWithoutEnabledStep()
    const changed = this.session.edit(fn, key)
    if (changed && parkedWithoutStep !== false) this.standbyOnFirstStep(parkedWithoutStep)
    return changed
  }

  /**
   * A parked scene with no enabled step needs standby when its first usable step appears.
   * Returns that scene's id, null when there is no standby at all, false otherwise.
   */
  private parkedWithoutEnabledStep(): string | null | false {
    const ph = this.status.get().status?.playhead
    if (ph === undefined) return false
    if (ph === null) return null
    if (ph.cueId !== null) return false
    const scene = this.session.show.scenes.find((s) => s.id === ph.sceneId)
    return scene && firstEnabledStepIndex(scene) < 0 ? scene.id : false
  }

  private standbyOnFirstStep(sceneId: string | null): void {
    for (const scene of this.session.show.scenes) {
      if (sceneId !== null && scene.id !== sceneId) continue
      const first = scene.cues[firstEnabledStepIndex(scene)]
      if (!first) continue
      // Automatic, so quiet: if the show on screen is not accepted, the red bar already says so.
      void this.session.flush().then((ok) => (ok ? this.run(this.api.invoke('transport.setPlayhead', { cueId: first.id }), 'Could not set standby') : undefined))
      return
    }
  }

  /** Standby parked at the end of a scene: go back to its first step. */
  standbyToTop(sceneId: string): void {
    this.standbyOnFirstStep(sceneId)
  }

  /** Edits from inspector fields and setup. `key` merges quick repeats (fader drags) into one undo step. */
  change(fn: (show: Show) => Show, key?: string): boolean {
    return this.edit(fn, key)
  }

  setLayout(patch: Partial<Layout>): void {
    this.ui.set((u) => ({ ...u, layout: { ...u.layout, ...patch } }))
    saveLayout(this.ui.get().layout)
  }

  openDialog(dialog: UiState['dialog'], setupTab?: UiState['setupTab']): void {
    if (dialog === 'setup' && !this.editable) {
      this.toast('Show mode is on: switch to Edit to change the setup.')
      return
    }
    this.ui.set((u) => ({ ...u, dialog, setupTab: setupTab ?? u.setupTab }))
  }

  closeDialog(): void {
    this.ui.set((u) => ({ ...u, dialog: null }))
  }

  /** The red bar's recovery: back to what main runs, keeping the selection to cues that still exist. */
  undoToAccepted(): boolean {
    const ok = this.session.undoToAccepted()
    this.pruneSelection()
    return ok
  }

  undo(): void {
    if (!this.editable) return
    if (this.session.undo()) this.pruneSelection()
  }

  redo(): void {
    if (!this.editable) return
    if (this.session.redo()) this.pruneSelection()
  }

  private pruneSelection(): void {
    const show = this.session.show
    this.ui.set((u) => {
      const scene = show.scenes.find((s) => s.id === u.sceneId) ?? show.scenes[0]
      const exists = new Set(scene?.cues.map((c) => c.id))
      const selection = u.selection.filter((id) => exists.has(id))
      return {
        ...u,
        sceneId: scene?.id ?? null,
        selection,
        focus: u.focus !== null && exists.has(u.focus) ? u.focus : (selection[selection.length - 1] ?? null),
        anchor: u.anchor !== null && exists.has(u.anchor) ? u.anchor : null,
      }
    })
  }

  // ---------- scenes ----------

  get scene(): Scene | null {
    const id = this.ui.get().sceneId
    return this.session.show.scenes.find((s) => s.id === id) ?? null
  }

  selectScene(sceneId: string): void {
    this.ui.set((u) => (u.sceneId === sceneId ? u : { ...u, sceneId, selection: [], anchor: null, focus: null }))
  }

  addScene(): void {
    this.commitTyping()
    const show = this.session.show
    const at = show.scenes.findIndex((s) => s.id === this.ui.get().sceneId)
    let created: Scene | null = null
    if (
      this.edit((s) => {
        const r = E.addScene(s, at < 0 ? s.scenes.length - 1 : at)
        created = r.scene
        return r.show
      })
    ) {
      const scene = created as Scene | null
      if (scene) this.ui.set((u) => ({ ...u, sceneId: scene.id, selection: [], focus: null, anchor: null, renamingSceneId: scene.id }))
    }
  }

  renameScene(sceneId: string, name: string): void {
    this.edit((s) => E.updateScene(s, sceneId, { name }))
    this.ui.set((u) => ({ ...u, renamingSceneId: null }))
  }

  startRename(sceneId: string | null): void {
    if (sceneId !== null && !this.editable) return
    this.ui.set((u) => ({ ...u, renamingSceneId: sceneId }))
  }

  setSceneColor(sceneId: string, color: string | null): void {
    this.edit((s) => E.updateScene(s, sceneId, { color }), `scene-color:${sceneId}`)
  }

  setSceneNotes(sceneId: string, notes: string): void {
    this.edit((s) => E.updateScene(s, sceneId, { notes }), `scene-notes:${sceneId}`)
  }

  moveScene(sceneId: string, toIndex: number): void {
    this.edit((s) => E.moveScene(s, sceneId, toIndex))
  }

  deleteScene(sceneId: string): void {
    if (!this.editable) return
    const scene = this.session.show.scenes.find((s) => s.id === sceneId)
    if (!scene) return
    const document = this.session.generation
    const n = scene.cues.length
    this.ask({
      title: `Delete scene “${scene.name || 'Untitled scene'}”?`,
      body: n === 0 ? 'The scene is empty.' : `Its ${n} cue${n === 1 ? '' : 's'} will be deleted with it. You can undo this.`,
      confirmLabel: 'Delete scene',
      danger: true,
      onConfirm: () => {
        if (this.session.generation !== document) return
        const idx = this.session.show.scenes.findIndex((s) => s.id === sceneId)
        if (this.edit((s) => E.deleteScene(s, sceneId))) {
          const scenes = this.session.show.scenes
          const next = scenes[Math.min(idx, scenes.length - 1)]?.id ?? null
          this.ui.set((u) => ({ ...u, sceneId: u.sceneId === sceneId ? next : u.sceneId, selection: [], focus: null, anchor: null }))
        }
      },
    })
  }

  // ---------- selection ----------

  select(cueId: string, opts: { extend?: boolean; toggle?: boolean } = {}): void {
    const scene = this.scene
    this.ui.set((u) => {
      if (opts.toggle) {
        const has = u.selection.includes(cueId)
        const selection = has ? u.selection.filter((id) => id !== cueId) : [...u.selection, cueId]
        return { ...u, selection, anchor: cueId, focus: has ? (selection[selection.length - 1] ?? null) : cueId }
      }
      if (opts.extend && u.anchor !== null && scene) {
        const a = scene.cues.findIndex((c) => c.id === u.anchor)
        const b = scene.cues.findIndex((c) => c.id === cueId)
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a]
          return { ...u, selection: scene.cues.slice(lo, hi + 1).map((c) => c.id), focus: cueId }
        }
      }
      return { ...u, selection: [cueId], anchor: cueId, focus: cueId }
    })
  }

  selectAll(): void {
    const scene = this.scene
    if (!scene) return
    this.ui.set((u) => ({ ...u, selection: scene.cues.map((c) => c.id), focus: u.focus ?? scene.cues[0]?.id ?? null }))
  }

  clearSelection(): void {
    this.ui.set((u) => ({ ...u, selection: [], focus: null, anchor: null }))
  }

  /** Arrow-key movement in the cue list. */
  moveFocus(delta: number, extend: boolean): void {
    const scene = this.scene
    if (!scene || scene.cues.length === 0) return
    const u = this.ui.get()
    const cur = scene.cues.findIndex((c) => c.id === u.focus)
    // With no row focused yet, count from just before the first row (down) or after the last (up),
    // so End and PageDown work from a fresh start too.
    const from = cur >= 0 ? cur : delta > 0 ? -1 : scene.cues.length
    const next = Math.max(0, Math.min(scene.cues.length - 1, from + delta))
    const id = (scene.cues[next] as Cue).id
    this.select(id, { extend })
  }

  /** Selected ids that still exist, in show order. */
  selectedIds(): string[] {
    return E.inShowOrder(this.session.show, this.ui.get().selection)
  }

  // ---------- cues ----------

  /**
   * Add a cue after the selection. Audio and video cues start with the native file picker: the cue
   * is created with the picked file (its probed length and size, named after the file), and
   * cancelling the picker adds nothing.
   */
  addCue(type: CueType, mediaKind?: MediaKind, at?: CuePlacement): void {
    if (!this.editable) {
      this.toast('Show mode is on: switch to Edit to change the show.')
      return
    }
    const scene = this.scene
    if (!scene) {
      this.toast('Add a scene first.')
      return
    }
    const lastSelected = this.selectedIds().at(-1)
    const afterCueId = scene.cues.some((cue) => cue.id === lastSelected) ? lastSelected : undefined
    const target = { sceneId: scene.id, afterCueId }
    if (type === 'light' || type === 'midi' || type === 'spotify') {
      this.insertCue(type, null, target, at)
      return
    }
    const generation = this.session.generation
    if (type === 'playlist') {
      // A playlist starts with the folder picker; cancelling it adds nothing.
      void this.whileBusy('add', 'add-playlist', async () => {
        const r = await this.pickFolder()
        if (this.session.generation !== generation) return
        if (r.ok && r.path !== null) {
          this.insertCue(type, null, target, at, r.path)
          void this.checkMedia()
        } else if (!r.ok) this.insertCue(type, null, target, at)
      })
      return
    }
    void this.whileBusy('add', type === 'audio' ? 'add-audio' : 'add-video', async () => {
      const r = await this.pick(mediaKind ?? type)
      if (this.session.generation !== generation) return
      if (r.ok && r.ref !== null) {
        this.insertCue(type, r.ref, target, at)
        void this.checkMedia()
      } else if (!r.ok) this.insertCue(type, null, target, at) // the picker failed: still add the cue, the message says why
    })
  }

  /** True while a media action on this control (`add`, `cue:<id>`) is waiting on main. */
  mediaBusy(key: string): boolean {
    return Object.hasOwn(this.ui.get().mediaBusy, key)
  }

  /**
   * Run a media action that waits on main (a native picker and a probe of up to 16 s) with its
   * control shown busy. A second press of the same control while it runs is ignored; nothing else
   * waits for it (GO, Fade all and editing other cues all go on).
   */
  private async whileBusy(key: string, action: MediaAction, run: () => Promise<void>): Promise<void> {
    if (this.mediaBusy(key)) return
    this.ui.set((u) => ({ ...u, mediaBusy: { ...u.mediaBusy, [key]: action } }))
    try {
      await run()
    } finally {
      this.ui.set((u) => {
        const { [key]: _done, ...rest } = u.mediaBusy
        return { ...u, mediaBusy: rest }
      })
    }
  }

  private insertCue(type: CueType, media: MediaRef | null, target: { sceneId: string; afterCueId?: string | undefined }, placement?: CuePlacement, folder?: string): void {
    // Script placements use the current script order, with the originating scene as a fallback.
    const origin = this.session.show.scenes.find((scene) => scene.id === target.sceneId)
    if (!origin) return
    const spot = placement === undefined ? null : placementFor(this.session.show, placement.script, origin.id)
    const scene = spot === null ? origin : this.session.show.scenes.find((s) => s.id === spot.sceneId)
    if (!scene) return
    const at = scene.cues.findIndex((cue) => cue.id === target.afterCueId)
    if (spot === null && target.afterCueId !== undefined && at < 0) return
    const index = spot !== null ? spot.index : at >= 0 ? at + 1 : scene.cues.length
    let cue: Cue | null = null
    const ok = this.edit((s) => {
      const r0 = E.addCue(s, type, { sceneId: scene.id, index }, media)
      const r = folder === undefined ? r0 : { show: E.updateCue(r0.show, r0.cue.id, (q) => E.withFolder(q, folder)), cue: E.withFolder(r0.cue, folder) }
      cue = r.cue
      if (placement === undefined) return r.show
      const placed = placement.script
      return E.updateCue(r.show, r.cue.id, (q) => ({ ...q, script: placed }))
    })
    const added = cue as Cue | null
    if (!ok || added === null || this.scene?.id !== target.sceneId) return
    const id = added.id
    this.ui.set((u) => ({ ...u, sceneId: scene.id, selection: [id], anchor: id, focus: id }))
  }

  /** Store a picked absolute path relative to the current show when possible. */
  async pathForPickedFile(path: string): Promise<string | null> {
    if (!(await this.session.settled())) return null
    const { filePath } = this.session.store.get()
    if (filePath === null) return path
    const paths = await this.api.invoke('show.mapMediaPaths', { paths: [path], from: null, to: filePath })
    if (!(await this.session.settled())) return null
    // The absolute path remains valid if another Save As moved the show during the mapping.
    return this.session.store.get().filePath === filePath && Object.hasOwn(paths, path) ? paths[path] ?? path : path
  }

  /** The native picker through main (media.pick), with its probe. Never throws. */
  private async pick(kind: MediaKind): Promise<{ ok: true; ref: MediaRef | null } | { ok: false }> {
    try {
      let ref = await this.api.invoke('media.pick', { kind })
      if (ref !== null) {
        const path = await this.pathForPickedFile(ref.path)
        if (path === null) return { ok: true, ref: null }
        if (path !== ref.path) ref = { ...ref, path }
      }
      if (ref !== null && ref.kind !== 'image' && ref.durationMs === null) {
        this.toast(`Added ${ref.path.split(/[\\/]/).pop() ?? 'the file'}, but its length could not be read: the cue plays to the end of the file and then cuts.`)
      }
      return { ok: true, ref }
    } catch (err) {
      this.error(`The file picker failed: ${message(err)}`)
      return { ok: false }
    }
  }

  /** The folder picker through main (playlist.pick), stored like a media path. Never throws. */
  private async pickFolder(): Promise<{ ok: true; path: string | null } | { ok: false }> {
    try {
      const picked = await this.api.invoke('playlist.pick')
      if (picked === null) return { ok: true, path: null }
      return { ok: true, path: await this.pathForPickedFile(picked.path) }
    } catch (err) {
      this.error(`The folder picker failed: ${message(err)}`)
      return { ok: false }
    }
  }

  /** "Choose folder…" in the inspector. Cancelling keeps the old folder. */
  async replaceFolder(cueId: string): Promise<void> {
    const generation = this.session.generation
    await this.whileBusy(`cue:${cueId}`, 'folder', async () => {
      const r = await this.pickFolder()
      if (this.session.generation !== generation) return
      if (r.ok && r.path !== null) this.setPlaylistFolder(cueId, r.path)
    })
  }

  setPlaylistFolder(cueId: string, folder: string): void {
    if (this.edit((s) => E.updateCue(s, cueId, (c) => E.withFolder(c, folder)))) void this.checkMedia()
  }

  /** The playlist's folder read again (after files were added to it, say). */
  refreshPlaylist(): Promise<void> {
    return this.checkMedia()
  }

  /** "Replace file…" in the inspector: the picker again, for an existing cue. Cancelling keeps the old file. */
  async replaceMedia(cueId: string, kind: MediaKind): Promise<void> {
    const generation = this.session.generation
    await this.whileBusy(`cue:${cueId}`, kind === 'image' ? 'image' : 'file', async () => {
      const r = await this.pick(kind)
      if (this.session.generation !== generation) return
      if (r.ok && r.ref !== null) this.setMedia(cueId, r.ref)
    })
  }

  setMedia(cueId: string, ref: MediaRef): void {
    if (this.edit((s) => E.updateCue(s, cueId, (c) => E.withMedia(c, ref)))) {
      this.clearReadError(cueId)
      void this.checkMedia()
    }
  }

  private clearReadError(cueId: string): void {
    if (!Object.hasOwn(this.ui.get().mediaReadErrors, cueId)) return
    this.ui.set((u) => {
      const { [cueId]: _gone, ...rest } = u.mediaReadErrors
      return { ...u, mediaReadErrors: rest }
    })
  }

  /**
   * "Read length again" (media.reprobe): main reads the cue's file from the loaded show again. A
   * changed ref is adopted as one undo step; when the length still cannot be read the inspector
   * says why. A result for a file the cue no longer has is dropped.
   */
  async reprobeMedia(cueId: string): Promise<void> {
    const generation = this.session.generation
    await this.whileBusy(`cue:${cueId}`, 'reprobe', async () => {
      // Main reads the loaded show: let it have this window's latest edits first.
      if (!(await this.session.settled())) return
      if (this.session.generation !== generation) return
      const asked = this.findMedia(cueId)
      if (asked === null) return
      let result: ReprobeResult
      try {
        result = await this.api.invoke('media.reprobe', { cueId })
      } catch (err) {
        result = { ok: false, error: message(err) }
      }
      if (this.session.generation !== generation) return
      const now = this.findMedia(cueId)
      if (now === null || now.path !== asked.path || now.kind !== asked.kind) return
      if (!result.ok) {
        this.setReadError(cueId, now.path, result.error)
        return
      }
      const ref = result.ref
      if (ref.path !== now.path || ref.kind !== now.kind) return
      const changed = ref.durationMs !== now.durationMs || ref.width !== now.width || ref.height !== now.height
      if (changed) {
        this.edit((s) => E.updateCue(s, cueId, (c) => (c.type === 'light' ? c : { ...c, media: ref })))
        void this.checkMedia()
      }
      if (ref.kind !== 'image' && ref.durationMs === null) this.setReadError(cueId, ref.path, result.error ?? 'the file does not say how long it is')
      else {
        this.clearReadError(cueId)
        this.toast(`Read the length of ${basename(ref.path)}: ${formatMs(ref.durationMs ?? 0)}.`)
      }
    })
  }

  private setReadError(cueId: string, path: string, error: string): void {
    this.ui.set((u) => ({ ...u, mediaReadErrors: { ...u.mediaReadErrors, [cueId]: { path, error } } }))
  }

  private findMedia(cueId: string): MediaRef | null {
    for (const sc of this.session.show.scenes) {
      const q = sc.cues.find((c) => c.id === cueId)
      if (q) return isMediaCue(q) ? q.media : null
    }
    return null
  }

  deleteSelection(ids = this.selectedIds()): void {
    if (ids.length === 0 || !this.editable) return
    const deleted = new Set(ids)
    const replaceSelection = this.selectedIds().some((id) => deleted.has(id))
    const scene = this.scene
    const firstIdx = scene ? scene.cues.findIndex((c) => c.id === ids[0]) : -1
    if (this.edit((s) => E.removeCues(s, ids))) {
      if (replaceSelection) {
        const after = this.scene?.cues ?? []
        const next = after[Math.min(Math.max(0, firstIdx), after.length - 1)]?.id ?? null
        this.ui.set((u) => ({ ...u, selection: next ? [next] : [], focus: next, anchor: next }))
      }
      this.toast(`Deleted ${ids.length === 1 ? 'a cue' : `${ids.length} cues`}. Undo brings ${ids.length === 1 ? 'it' : 'them'} back.`)
    }
  }

  duplicateSelection(): void {
    const ids = this.selectedIds()
    if (ids.length === 0) return
    let created: string[] = []
    if (
      this.edit((s) => {
        const r = E.duplicateCues(s, ids)
        created = r.ids
        return r.show
      })
    ) {
      this.ui.set((u) => ({ ...u, selection: created, focus: created[created.length - 1] ?? null, anchor: created[0] ?? null }))
    }
  }

  async copySelection(cut = false): Promise<void> {
    const selection = this.selectedIds()
    const generation = this.session.generation
    if (!(await this.session.settled())) return
    if (this.session.generation !== generation || (cut && !this.editable)) return
    const ids = E.inShowOrder(this.session.show, selection)
    const text = copyCues(this.session.show, ids)
    if (text === null) return
    // In-app clipboard only: the operator window has no system clipboard access (text fields keep
    // their native copy and paste).
    this.clipboard = { text, filePath: this.session.store.get().filePath }
    if (cut) this.deleteSelection(ids)
    else this.toast(`Copied ${ids.length === 1 ? 'a cue' : `${ids.length} cues`}`)
  }

  async paste(): Promise<void> {
    const generation = this.session.generation
    const origin = this.scene
    const sceneId = origin?.id
    const afterCueId = this.selectedIds().at(-1)
    const afterIndex = origin?.cues.findIndex((cue) => cue.id === afterCueId) ?? -1
    // The next cue preserves the insertion point if a pending Cut removes the selection.
    const beforeCueId = afterIndex < 0 ? undefined : origin?.cues[afterIndex + 1]?.id
    // A preceding Copy or Cut waits for the same Save As rebase before publishing its payload.
    if (!(await this.session.settled())) return
    if (this.session.generation !== generation || this.scene?.id !== sceneId) return
    const clipboard = this.clipboard
    if (clipboard === null) {
      this.toast('Nothing to paste: copy cues first.')
      return
    }
    if (sceneId === undefined) return
    const { filePath } = this.session.store.get()

    let paths: Record<string, string> = {}
    if (clipboard.filePath !== filePath) {
      const media = new Set(readClipboard(clipboard.text)?.flatMap((c) => cuePath(c) ?? []))
      if (media.size > 0) {
        try {
          paths = await this.api.invoke('show.mapMediaPaths', { paths: [...media], from: clipboard.filePath, to: filePath })
        } catch (err) {
          this.error(`Could not paste cues: ${message(err)}`)
          return
        }
        if (!(await this.session.settled())) return
      }
    }
    const scene = this.scene
    const current = this.session.store.get()
    if (scene?.id !== sceneId || this.session.generation !== generation || current.filePath !== filePath) return
    const after = scene.cues.findIndex((cue) => cue.id === afterCueId)
    let at = scene.cues.length
    if (after >= 0) at = after + 1
    else if (beforeCueId !== undefined) at = scene.cues.findIndex((cue) => cue.id === beforeCueId)
    if (at < 0) return
    let ids: string[] = []
    if (
      this.edit((s) => {
        const r = pasteCues(s, clipboard.text, scene.id, at, paths)
        if (r === null) return s
        ids = r.ids
        return r.show
      })
    ) {
      this.ui.set((u) => ({ ...u, selection: ids, focus: ids[ids.length - 1] ?? null, anchor: ids[0] ?? null }))
    }
  }

  toggleEnabledSelection(): void {
    const ids = this.selectedIds()
    if (ids.length > 0) this.edit((s) => E.toggleEnabled(s, ids))
  }

  /** Cues dropped on a scene in the sidebar; a no-op for the scene they are already in. */
  dropCuesOnScene(ids: string[], sceneId: string): void {
    const before = this.session.show
    if (E.dropOnScene(before, ids, sceneId) === before) return
    const scene = before.scenes.find((s) => s.id === sceneId)
    const incoming = ids.filter((id) => !scene?.cues.some((c) => c.id === id))
    this.moveCues(incoming, sceneId, scene?.cues.length ?? 0)
  }

  moveCues(ids: string[], sceneId: string, index: number): void {
    if (this.edit((s) => E.moveCues(s, ids, sceneId, index))) {
      const moved = E.inShowOrder(this.session.show, ids)
      if (this.ui.get().sceneId !== sceneId && moved.length > 0) {
        const scene = this.session.show.scenes.find((s) => s.id === sceneId)
        this.toast(`Moved ${moved.length === 1 ? 'a cue' : `${moved.length} cues`} to “${scene?.name ?? ''}”`)
        this.pruneSelection()
      }
    }
  }

  describeCue(cueId: string): string {
    const c = E.findCue(this.session.show, cueId)
    return c ? cueLabel(c) : 'a deleted cue'
  }
}
