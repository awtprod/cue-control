// The script pane (DESIGN.md 3.4): its preferences (kept on this computer) and the document main
// read for the loaded show. Actions live in ScriptController.

import type { ScriptLoadResult } from '../../../shared/script'
import type { CueApi } from '../../../shared/ipc'
import type { CueType, ScriptAnchor } from '../../../shared/schema'
import * as E from '../model/edits'
import { basename } from '../model/format'
import { followTarget, nextInScene } from '../model/script'
import type { Controller } from './controller'
import { invokeErrorMessage as message } from './invokeError'
import { createStore, type Store } from './store'

export interface ScriptPrefs {
  open: boolean
  /** Pane width in px. */
  width: number
  /** 1 = fit the pane's width (PDF, image) or the normal text size (text, Word). */
  zoom: number
  /** Scroll to the standby cue's mark when standby moves. */
  follow: boolean
  /** Remember the selected script view on this computer, not whether scrolling is active. */
  promptEnabled: boolean
  /** Teleprompter speed in CSS pixels per second. Playback never persists. */
  promptSpeed: number
  /** When Teleprompter mode is active, start at the first running cue in the scene. */
  promptAutoStart: boolean
}

export type ScriptDoc =
  | { status: 'none' }
  | { status: 'loading'; path: string }
  | (ScriptLoadResult & { status: 'ready' | 'error' })

export interface ScriptState extends ScriptPrefs {
  doc: ScriptDoc
  /** Invalidates active or about-to-start scrolling without changing preferences. */
  scrollStopSeq: number
  /** Clicking the script marks the selected cue there (Edit mode). */
  placing: boolean
  /** Bumped to ask the pane to scroll to a cue's mark now (Show in script, Jump to standby). */
  reveal: { cueId: string; seq: number } | null
  /** Which of inspector and script shows when Edit mode has room for only one of them. */
  sideTab: 'inspector' | 'script'
}

export const ZOOM_MIN = 0.5
export const ZOOM_MAX = 3
export const PROMPT_MIN = 10
export const PROMPT_MAX = 160
export const DEFAULT_SCRIPT_PREFS: ScriptPrefs = { open: false, width: 520, zoom: 1, follow: true, promptEnabled: false, promptSpeed: 40, promptAutoStart: true }
const KEY = 'cue-control.script'

function loadPrefs(): ScriptPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(KEY)
    if (!raw) return DEFAULT_SCRIPT_PREFS
    const v = JSON.parse(raw) as Partial<ScriptPrefs>
    const num = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) ? x : d)
    const bool = (x: unknown, d: boolean) => (typeof x === 'boolean' ? x : d)
    const d = DEFAULT_SCRIPT_PREFS
    return { open: bool(v.open, d.open), width: num(v.width, d.width), zoom: Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, num(v.zoom, d.zoom))), follow: bool(v.follow, d.follow), promptEnabled: bool(v.promptEnabled, d.promptEnabled), promptSpeed: Math.min(PROMPT_MAX, Math.max(PROMPT_MIN, num(v.promptSpeed, d.promptSpeed))), promptAutoStart: bool(v.promptAutoStart, d.promptAutoStart) }
  } catch {
    return DEFAULT_SCRIPT_PREFS
  }
}

function savePrefs(s: ScriptPrefs): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify({ open: s.open, width: s.width, zoom: s.zoom, follow: s.follow, promptEnabled: s.promptEnabled, promptSpeed: s.promptSpeed, promptAutoStart: s.promptAutoStart }))
  } catch {
    // Storage can be unavailable; these are only conveniences.
  }
}

export function createScriptStore(): Store<ScriptState> {
  return createStore<ScriptState>({ ...loadPrefs(), doc: { status: 'none' }, scrollStopSeq: 0, placing: false, reveal: null, sideTab: 'script' })
}


export class ScriptController {
  readonly store: Store<ScriptState> = createScriptStore()
  private loadSeq = 0
  private revealSeq = 0

  constructor(
    private readonly c: Controller,
    private readonly api: CueApi,
  ) {}

  /** Keep the document in step with the show's script path. Returns an unsubscribe. */
  connect(): () => void {
    let last = this.c.session.show.script?.path ?? null
    void this.load()
    return this.c.session.store.subscribe(() => {
      const path = this.c.session.show.script?.path ?? null
      if (path === last) return
      last = path
      const doc = this.store.get().doc
      // Already showing that file (a pick sets the document before the show changes).
      if (path !== null && 'path' in doc && doc.path === path && doc.status !== 'loading') return
      void this.load()
    })
  }

  setPrefs(patch: Partial<ScriptPrefs>): void {
    this.store.set((s) => ({ ...s, ...patch }))
    savePrefs(this.store.get())
  }

  stopScroll(): void {
    this.store.set((s) => ({ ...s, scrollStopSeq: s.scrollStopSeq + 1 }))
  }

  toggleOpen(open = !this.store.get().open): void {
    this.setPrefs({ open })
    if (!open) this.setPlacing(false)
  }

  setPlacing(placing: boolean): void {
    if (placing && !this.c.editable) {
      this.c.toast('Show mode is on: switch to Edit to mark cues in the script.')
      return
    }
    this.store.set((s) => (s.placing === placing && (!placing || s.sideTab === 'script') ? s : { ...s, placing, sideTab: placing ? 'script' : s.sideTab }))
  }

  setSideTab(sideTab: ScriptState['sideTab']): void {
    this.store.set((s) => (s.sideTab === sideTab ? s : { ...s, sideTab }))
  }

  /** Scroll the pane to a cue's mark (opening the pane). */
  reveal(cueId: string): void {
    if (!this.store.get().open) this.setPrefs({ open: true })
    this.store.set((s) => ({ ...s, reveal: { cueId, seq: ++this.revealSeq }, sideTab: 'script' }))
  }

  /** Scroll to the mark standby follows (Jump to standby). */
  revealStandby(): void {
    const target = followTarget(this.c.session.show, this.c.status.get().status?.playhead?.cueId ?? null)
    if (target === null) this.c.toast('Standby is not on a cue marked in the script, and no marked cue follows it.')
    else this.reveal(target.cueId)
  }

  /** Read the show's script again (after a show is opened, or the file was edited). */
  async load(): Promise<void> {
    const seq = ++this.loadSeq
    const path = this.c.session.show.script?.path ?? null
    if (path === null) {
      this.store.set((s) => ({ ...s, doc: { status: 'none' }, scrollStopSeq: 0, placing: false }))
      return
    }
    this.store.set((s) => ({ ...s, doc: { status: 'loading', path } }))
    // Main reads the path from its own copy of the show: let it catch up first.
    await this.c.session.flush()
    let r: ScriptLoadResult | null
    try {
      r = (await this.api.invoke('script.load')) ?? null
    } catch (err) {
      r = { ok: false, path, name: basename(path), error: message(err) }
    }
    if (seq !== this.loadSeq) return
    const now = this.c.session.show.script?.path ?? null
    // Main's show was behind (an edit it refused): show what it has, the bar says why.
    if (r === null) this.store.set((s) => ({ ...s, doc: now === null ? { status: 'none' } : { status: 'error', ok: false, path: now, name: basename(now), error: 'The running show has no script yet: the change was not applied' } }))
    else this.store.set((s) => ({ ...s, doc: { ...r, status: r.ok ? 'ready' : 'error' } }))
  }

  /** Open… / Replace…: the native picker through main. The show keeps the script once it reads. */
  async pick(): Promise<void> {
    if (!this.c.editable) {
      this.c.toast('Show mode is on: switch to Edit to choose the script.')
      return
    }
    const generation = this.c.session.generation
    if (!(await this.c.session.settled()) || this.c.session.generation !== generation) return
    let r: ScriptLoadResult | null
    let path: string | null = null
    try {
      r = await this.api.invoke('script.pick')
      if (r?.ok && this.c.session.generation === generation) path = await this.c.pathForPickedFile(r.path)
    } catch (err) {
      if (this.c.session.generation === generation) this.c.error(`The file picker failed: ${message(err)}`)
      return
    }
    if (this.c.session.generation !== generation || r === null) return
    if (!r.ok) {
      this.c.error(`Could not open ${r.name}: ${r.error}.`)
      return
    }
    if (path === null || !this.c.editable) return
    const picked = { ...r, path }
    this.loadSeq++
    this.store.set((s) => ({ ...s, doc: { ...picked, status: 'ready' }, open: true, sideTab: 'script' }))
    savePrefs(this.store.get())
    this.c.change((show) => (show.script?.path === picked.path ? show : { ...show, script: { path: picked.path } }))
  }

  /** Take the script out of the show. Cue marks stay, for a revised script. */
  remove(): void {
    this.c.change((show) => (show.script === null ? show : { ...show, script: null }))
  }

  /** Mark one cue at a point of the script (null: unmark it). */
  place(cueId: string, anchor: ScriptAnchor | null): boolean {
    return this.placeMany([cueId], anchor)
  }

  /** Mark several cues at one point (a dragged tag of several), as one undo step. */
  placeMany(cueIds: readonly string[], anchor: ScriptAnchor | null): boolean {
    return this.c.change((show) => cueIds.reduce((s, id) => E.updateCue(s, id, (q) => (sameAnchor(q.script, anchor) ? q : { ...q, script: anchor })), show))
  }

  /** A click on the script while placing: mark the selected cue there and move on to the next. */
  placeSelectedAt(anchor: ScriptAnchor): void {
    const id = this.c.selectedIds()[0]
    if (id === undefined) {
      this.c.toast('Select a cue in the list first, or add a new cue at this point with the + buttons.')
      return
    }
    if (!this.place(id, anchor)) return
    const next = nextInScene(this.c.session.show, id)
    if (next !== null) this.c.select(next.id)
    else this.setPlacing(false)
  }

  /** Add a cue at a point of the script, in script order in the cue list. */
  addAt(type: CueType, anchor: ScriptAnchor): void {
    this.c.addCue(type, undefined, { script: anchor })
  }
}

function sameAnchor(a: ScriptAnchor | null, b: ScriptAnchor | null): boolean {
  return a === b || (a !== null && b !== null && a.block === b.block && a.y === b.y)
}

