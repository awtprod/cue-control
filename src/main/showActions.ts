// New / Open / Save / Save As and the unsaved-changes guard. Electron-free so it can be unit tested:
// the dialogs are injected.

import type { OpenResult, SaveResult, ShowState } from '../shared/ipc'
import { SHOW_FILE_EXTENSION } from '../shared/schema'
import type { Engine } from './engine'
import type { LoadedShow, ShowStore } from './show'

export type UnsavedAnswer = 'save' | 'discard' | 'cancel'
/** Answer to "A show is running. Stop it and open <next>?": stop (dropping unsaved changes), save then stop, or cancel. */
export type StopRunningAnswer = 'stop' | 'save-and-stop' | 'cancel'

export interface ShowDialogs {
  /** Ask for a show file to open; null when cancelled. */
  pickOpenPath(): Promise<string | null>
  /** Ask where to save; null when cancelled. */
  pickSavePath(defaultPath: string): Promise<string | null>
  /** "Save changes to <name>?" with Save / Don't Save / Cancel. */
  /** `detail` replaces the standard explanation (e.g. when some edits were never applied). */
  confirmUnsaved(showName: string, detail?: string): Promise<UnsavedAnswer>
  /**
   * "A show is running. Stop it and open <nextName>?" (nextName null: a new show), or with `closing`
   * "... Stop it and close Cue Control?". When the running show also has unsaved changes (unsavedName
   * set) this is the one question for both; `note` adds a line (edits that were never applied).
   * Default and Escape: cancel.
   */
  confirmStopRunning(q: { nextName: string | null; unsavedName: string | null; closing?: boolean; note?: string }): Promise<StopRunningAnswer>
  /**
   * A saved, idle show whose latest edits were refused or never confirmed: "Close without them?", or
   * with `opening` (the next show's name) "Open <name> without them?". Default: cancel.
   */
  confirmDropUnapplied(note: string, opening?: string): Promise<boolean>
}

/** Why some edits cannot be saved: the show refused them (the control window's red bar says why). */
export const UNAPPLIED_NOTE =
  'Some of your latest changes were never applied to the running show (the red bar in the window says why); they cannot be saved.'

/** The control window said it held edits, then did not confirm them in time (it was busy). */
export const UNCONFIRMED_NOTE =
  'The window was busy and did not confirm your latest changes in time, so they may be missing from the show. Cancel and try again to keep them.'

/** What became of the control window's edits when main asked for them (see closeFlush.ts). */
export interface EditsState {
  /** The window holds edits the show refused. */
  unapplied?: boolean
  /** The window held edits and did not answer in time. */
  unconfirmed?: boolean
}

function editsNote(q: EditsState): string | undefined {
  return q.unapplied === true ? UNAPPLIED_NOTE : q.unconfirmed === true ? UNCONFIRMED_NOTE : undefined
}

export interface ShowActions {
  save(): Promise<SaveResult>
  saveAs(): Promise<SaveResult>
  /** True when the current show may be dropped: it is clean, or the operator saved or discarded it. */
  confirmDiscard(detail?: string): Promise<boolean>
  /** Returns the (possibly unchanged, if cancelled) state. */
  newShow(): Promise<ShowState>
  open(): Promise<OpenResult>
  /**
   * Open a given show file (from the OS: a double-clicked show file), with the same guard and
   * validation as open(). `edits`: what the control window still holds; the question then says so,
   * and a clean, idle show is no longer replaced without asking.
   */
  openPath(path: string, edits?: EditsState): Promise<OpenResult>
  /** True while any cue is live (running, fading or held). */
  isRunning(): boolean
  /**
   * May the control window close? One question at most, covering whatever applies: a running show
   * (stopped on yes), unsaved changes, and edits that were never applied or never confirmed.
   */
  confirmClose(q: EditsState): Promise<boolean>
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The engine as show actions see it: whether anything is live, and stopping it all. */
export type ShowActionsEngine = Pick<Engine, 'stopAll'> & { status(): { instances: readonly unknown[] } }

export function createShowActions(deps: { store: ShowStore; engine: ShowActionsEngine; dialogs: ShowDialogs }): ShowActions {
  const { store, engine, dialogs } = deps

  const saveAs = async (): Promise<SaveResult> => {
    const picked = await dialogs.pickSavePath(store.path() ?? `${store.current().name || 'Untitled show'}${SHOW_FILE_EXTENSION}`)
    if (picked === null || picked === '') return { ok: false, canceled: true }
    const target = picked.endsWith(SHOW_FILE_EXTENSION) ? picked : `${picked}${SHOW_FILE_EXTENSION}`
    try {
      return { ok: true, filePath: await store.saveAs(target) }
    } catch (err) {
      return { ok: false, canceled: false, error: errorMessage(err) }
    }
  }

  const save = async (): Promise<SaveResult> => {
    if (store.path() === null) return saveAs()
    try {
      return { ok: true, filePath: await store.save() }
    } catch (err) {
      return { ok: false, canceled: false, error: errorMessage(err) }
    }
  }

  // A successful save reports its destination, so Open can refresh a pre-save snapshot of that file.
  const askDiscard = async (detail?: string): Promise<boolean | string> => {
    if (!store.isDirty()) return true
    const answer = await dialogs.confirmUnsaved(store.current().name || 'Untitled show', detail)
    if (answer === 'cancel') return false
    if (answer === 'discard') return true
    const saved = await save()
    return saved.ok ? saved.filePath : false
  }
  const confirmDiscard = async (detail?: string): Promise<boolean> => Boolean(await askDiscard(detail))

  // ---- replacing the current show (New, Open, opens from the OS)
  // A running show (live cues) is never stopped without asking, even when it is saved; one question
  // covers both "running" and "unsaved". Idle shows keep the plain unsaved-changes guard.
  const isRunning = (): boolean => engine.status().instances.length > 0
  const confirmReplace = async (nextName: string | null, note?: string): Promise<boolean | string> => {
    if (!isRunning()) {
      if (note === undefined) return askDiscard()
      if (store.isDirty()) return askDiscard(`${note} Save the rest first?`)
      return dialogs.confirmDropUnapplied(note, nextName ?? 'a new show')
    }
    const unsavedName = store.isDirty() ? store.current().name || 'Untitled show' : null
    const answer = await dialogs.confirmStopRunning({ nextName, unsavedName, ...(note === undefined ? {} : { note }) })
    if (answer === 'cancel') return false
    if (answer === 'save-and-stop') {
      const saved = await save()
      return saved.ok ? saved.filePath : false
    }
    return true
  }

  const load = async (path: string) => {
    try {
      // Parse and validate first: a file that fails leaves the running show untouched.
      return { ok: true as const, loaded: await store.load(path) }
    } catch (err) {
      return { ok: false as const, canceled: false as const, error: errorMessage(err) }
    }
  }

  const replace = async (loaded: LoadedShow, confirm: boolean, note?: string): Promise<OpenResult> => {
    const decision = confirm ? await confirmReplace(loaded.show.name, note) : true
    if (!decision) return { ok: false, canceled: true }
    if (decision === loaded.filePath) {
      const saved = await load(loaded.filePath)
      if (!saved.ok) return saved
      loaded = saved.loaded
    }
    engine.stopAll()
    return { ok: true, state: store.adopt(loaded) }
  }

  return {
    save,
    saveAs,
    confirmDiscard,
    async newShow() {
      if (!(await confirmReplace(null))) return store.get()
      engine.stopAll()
      return store.newShow()
    },
    async open() {
      // Idle: the unsaved-changes question comes before the file dialog, as always. Running: the file
      // is picked and validated first, so the question can name it and a bad file stops nothing.
      const wasRunning = isRunning()
      if (!wasRunning && !(await confirmDiscard())) return { ok: false, canceled: true }
      const path = await dialogs.pickOpenPath()
      if (path === null) return { ok: false, canceled: true }
      const result = await load(path)
      if (!result.ok) return result
      return replace(result.loaded, wasRunning || isRunning())
    },
    async openPath(path, edits = {}) {
      const result = await load(path)
      if (!result.ok) return result
      return replace(result.loaded, true, editsNote(edits))
    },
    isRunning,
    async confirmClose(edits) {
      const note = editsNote(edits)
      if (isRunning()) {
        const unsavedName = store.isDirty() ? store.current().name || 'Untitled show' : null
        const answer = await dialogs.confirmStopRunning({ nextName: null, unsavedName, closing: true, ...(note ? { note } : {}) })
        if (answer === 'cancel') return false
        if (answer === 'save-and-stop' && !(await save()).ok) return false
        engine.stopAll()
        return true
      }
      if (store.isDirty()) return confirmDiscard(note ? `${note} Save the rest before closing?` : undefined)
      return note === undefined ? true : dialogs.confirmDropUnapplied(note)
    },
  }
}
