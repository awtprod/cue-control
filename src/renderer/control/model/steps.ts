// Steps (DESIGN.md 4.1): a GO cue plus every following cue up to the next GO cue. The first cue of
// a scene always starts a step, whatever its trigger.

import type { InstanceStatus } from '../../../shared/engine'
import type { Cue, Scene, Show } from '../../../shared/schema'
import { cueLabel } from './describe'

export interface Step {
  /** Index of the step's first cue in the scene. */
  start: number
  /** Index one past the step's last cue. */
  end: number
  /** Position of the step in the scene, from 0. */
  index: number
}

export type StepPosition = 'only' | 'first' | 'middle' | 'last'

export interface CueStepInfo {
  step: Step
  /** True for the cue that starts the step (the one GO fires). */
  lead: boolean
  position: StepPosition
}

export function isStepStart(cues: readonly Cue[], index: number): boolean {
  const cue = cues[index]
  return cue !== undefined && (index === 0 || cue.start.trigger === 'go')
}

export function groupSteps(cues: readonly Cue[]): Step[] {
  const steps: Step[] = []
  for (let i = 0; i < cues.length; i++) {
    if (isStepStart(cues, i)) {
      const last = steps[steps.length - 1]
      if (last) last.end = i
      steps.push({ start: i, end: cues.length, index: steps.length })
    }
  }
  return steps
}

/** Per-cue step info, in list order. */
export function stepInfo(cues: readonly Cue[]): CueStepInfo[] {
  const out: CueStepInfo[] = []
  for (const step of groupSteps(cues)) {
    const size = step.end - step.start
    for (let i = step.start; i < step.end; i++) {
      const position: StepPosition =
        size === 1 ? 'only' : i === step.start ? 'first' : i === step.end - 1 ? 'last' : 'middle'
      out.push({ step, lead: i === step.start, position })
    }
  }
  return out
}

/** The cues that GO will fire when standby is on `cueId` (its whole step). */
export function standbyStep(show: Show, cueId: string): { scene: Scene; cues: Cue[] } | null {
  for (const scene of show.scenes) {
    const index = scene.cues.findIndex((c) => c.id === cueId)
    if (index < 0) continue
    const step = groupSteps(scene.cues).find((s) => index >= s.start && index < s.end)
    if (!step) return null
    // Standby always sits on a step's first cue; if not (mid-edit), show from the cue onward.
    const from = Math.max(step.start, index)
    return { scene, cues: scene.cues.slice(from, step.end) }
  }
  return null
}

// ---------- what GO fires (mirrors the engine's go(), DESIGN.md 4.1) ----------

export interface Playhead {
  sceneId: string
  cueId: string | null
}

export function firstEnabledStepIndex(scene: Scene): number {
  return scene.cues.findIndex((c, i) => isStepStart(scene.cues, i) && c.enabled)
}

/** The next enabled step after a cue, moving into later scenes when auto-advance is on. */
function nextStepAfter(show: Show, sceneIndex: number, cueIndex: number): { sceneIndex: number; index: number } | null {
  const scene = show.scenes[sceneIndex]
  if (!scene) return null
  for (let i = cueIndex + 1; i < scene.cues.length; i++) {
    const c = scene.cues[i] as Cue
    if (c.enabled && c.start.trigger === 'go') return { sceneIndex, index: i }
  }
  if (show.settings.autoAdvanceScenes) {
    for (let s = sceneIndex + 1; s < show.scenes.length; s++) {
      const i = firstEnabledStepIndex(show.scenes[s] as Scene)
      if (i >= 0) return { sceneIndex: s, index: i }
    }
  }
  return null
}

/**
 * The cues the next GO will start, exactly as the engine decides: the standby cue and its followers,
 * or, when the standby cue is turned off, the next enabled step. null when GO starts nothing.
 * `skipped` is the turned-off standby cue GO passes over, if any.
 */
export function goTarget(show: Show, playhead: Playhead | null): { scene: Scene; cues: Cue[]; skipped: Cue | null } | null {
  if (playhead === null || playhead.cueId === null) return null
  let sceneIndex = -1
  let index = -1
  for (let s = 0; s < show.scenes.length && index < 0; s++) {
    const i = (show.scenes[s] as Scene).cues.findIndex((c) => c.id === playhead.cueId)
    if (i >= 0) {
      sceneIndex = s
      index = i
    }
  }
  if (index < 0) return null
  let skipped: Cue | null = null
  const standby = (show.scenes[sceneIndex] as Scene).cues[index] as Cue
  if (!standby.enabled) {
    skipped = standby
    const next = nextStepAfter(show, sceneIndex, index)
    if (next === null) return null
    sceneIndex = next.sceneIndex
    index = next.index
  }
  const scene = show.scenes[sceneIndex] as Scene
  const step = groupSteps(scene.cues).find((s) => index >= s.start && index < s.end)
  const end = step ? step.end : index + 1
  return { scene, cues: scene.cues.slice(index, end), skipped }
}

export interface GoPlan {
  /** The cues GO starts, or null. */
  target: ReturnType<typeof goTarget>
  /** Live cues GO ends (their release is "until the next GO"). */
  ends: readonly string[]
  /** GO does something. The GO button and the Space key both follow this. */
  enabled: boolean
}

/** Labels from the running instances, which keep the release rule they were fired with. */
export function nextGoReleaseLabels(instances: readonly InstanceStatus[]): string[] {
  const labels = new Map<string, string>()
  for (const instance of instances) {
    if (instance.releaseOnNextGo && !labels.has(instance.cueId)) labels.set(instance.cueId, cueLabel(instance))
  }
  return [...labels.values()]
}

/** Everything one GO would do, for the GO button, the Space key and the standby panel alike. */
export function goPlan(show: Show, playhead: Playhead | null, ends: readonly string[]): GoPlan {
  const target = goTarget(show, playhead)
  return { target, ends, enabled: target !== null || ends.length > 0 }
}
