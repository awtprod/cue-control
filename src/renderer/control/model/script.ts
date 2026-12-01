// Cues in the show's script (DESIGN.md 3.4): ordering, where a cue added at a point of the script
// goes in the cue list, which mark the pane follows, and how a mark is described. Pure functions.

import type { ScriptFormat } from '../../../shared/script'
import type { Cue, ScriptAnchor, Show } from '../../../shared/schema'

/** Negative when `a` is earlier in the script than `b`. */
export function compareAnchors(a: ScriptAnchor, b: ScriptAnchor): number {
  return a.block !== b.block ? a.block - b.block : a.y - b.y
}

export interface ScriptMark {
  cueId: string
  sceneId: string
  anchor: ScriptAnchor
  cue: Cue
}

/** Every placed cue, in show order. */
export function scriptMarks(show: Show): ScriptMark[] {
  const out: ScriptMark[] = []
  for (const scene of show.scenes) for (const cue of scene.cues) if (cue.script !== null) out.push({ cueId: cue.id, sceneId: scene.id, anchor: cue.script, cue })
  return out
}

/**
 * Placed cues that sit earlier in the script than a cue before them in the cue list: the script
 * and the list disagree about their order (one of the two needs moving).
 */
export function outOfOrder(show: Show): Set<string> {
  const bad = new Set<string>()
  let latest: ScriptAnchor | null = null
  for (const m of scriptMarks(show)) {
    if (latest !== null && compareAnchors(m.anchor, latest) < 0) bad.add(m.cueId)
    else latest = m.anchor
  }
  return bad
}

/**
 * Where a cue added at `anchor` goes: right after the last placed cue earlier in the script (in its
 * scene), else right before the first placed cue later in the script, else at the end of
 * `fallbackSceneId`. Null when there is no scene to put it in.
 */
export function placementFor(show: Show, anchor: ScriptAnchor, fallbackSceneId: string | null): { sceneId: string; index: number } | null {
  let before: ScriptMark | null = null
  let after: ScriptMark | null = null
  for (const m of scriptMarks(show)) {
    const cmp = compareAnchors(m.anchor, anchor)
    if (cmp <= 0) {
      if (before === null || compareAnchors(m.anchor, before.anchor) >= 0) before = m
    } else if (after === null || compareAnchors(m.anchor, after.anchor) < 0) after = m
  }
  const indexOf = (m: ScriptMark) => show.scenes.find((s) => s.id === m.sceneId)?.cues.findIndex((c) => c.id === m.cueId) ?? -1
  if (before !== null) return { sceneId: before.sceneId, index: indexOf(before) + 1 }
  if (after !== null) return { sceneId: after.sceneId, index: Math.max(0, indexOf(after)) }
  const scene = show.scenes.find((s) => s.id === fallbackSceneId) ?? show.scenes[0]
  return scene ? { sceneId: scene.id, index: scene.cues.length } : null
}

/** The mark the pane keeps in view for standby on `cueId`: that cue's, else the next placed cue's. */
export function followTarget(show: Show, cueId: string | null): ScriptMark | null {
  if (cueId === null) return null
  let seen = false
  for (const scene of show.scenes) {
    for (const cue of scene.cues) {
      if (cue.id === cueId) seen = true
      if (seen && cue.script !== null) return { cueId: cue.id, sceneId: scene.id, anchor: cue.script, cue }
    }
  }
  return null
}

/** The cue after `cueId` in its scene, for placing cues one after another. */
export function nextInScene(show: Show, cueId: string): Cue | null {
  for (const scene of show.scenes) {
    const i = scene.cues.findIndex((c) => c.id === cueId)
    if (i >= 0) return scene.cues[i + 1] ?? null
  }
  return null
}

const BLOCK_WORD: Record<ScriptFormat, string> = { pdf: 'page', word: 'paragraph', text: 'line', image: '' }

/** "page 3", "line 120", "paragraph 14", "the image" (1-based for people). */
export function describeAnchor(anchor: ScriptAnchor, format: ScriptFormat | null): string {
  if (format === 'image') return 'the image'
  const word = format === null ? 'place' : BLOCK_WORD[format]
  return `${word} ${anchor.block + 1}`
}

/** A short tag for a mark: the cue number, else its type initial and position. */
export function markLabel(cue: Cue, indexInShow: number): string {
  const n = cue.number.trim()
  if (n !== '') return n.length > 6 ? `${n.slice(0, 5)}…` : n
  return `#${indexInShow + 1}`
}

/**
 * Marks drawn as one: those at (nearly) the same place of a block, e.g. a cue and the cues that go
 * with it. `near` is in block heights and can vary with the rendered size of each block.
 * Groups come per block, top to bottom; within a group, marks are in show order.
 */
export function groupMarks(marks: readonly ScriptMark[], near: number | ((block: number) => number)): Map<number, ScriptMark[][]> {
  const byBlock = new Map<number, ScriptMark[]>()
  for (const m of marks) {
    const list = byBlock.get(m.anchor.block)
    if (list) list.push(m)
    else byBlock.set(m.anchor.block, [m])
  }
  const out = new Map<number, ScriptMark[][]>()
  for (const [block, list] of byBlock) {
    const distance = typeof near === 'number' ? near : near(block)
    // Stable: equal y keeps show order.
    const sorted = [...list].sort((a, b) => a.anchor.y - b.anchor.y)
    const groups: ScriptMark[][] = []
    let start = -1
    for (const m of sorted) {
      const g = groups[groups.length - 1]
      if (g !== undefined && m.anchor.y - start < distance) g.push(m)
      else {
        groups.push([m])
        start = m.anchor.y
      }
    }
    const order = new Map(marks.map((m, i) => [m.cueId, i]))
    for (const g of groups) g.sort((a, b) => (order.get(a.cueId) ?? 0) - (order.get(b.cueId) ?? 0))
    out.set(block, groups)
  }
  return out
}
