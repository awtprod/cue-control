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
  confirmUnsaved(showName: string): Promise<UnsavedAnswer>
  /**
   * "A show is running. Stop it and open <nextName>?" (nextName null: a new show). When the running show
   * also has unsaved changes (unsavedName set) this is the one question for both. Default and Escape: cancel.
   */
  confirmStopRunning(q: { nextName: string | null; unsavedName: string | null }): Promise<StopRunningAnswer>
}

export interface ShowActions {
  save(): Promise<SaveResult>
  saveAs(): Promise<SaveResult>
  /** True when the current show may be dropped: it is clean, or the operator saved or discarded it. */
  confirmDiscard(): Promise<boolean>
  /** Returns the (possibly unchanged, if cancelled) state. */
  newShow(): Promise<ShowState>
  open(): Promise<OpenResult>
  /** Open a given show file (from the OS: a double-clicked show file), with the same guard and validation as open(). */
  openPath(path: string): Promise<OpenResult>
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
  const askDiscard = async (): Promise<boolean | string> => {
    if (!store.isDirty()) return true
    const answer = await dialogs.confirmUnsaved(store.current().name || 'Untitled show')
    if (answer === 'cancel') return false
    if (answer === 'discard') return true
    const saved = await save()
    return saved.ok ? saved.filePath : false
  }
  const confirmDiscard = async (): Promise<boolean> => Boolean(await askDiscard())

  // ---- replacing the current show (New, Open, opens from the OS)
  // A running show (live cues) is never stopped without asking, even when it is saved; one question
  // covers both "running" and "unsaved". Idle shows keep the plain unsaved-changes guard.
  const isRunning = (): boolean => engine.status().instances.length > 0
  const confirmReplace = async (nextName: string | null): Promise<boolean | string> => {
    if (!isRunning()) return askDiscard()
    const unsavedName = store.isDirty() ? store.current().name || 'Untitled show' : null
    const answer = await dialogs.confirmStopRunning({ nextName, unsavedName })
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

  const replace = async (loaded: LoadedShow, confirm: boolean): Promise<OpenResult> => {
    const decision = confirm ? await confirmReplace(loaded.show.name) : true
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
    async openPath(path) {
      const result = await load(path)
      if (!result.ok) return result
      return replace(result.loaded, true)
    },
  }
}
