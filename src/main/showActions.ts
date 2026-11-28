// New / Open / Save / Save As and the unsaved-changes guard. Electron-free so it can be unit tested:
// the dialogs are injected.

import type { OpenResult, SaveResult, ShowState } from '../shared/ipc'
import { SHOW_FILE_EXTENSION } from '../shared/schema'
import type { Engine } from './engine'
import type { ShowStore } from './show'

export type UnsavedAnswer = 'save' | 'discard' | 'cancel'

export interface ShowDialogs {
  /** Ask for a show file to open; null when cancelled. */
  pickOpenPath(): Promise<string | null>
  /** Ask where to save; null when cancelled. */
  pickSavePath(defaultPath: string): Promise<string | null>
  /** "Save changes to <name>?" with Save / Don't Save / Cancel. */
  confirmUnsaved(showName: string): Promise<UnsavedAnswer>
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

export function createShowActions(deps: { store: ShowStore; engine: Pick<Engine, 'stopAll'>; dialogs: ShowDialogs }): ShowActions {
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

  const confirmDiscard = async (): Promise<boolean> => {
    if (!store.isDirty()) return true
    const answer = await dialogs.confirmUnsaved(store.current().name || 'Untitled show')
    if (answer === 'cancel') return false
    if (answer === 'discard') return true
    const saved = await save()
    return saved.ok
  }

  const loadAndAdopt = async (path: string): Promise<OpenResult> => {
    let loaded
    try {
      // Parse and validate first: a file that fails leaves the running show untouched.
      loaded = await store.load(path)
    } catch (err) {
      return { ok: false, canceled: false, error: errorMessage(err) }
    }
    engine.stopAll()
    return { ok: true, state: store.adopt(loaded) }
  }

  return {
    save,
    saveAs,
    confirmDiscard,
    async newShow() {
      if (!(await confirmDiscard())) return store.get()
      engine.stopAll()
      return store.newShow()
    },
    async open() {
      if (!(await confirmDiscard())) return { ok: false, canceled: true }
      const path = await dialogs.pickOpenPath()
      if (path === null) return { ok: false, canceled: true }
      return loadAndAdopt(path)
    },
    async openPath(path) {
      if (!(await confirmDiscard())) return { ok: false, canceled: true }
      return loadAndAdopt(path)
    },
  }
}
