// Pure, immutable edits of a show. Every function returns a new show (or the same object when
// nothing changed) and never mutates its input. New cues and scenes come from shared/defaults.

import { createAudioCue, createLightCue, createScene, createVideoCue, createVideoOutput } from '../../../shared/defaults'
import { newId } from '../../../shared/ids'
import type { Cue, CueRelease, CueTiming, CueTrigger, CueType, MediaRef, Scene, Show } from '../../../shared/schema'

export interface CueLocation {
  scene: Scene
  sceneIndex: number
  index: number
  cue: Cue
}

export function locateCue(show: Show, cueId: string): CueLocation | null {
  for (let s = 0; s < show.scenes.length; s++) {
    const scene = show.scenes[s] as Scene
    const index = scene.cues.findIndex((c) => c.id === cueId)
    if (index >= 0) return { scene, sceneIndex: s, index, cue: scene.cues[index] as Cue }
  }
  return null
}

export function findCue(show: Show, cueId: string): Cue | null {
  return locateCue(show, cueId)?.cue ?? null
}

/** Ids in show order (scene by scene, top to bottom), keeping only ids that exist. */
export function inShowOrder(show: Show, ids: Iterable<string>): string[] {
  const wanted = new Set(ids)
  const out: string[] = []
  for (const s of show.scenes) for (const c of s.cues) if (wanted.has(c.id)) out.push(c.id)
  return out
}

function mapScenes(show: Show, fn: (scene: Scene) => Scene): Show {
  let changed = false
  const scenes = show.scenes.map((s) => {
    const next = fn(s)
    if (next !== s) changed = true
    return next
  })
  return changed ? { ...show, scenes } : show
}

/** Apply `fn` to each listed cue. */
export function updateCues(show: Show, ids: Iterable<string>, fn: (cue: Cue) => Cue): Show {
  const wanted = new Set(ids)
  if (wanted.size === 0) return show
  return mapScenes(show, (scene) => {
    let changed = false
    const cues = scene.cues.map((c) => {
      if (!wanted.has(c.id)) return c
      const next = fn(c)
      if (next !== c) changed = true
      return next
    })
    return changed ? { ...scene, cues } : scene
  })
}

export function updateCue(show: Show, id: string, fn: (cue: Cue) => Cue): Show {
  return updateCues(show, [id], fn)
}

/** Set fields shared by every cue type on many cues at once (multi-selection). */
export function patchTiming(show: Show, ids: Iterable<string>, patch: Partial<CueTiming>): Show {
  return updateCues(show, ids, (c) => {
    const timing = { ...c.timing, ...patch }
    return shallowEqual(timing, c.timing) ? c : { ...c, timing }
  })
}

export function setTrigger(show: Show, ids: Iterable<string>, trigger: CueTrigger): Show {
  return updateCues(show, ids, (c) => (c.start.trigger === trigger ? c : { ...c, start: { trigger } }))
}

export function setRelease(show: Show, ids: Iterable<string>, release: CueRelease): Show {
  return updateCues(show, ids, (c) => (sameRelease(c.release, release) ? c : { ...c, release }))
}

export function setEnabled(show: Show, ids: Iterable<string>, enabled: boolean): Show {
  return updateCues(show, ids, (c) => (c.enabled === enabled ? c : { ...c, enabled }))
}

/** Disable when any listed cue is enabled, else enable them all. */
export function toggleEnabled(show: Show, ids: string[]): Show {
  const cues = ids.map((id) => findCue(show, id)).filter((c): c is Cue => c !== null)
  return setEnabled(show, ids, !cues.some((c) => c.enabled))
}

function sameRelease(a: CueRelease, b: CueRelease): boolean {
  return a.on === b.on && (a.on !== 'cue-start' || (b.on === 'cue-start' && a.cueId === b.cueId))
}

function shallowEqual(a: object, b: object): boolean {
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  return ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k])
}

/** Insert cues into a scene at `index` (clamped). */
export function insertCues(show: Show, sceneId: string, index: number, cues: Cue[]): Show {
  if (cues.length === 0) return show
  return mapScenes(show, (scene) => {
    if (scene.id !== sceneId) return scene
    const at = Math.max(0, Math.min(scene.cues.length, index))
    return { ...scene, cues: [...scene.cues.slice(0, at), ...cues, ...scene.cues.slice(at)] }
  })
}

export function removeCues(show: Show, ids: Iterable<string>): Show {
  const gone = new Set(ids)
  if (gone.size === 0) return show
  return mapScenes(show, (scene) => {
    const cues = scene.cues.filter((c) => !gone.has(c.id))
    return cues.length === scene.cues.length ? scene : { ...scene, cues }
  })
}

/**
 * Move cues (in show order) to `targetIndex` of the target scene, where the index counts positions
 * in the target scene *before* the move. Moving a block onto itself is a no-op.
 */
export function moveCues(show: Show, ids: string[], targetSceneId: string, targetIndex: number): Show {
  const ordered = inShowOrder(show, ids)
  if (ordered.length === 0) return show
  const target = show.scenes.find((s) => s.id === targetSceneId)
  if (!target) return show
  const moving = new Set(ordered)
  const cues = ordered.map((id) => findCue(show, id) as Cue)
  const before = target.cues.slice(0, Math.max(0, Math.min(target.cues.length, targetIndex))).filter((c) => !moving.has(c.id)).length
  const removed = removeCues(show, ordered)
  const next = insertCues(removed, targetSceneId, before, cues)
  return orderSignature(next) === orderSignature(show) ? show : next
}

function orderSignature(show: Show): string {
  return show.scenes.map((s) => `${s.id}:${s.cues.map((c) => c.id).join(',')}`).join('|')
}

/** A deep copy of cues with fresh ids; `cue-start` references inside the copied set follow the copies. */
export function cloneCues(cues: readonly Cue[]): Cue[] {
  const ids = new Map(cues.map((c) => [c.id, newId()]))
  return cues.map((c) => {
    const copy = structuredClone(c)
    copy.id = ids.get(c.id) as string
    if (copy.release.on === 'cue-start') {
      const mapped = ids.get(copy.release.cueId)
      if (mapped !== undefined) copy.release = { on: 'cue-start', cueId: mapped }
    }
    return copy
  })
}

/** Duplicate cues right after the last of them in its scene. Returns the show and the new ids. */
export function duplicateCues(show: Show, ids: string[]): { show: Show; ids: string[] } {
  const ordered = inShowOrder(show, ids)
  const last = ordered[ordered.length - 1]
  if (last === undefined) return { show, ids: [] }
  const loc = locateCue(show, last) as CueLocation
  const copies = cloneCues(ordered.map((id) => findCue(show, id) as Cue))
  return { show: insertCues(show, loc.scene.id, loc.index + 1, copies), ids: copies.map((c) => c.id) }
}

/** A sensible label for a cue inserted between two others: "13" after "12", "12.5" between 12 and 13. */
export function suggestNumber(scene: Scene, index: number, show?: Show): string {
  const used = new Set((show ? show.scenes.flatMap((s) => s.cues) : scene.cues).map((c) => c.number))
  const numeric = (s: string | undefined) => (s !== undefined && /^\d+(\.\d+)?$/.test(s) ? Number(s) : null)
  let prev: number | null = null
  for (let i = index - 1; i >= 0 && prev === null; i--) prev = numeric(scene.cues[i]?.number)
  // First numbered cue of a scene: carry on from the scenes before it.
  if (prev === null && show) {
    const at = show.scenes.findIndex((s) => s.id === scene.id)
    for (let si = at - 1; si >= 0 && prev === null; si--) {
      const cues = show.scenes[si]?.cues ?? []
      for (let i = cues.length - 1; i >= 0 && prev === null; i--) prev = numeric(cues[i]?.number)
    }
    if (prev !== null) prev = Math.floor(prev)
  }
  let next: number | null = null
  for (let i = index; i < scene.cues.length && next === null; i++) next = numeric(scene.cues[i]?.number)
  const free = (n: number) => !used.has(String(n))
  if (prev === null) {
    if (next === null) {
      let n = 1
      while (!free(n)) n++
      return String(n)
    }
    return next > 1 && free(Math.floor(next / 2) || 1) ? String(Math.max(1, Math.floor(next / 2))) : ''
  }
  const whole = Math.floor(prev) + 1
  if ((next === null || whole < next) && free(whole)) return String(whole)
  for (const step of [0.5, 0.1, 0.01]) {
    const n = Math.round((prev + step) * 100) / 100
    if ((next === null || n < next) && n > prev && free(n)) return String(n)
  }
  return ''
}

export interface NewCueContext {
  sceneId: string
  /** Insert position in the scene; defaults to the end. */
  index?: number
}

/** A new cue of a type, from the shared factories. Video cues land on the first output. */
export function makeCue(show: Show, type: CueType): Cue {
  switch (type) {
    case 'audio':
      return createAudioCue()
    case 'video':
      return createVideoCue(show.videoOutputs[0]?.id ?? '')
    case 'light':
      return createLightCue()
  }
}

/** The file name without folder or extension, the default name of a cue made from that file. */
export function nameFromPath(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? ''
  return file.replace(/\.[^.]+$/, '') || file
}

const DEFAULT_NAMES = new Set(['Audio cue', 'Video cue', ''])

/** Give an audio or video cue a file; a cue still carrying its default name takes the file's name. */
export function withMedia(cue: Cue, media: MediaRef): Cue {
  if (cue.type === 'light') return cue
  const name = DEFAULT_NAMES.has(cue.name) ? nameFromPath(media.path) || cue.name : cue.name
  return { ...cue, media, name }
}

export function addCue(show: Show, type: CueType, ctx: NewCueContext, media: MediaRef | null = null): { show: Show; cue: Cue } {
  const scene = show.scenes.find((s) => s.id === ctx.sceneId)
  if (!scene) return { show, cue: makeCue(show, type) }
  const index = ctx.index ?? scene.cues.length
  const base = { ...makeCue(show, type), number: suggestNumber(scene, index, show) }
  const cue = media !== null ? withMedia(base, media) : base
  return { show: insertCues(show, scene.id, index, [cue]), cue }
}

// ---------- scenes ----------

export function addScene(show: Show, afterIndex: number = show.scenes.length - 1, name?: string): { show: Show; scene: Scene } {
  const taken = new Set(show.scenes.map((s) => s.name))
  let n = show.scenes.length + 1
  while (taken.has(`Scene ${n}`)) n++
  const scene = createScene(name ?? `Scene ${n}`)
  const at = Math.max(0, Math.min(show.scenes.length, afterIndex + 1))
  return { show: { ...show, scenes: [...show.scenes.slice(0, at), scene, ...show.scenes.slice(at)] }, scene }
}

export function updateScene(show: Show, sceneId: string, patch: Partial<Omit<Scene, 'id' | 'cues'>>): Show {
  return mapScenes(show, (s) => (s.id === sceneId && !shallowEqual({ ...s, ...patch }, s) ? { ...s, ...patch } : s))
}

export function moveScene(show: Show, sceneId: string, toIndex: number): Show {
  const from = show.scenes.findIndex((s) => s.id === sceneId)
  if (from < 0) return show
  const to = Math.max(0, Math.min(show.scenes.length - 1, toIndex))
  if (to === from) return show
  const scenes = [...show.scenes]
  const [moved] = scenes.splice(from, 1)
  scenes.splice(to, 0, moved as Scene)
  return { ...show, scenes }
}

export function deleteScene(show: Show, sceneId: string): Show {
  const scenes = show.scenes.filter((s) => s.id !== sceneId)
  return scenes.length === show.scenes.length ? show : { ...show, scenes }
}

// ---------- setup ----------

export function addVideoOutput(show: Show): Show {
  const out = createVideoOutput(`Output ${show.videoOutputs.length + 1}`)
  return { ...show, videoOutputs: [...show.videoOutputs, out] }
}

export function updateList<T extends { id: string }>(list: readonly T[], id: string, fn: (item: T) => T): T[] {
  return list.map((i) => (i.id === id ? fn(i) : i))
}

// ---------- media paths ----------

/**
 * How main re-pointed media paths between two versions of the same show (Save As into another
 * folder). Pairs cues by id. Returns null when the two disagree in a way a path map cannot explain.
 */
export function mediaPathMap(before: Show, after: Show): Map<string, string> | null {
  const afterCues = new Map<string, Cue>()
  for (const s of after.scenes) for (const c of s.cues) afterCues.set(c.id, c)
  const map = new Map<string, string>()
  for (const s of before.scenes)
    for (const c of s.cues) {
      const a = afterCues.get(c.id)
      if (!a || c.type === 'light' || a.type === 'light' || !c.media || !a.media) continue
      const known = map.get(c.media.path)
      if (known !== undefined && known !== a.media.path) return null
      map.set(c.media.path, a.media.path)
    }
  for (const [from, to] of [...map]) if (from === to) map.delete(from)
  return map
}

/** Re-point media paths through a map; untouched scenes and cues keep their identity. */
export function remapMediaPaths(show: Show, map: ReadonlyMap<string, string>): Show {
  if (map.size === 0) return show
  return mapScenes(show, (scene) => {
    let changed = false
    const cues = scene.cues.map((c) => {
      if (c.type === 'light' || !c.media) return c
      const to = map.get(c.media.path)
      if (to === undefined) return c
      changed = true
      return { ...c, media: { ...c.media, path: to } }
    })
    return changed ? { ...scene, cues } : scene
  })
}

/**
 * Cues dropped on a scene in the sidebar go to the end of that scene. Dropping cues on the scene
 * they are already in changes nothing (it is not a request to move them to its end); of a mixed
 * selection only the cues from other scenes move.
 */
export function dropOnScene(show: Show, ids: string[], sceneId: string): Show {
  const scene = show.scenes.find((s) => s.id === sceneId)
  if (!scene) return show
  const inScene = new Set(scene.cues.map((c) => c.id))
  const incoming = ids.filter((id) => !inScene.has(id))
  if (incoming.length === 0) return show
  return moveCues(show, incoming, sceneId, scene.cues.length)
}
