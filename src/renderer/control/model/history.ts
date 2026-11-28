// Bounded undo/redo over immutable snapshots. Consecutive edits with the same key inside a short
// window (dragging a fader, nudging a handle) merge into one undo step.

export interface History<T> {
  past: T[]
  present: T
  future: T[]
  /** Key and time of the last commit, for merging. */
  lastKey: string | null
  lastAt: number
}

export const HISTORY_LIMIT = 200
export const MERGE_WINDOW_MS = 1_000

export function createHistory<T>(present: T): History<T> {
  return { past: [], present, future: [], lastKey: null, lastAt: 0 }
}

export function commit<T>(h: History<T>, next: T, opts: { key?: string | null; now?: number; limit?: number } = {}): History<T> {
  if (next === h.present) return h
  const key = opts.key ?? null
  const now = opts.now ?? Date.now()
  const limit = opts.limit ?? HISTORY_LIMIT
  const merge = key !== null && key === h.lastKey && now - h.lastAt < MERGE_WINDOW_MS && h.past.length > 0
  if (merge) return { past: h.past, present: next, future: [], lastKey: key, lastAt: now }
  const past = [...h.past, h.present]
  if (past.length > limit) past.splice(0, past.length - limit)
  return { past, present: next, future: [], lastKey: key, lastAt: now }
}

export function undo<T>(h: History<T>): History<T> {
  const prev = h.past[h.past.length - 1]
  if (prev === undefined) return h
  return { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future], lastKey: null, lastAt: 0 }
}

export function redo<T>(h: History<T>): History<T> {
  const next = h.future[0]
  if (next === undefined) return h
  return { past: [...h.past, h.present], present: next, future: h.future.slice(1), lastKey: null, lastAt: 0 }
}

export const canUndo = <T>(h: History<T>) => h.past.length > 0
export const canRedo = <T>(h: History<T>) => h.future.length > 0
