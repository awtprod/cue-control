// UI-only state: mode, which scene is shown, cue selection, dialogs, messages, panel sizes.

import type { EngineStatus, InstanceStatus } from '../../../shared/engine'
import { createStore } from './store'

export type Mode = 'edit' | 'show'
export type SetupTab = 'outputs' | 'fixtures' | 'profiles' | 'video' | 'show' | 'spotify'

export interface Toast {
  id: number
  kind: 'info' | 'error'
  text: string
}

export interface ConfirmRequest {
  title: string
  body: string
  confirmLabel: string
  danger?: boolean
  onConfirm: () => void
}

export interface Layout {
  sidebar: number
  inspector: number
  dock: number
}

/** A media action waiting on main: the button that was pressed. */
export type MediaAction = 'add-audio' | 'add-video' | 'add-playlist' | 'file' | 'image' | 'reprobe' | 'folder'

/** What main found in a playlist cue's folder (`playlist.list`), for the stored `folder` it was asked about. */
export interface PlaylistListing {
  folder: string
  tracks: string[]
  truncated: boolean
  /** Why the folder could not be read; null when it was. */
  error: string | null
}

export interface UiState {
  mode: Mode
  sceneId: string | null
  /** Selected cue ids in the order they were selected. */
  selection: string[]
  /** Anchor for shift-extending and the row keyboard focus sits on. */
  anchor: string | null
  focus: string | null
  dialog: null | 'setup' | 'monitor' | 'shortcuts'
  setupTab: SetupTab
  toasts: Toast[]
  dismissedErrors: string[]
  confirm: ConfirmRequest | null
  layout: Layout
  /** Scene whose name is being edited in the sidebar. */
  renamingSceneId: string | null
  /**
   * Audio/video cues whose file failed to play, with the stored path at the time. Kept until the
   * cue plays, or its file is replaced. (Main has no way to report a missing file before it plays.)
   */
  fileProblems: Readonly<Record<string, { path: string; message: string }>>
  /** cueId -> stored path, for media files main found unreadable (media.check). */
  missingMedia: Readonly<Record<string, string>>
  /**
   * Media actions waiting on main (a pick or a re-read, up to 16 s for a slow file), by control:
   * `add` for the add-cue buttons, `cue:<id>` for a cue's file actions in the inspector, each with
   * the action that was pressed (that button says "Reading the file…"). One at a time per control;
   * everything else stays usable.
   */
  mediaBusy: Readonly<Record<string, MediaAction>>
  /** cueId -> why "Read length again" still could not read the length of the file at `path`. */
  mediaReadErrors: Readonly<Record<string, { path: string; error: string }>>
  /** cueId -> its playlist folder's tracks as main last listed them (refreshed with media.check). */
  playlists: Readonly<Record<string, PlaylistListing>>
}

export const DEFAULT_LAYOUT: Layout = { sidebar: 200, inspector: 400, dock: 170 }

function loadLayout(): Layout {
  try {
    const raw = globalThis.localStorage?.getItem('cue-control.layout')
    if (!raw) return DEFAULT_LAYOUT
    const v = JSON.parse(raw) as Partial<Layout>
    const n = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) ? x : d)
    return { sidebar: n(v.sidebar, DEFAULT_LAYOUT.sidebar), inspector: n(v.inspector, DEFAULT_LAYOUT.inspector), dock: n(v.dock, DEFAULT_LAYOUT.dock) }
  } catch {
    return DEFAULT_LAYOUT
  }
}

export function saveLayout(layout: Layout): void {
  try {
    globalThis.localStorage?.setItem('cue-control.layout', JSON.stringify(layout))
  } catch {
    // Storage can be unavailable; panel sizes are only a convenience.
    return
  }
}

export function createUiStore() {
  return createStore<UiState>({
    mode: 'edit',
    sceneId: null,
    selection: [],
    anchor: null,
    focus: null,
    dialog: null,
    setupTab: 'outputs',
    toasts: [],
    dismissedErrors: [],
    confirm: null,
    layout: loadLayout(),
    renamingSceneId: null,
    fileProblems: {},
    missingMedia: {},
    mediaBusy: {},
    mediaReadErrors: {},
    playlists: {},
  })
}

// ---------- engine status ----------

export interface StatusState {
  status: EngineStatus | null
  byCue: ReadonlyMap<string, InstanceStatus[]>
  /** Scenes with at least one live instance. */
  liveScenes: ReadonlySet<string>
}

const EMPTY: InstanceStatus[] = []

export function indexStatus(status: EngineStatus | null): StatusState {
  const byCue = new Map<string, InstanceStatus[]>()
  const liveScenes = new Set<string>()
  for (const i of status?.instances ?? []) {
    const list = byCue.get(i.cueId)
    if (list) list.push(i)
    else byCue.set(i.cueId, [i])
    liveScenes.add(i.sceneId)
  }
  return { status, byCue, liveScenes }
}

export function instancesOf(s: StatusState, cueId: string): InstanceStatus[] {
  return s.byCue.get(cueId) ?? EMPTY
}

/** Equal when nothing a row shows would change (state, level to 1%, remaining to 0.1 s). */
export function sameInstances(a: InstanceStatus[], b: InstanceStatus[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((x, i) => {
    const y = b[i] as InstanceStatus
    return (
      x.instanceId === y.instanceId &&
      x.state === y.state &&
      Math.round(x.level * 100) === Math.round(y.level * 100) &&
      Math.round(x.elapsedMs / 100) === Math.round(y.elapsedMs / 100) &&
      (x.remainingMs === null) === (y.remainingMs === null) &&
      Math.round((x.remainingMs ?? 0) / 100) === Math.round((y.remainingMs ?? 0) / 100) &&
      x.error === y.error
    )
  })
}

/**
 * Equal when a card in the Running panel would look the same: its words, its level (to the three
 * decimals the card carries) and its time left (to the 0.1 s it prints). Time elapsed is not shown.
 */
export function sameCard(a: InstanceStatus, b: InstanceStatus): boolean {
  const left = (i: InstanceStatus) => (i.remainingMs === null ? null : Math.ceil(Math.max(0, i.remainingMs) / 100))
  return (
    a.instanceId === b.instanceId &&
    a.cueId === b.cueId &&
    a.type === b.type &&
    a.name === b.name &&
    a.state === b.state &&
    a.level.toFixed(3) === b.level.toFixed(3) &&
    Math.round(a.level * 100) === Math.round(b.level * 100) &&
    left(a) === left(b) &&
    a.track?.name === b.track?.name &&
    a.track?.number === b.track?.number
  )
}

export function createStatusStore() {
  return createStore<StatusState>(indexStatus(null))
}
