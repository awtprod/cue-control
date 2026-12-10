// The shape of one cue's life (DESIGN.md 4.2, 4.3): pre-wait, fade in, hold, fade out. Used for the
// envelope editor in the inspector and the mini envelope in every cue row.

import { applyCurve } from '../../../shared/curves'
import { isMediaCue, type Cue, type CueTiming, type Curve } from '../../../shared/schema'
import { MAX_TIME_MS } from '../../../shared/schema'

/**
 * Natural live time of a cue (fade-in start to fade-out end), or null when it has none and lives
 * until released. Mirrors the engine's rule (DESIGN.md 4.3); a unit test keeps the two in step.
 */
export function naturalLiveMs(cue: Cue): number | null {
  if (cue.timing.durationMs !== null) return cue.timing.durationMs
  return mediaLiveMs(cue)
}

/** Live time the media alone would give (ignoring a fixed duration). null = no natural end. */
export function mediaLiveMs(cue: Cue): number | null {
  if (!isMediaCue(cue)) return null
  const media = cue.media
  if (media === null || media.kind === 'image') return null
  if (cue.type === 'video' && cue.holdLastFrame) return null
  if (cue.loop) return null
  const mediaMs = media.durationMs
  let end = cue.outMs ?? mediaMs
  if (end === null) return null
  if (mediaMs !== null) end = Math.min(end, mediaMs)
  return Math.max(0, end - cue.inMs)
}

/**
 * Media whose length was never read (and with no trim-out or fixed length): the engine waits for the
 * player's end-of-file and the cue then ends with a cut (DESIGN.md 4.3). Not open-ended.
 */
export function endsWithFile(cue: Cue): boolean {
  // A playlist that does not loop ends with its last track: a length nobody knows ahead.
  if (cue.type === 'playlist') return cue.timing.durationMs === null && cue.folder !== null && !cue.loop
  if (cue.timing.durationMs !== null || !isMediaCue(cue) || cue.media === null) return false
  if (cue.media.kind === 'image' || cue.loop || (cue.type === 'video' && cue.holdLastFrame)) return false
  return mediaLiveMs(cue) === null
}

/** How the drawn envelope ends: to scale, open (lives until released), or a cut at the file's end. */
export type EnvelopeEnding = 'timed' | 'open' | 'file-end'

export interface Envelope {
  preWaitMs: number
  /** Effective fade-in: scaled down when the fades do not fit the live time. */
  fadeInMs: number
  fadeOutMs: number
  fadeInCurve: Curve
  fadeOutCurve: Curve
  /** Fade-in start to fade-out end. null = lives until something releases it. */
  liveMs: number | null
  /** Time at full level between the fades. null when open-ended. */
  holdMs: number | null
  /** True when the fades were shortened to fit the live time. */
  scaled: boolean
  /** True when `durationMs` is set. */
  fixed: boolean
  ending: EnvelopeEnding
}

export function computeEnvelope(cue: Cue): Envelope {
  const t = cue.timing
  const live = naturalLiveMs(cue)
  let fi = t.fadeInMs
  let fo = t.fadeOutMs
  let scaled = false
  if (live !== null && fi + fo > live) {
    const k = fi + fo > 0 ? live / (fi + fo) : 0
    fi *= k
    fo *= k
    scaled = true
  }
  return {
    preWaitMs: t.preWaitMs,
    fadeInMs: fi,
    fadeOutMs: fo,
    fadeInCurve: t.fadeInCurve,
    fadeOutCurve: t.fadeOutCurve,
    liveMs: live,
    holdMs: live === null ? null : Math.max(0, live - fi - fo),
    scaled,
    fixed: t.durationMs !== null,
    ending: live !== null ? 'timed' : endsWithFile(cue) ? 'file-end' : 'open',
  }
}

/** Pixel positions of the envelope's corners. */
export interface EnvelopeLayout {
  width: number
  /** Pixels per millisecond for the timed parts. */
  pxPerMs: number
  /** Where the cue starts (end of pre-wait). */
  xStart: number
  /** Where the fade-in reaches full. */
  xFull: number
  /** Where the fade-out begins. */
  xOutStart: number
  /** Where the cue is over. */
  xEnd: number
  /** Width of the open-ended hold, drawn without a time scale. 0 when the cue has an end. */
  openPx: number
}

export interface LayoutOptions {
  /** Share of the width given to an open-ended hold. */
  openShare?: number
  /** Share of the width left empty after the end, so the end can be dragged later. */
  headroom?: number
  /** Smallest time span the scale assumes, so a cue with no timings still has a readable shape. */
  minSpanMs?: number
}

export function layoutEnvelope(env: Envelope, width: number, opts: LayoutOptions = {}): EnvelopeLayout {
  const openShare = opts.openShare ?? 0.34
  const headroom = opts.headroom ?? 0
  const minSpan = opts.minSpanMs ?? 1000
  const usable = width * (1 - headroom)
  if (env.liveMs === null) {
    // Open: the fade-out follows the unscaled hold. File-end: the hold ends in a cut.
    const fileEnd = env.ending === 'file-end'
    const openPx = usable * openShare
    const span = Math.max(minSpan, env.preWaitMs + env.fadeInMs + (fileEnd ? 0 : env.fadeOutMs))
    const k = (usable - openPx) / span
    const xStart = env.preWaitMs * k
    const xFull = xStart + env.fadeInMs * k
    const xOutStart = xFull + openPx
    return { width, pxPerMs: k, xStart, xFull, xOutStart, xEnd: fileEnd ? xOutStart : xOutStart + env.fadeOutMs * k, openPx }
  }
  const span = Math.max(minSpan, env.preWaitMs + env.liveMs)
  const k = usable / span
  const xStart = env.preWaitMs * k
  const xFull = xStart + env.fadeInMs * k
  const xEnd = xStart + env.liveMs * k
  return { width, pxPerMs: k, xStart, xFull, xOutStart: xEnd - env.fadeOutMs * k, xEnd, openPx: 0 }
}

/** The envelope as SVG polyline points, levels mapped into [top, bottom]. */
export function envelopePoints(env: Envelope, layout: EnvelopeLayout, top: number, bottom: number, samples = 16): Array<[number, number]> {
  const y = (level: number) => bottom - (bottom - top) * level
  const pts: Array<[number, number]> = [[0, y(0)], [layout.xStart, y(0)]]
  if (layout.xFull > layout.xStart) {
    for (let i = 1; i <= samples; i++) {
      const t = i / samples
      pts.push([layout.xStart + (layout.xFull - layout.xStart) * t, y(applyCurve(env.fadeInCurve, t))])
    }
  } else {
    pts.push([layout.xStart, y(1)])
  }
  pts.push([layout.xOutStart, y(1)])
  if (layout.xEnd > layout.xOutStart) {
    for (let i = 1; i <= samples; i++) {
      const t = i / samples
      pts.push([layout.xOutStart + (layout.xEnd - layout.xOutStart) * t, y(1 - applyCurve(env.fadeOutCurve, t))])
    }
  } else {
    pts.push([layout.xEnd, y(0)])
  }
  return pts
}

export function pointsAttr(pts: Array<[number, number]>): string {
  return pts.map(([x, yy]) => `${x.toFixed(1)},${yy.toFixed(1)}`).join(' ')
}

export type EnvelopeHandle = 'prewait' | 'fadein' | 'fadeout' | 'end'

const roundTo = (ms: number, step: number) => Math.round(ms / step) * step
const clampTime = (ms: number) => Math.min(MAX_TIME_MS, Math.max(0, ms))

function editFade(env: Envelope, fade: 'fadeInMs' | 'fadeOutMs', requestedMs: number): Partial<CueTiming> {
  const other = fade === 'fadeInMs' ? 'fadeOutMs' : 'fadeInMs'
  const otherMs = Math.floor(env[other])
  const limit = env.liveMs === null ? MAX_TIME_MS : env.liveMs - otherMs
  const ms = clampTime(Math.min(Math.round(requestedMs), limit))
  if (!env.scaled) return { [fade]: ms }
  if (ms === Math.round(env[fade])) return {}
  // The graph already scales both fades. Keep the opposite handle where the operator sees it.
  return { [fade]: ms, [other]: otherMs }
}

/**
 * New timing for a handle dragged to `x` on a layout frozen at drag start. Times snap to `snapMs`.
 * Fades are kept inside the live time so a drag never makes the engine shorten them.
 */
export function dragHandle(cue: Cue, handle: EnvelopeHandle, x: number, layout: EnvelopeLayout, snapMs = 50): Partial<CueTiming> {
  const t = cue.timing
  const k = layout.pxPerMs > 0 ? layout.pxPerMs : 1
  const env = computeEnvelope(cue)
  switch (handle) {
    case 'prewait':
      return { preWaitMs: clampTime(roundTo(x / k, snapMs)) }
    case 'fadein':
      return editFade(env, 'fadeInMs', roundTo((x - layout.xStart) / k, snapMs))
    case 'fadeout': {
      // Open-ended layouts draw the fade-out after an unscaled hold: it is dragged from its far end.
      const fo = roundTo((layout.openPx > 0 ? x - layout.xOutStart : layout.xEnd - x) / k, snapMs)
      return editFade(env, 'fadeOutMs', fo)
    }
    case 'end': {
      const d = roundTo((x - layout.xStart) / k, snapMs)
      return { durationMs: clampTime(Math.max(d, t.fadeInMs + t.fadeOutMs)) }
    }
  }
}

/** Keyboard nudging of a handle by `deltaMs`, with the same limits as dragging. */
export function nudgeHandle(cue: Cue, handle: EnvelopeHandle, deltaMs: number): Partial<CueTiming> {
  const t = cue.timing
  const env = computeEnvelope(cue)
  switch (handle) {
    case 'prewait':
      return { preWaitMs: clampTime(t.preWaitMs + deltaMs) }
    case 'fadein':
      return editFade(env, 'fadeInMs', env.fadeInMs + deltaMs)
    case 'fadeout':
      return editFade(env, 'fadeOutMs', env.fadeOutMs + deltaMs)
    case 'end': {
      const base = env.liveMs ?? t.fadeInMs + t.fadeOutMs
      return { durationMs: clampTime(Math.max(base + deltaMs, t.fadeInMs + t.fadeOutMs)) }
    }
  }
}

/** Where a live instance is on the drawn envelope, or null when it cannot be placed. */
export function playheadX(layout: EnvelopeLayout, env: Envelope, state: string, elapsedMs: number): number | null {
  const k = layout.pxPerMs
  if (state === 'prewait') return Math.min(layout.xStart, elapsedMs * k)
  const x = layout.xStart + elapsedMs * k
  if (env.liveMs !== null) return Math.min(layout.xEnd, x)
  // Open-ended: fade-in is to scale, the hold is not. Park inside the hold until it fades out.
  if (x <= layout.xFull) return x
  if (state === 'fading-out') return layout.xOutStart
  return Math.min(layout.xOutStart - 2, layout.xFull + Math.min(layout.openPx - 2, ((elapsedMs - env.fadeInMs) * k) % Math.max(1, layout.openPx)))
}
