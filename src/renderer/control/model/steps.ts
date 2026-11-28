// Steps (DESIGN.md 4.1): a GO cue plus every following cue up to the next GO cue. The first cue of
// a scene always starts a step, whatever its trigger.

import type { Cue, Scene, Show } from '../../../shared/schema'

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
