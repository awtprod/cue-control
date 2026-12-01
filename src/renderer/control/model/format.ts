// Time and level formatting for the operator, and lenient parsing of what they type.

import { MAX_TIME_MS } from '../../../shared/schema'

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

/** "0 s", "0.5 s", "12.25 s", "1:05.2". Milliseconds are rounded to centiseconds. */
export function formatMs(ms: number): string {
  const v = Math.max(0, Math.round(ms / 10) * 10)
  if (v < 60_000) return `${trimZeros((v / 1000).toFixed(2))} s`
  const totalS = v / 1000
  const h = Math.floor(totalS / 3600)
  const m = Math.floor((totalS % 3600) / 60)
  const s = totalS % 60
  const ss = trimZeros(s.toFixed(2))
  const sPadded = s < 10 ? `0${ss}` : ss
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sPadded}` : `${m}:${sPadded}`
}

/** A value for a number field: seconds without unit ("1.5"), or m:ss for a minute and over. */
export function formatSecondsField(ms: number): string {
  return formatMs(ms).replace(/ s$/, '')
}

/** Countdown style: always one decimal, "3.4 s" or "1:02.3". */
export function formatRemaining(ms: number): string {
  const v = Math.max(0, ms)
  if (v < 60_000) return `${(Math.ceil(v / 100) / 10).toFixed(1)} s`
  const totalS = Math.ceil(v / 100) / 10
  const m = Math.floor(totalS / 60)
  const s = (totalS % 60).toFixed(1)
  return `${m}:${Number(s) < 10 ? '0' : ''}${s}`
}

/**
 * Parse what an operator types into a time field. Bare numbers are seconds.
 * Accepts "1.5", "1,5", "2s", "1500ms", "1:30", "1:02:03.5". Returns ms, or null when unreadable.
 */
export function parseTime(input: string): number | null {
  const text = input.trim().toLowerCase().replace(',', '.')
  if (text === '') return null
  let ms: number
  const unit = /^(\d+(?:\.\d*)?|\.\d+)\s*(ms|s|sec|m|min)?$/.exec(text)
  if (unit) {
    const n = Number(unit[1])
    const u = unit[2] ?? 's'
    ms = u === 'ms' ? n : u === 'm' || u === 'min' ? n * 60_000 : n * 1000
  } else {
    const clock = /^(?:(\d+):)?(\d+):(\d+(?:\.\d*)?)$/.exec(text)
    if (!clock) return null
    const h = Number(clock[1] ?? 0)
    const m = Number(clock[2])
    const s = Number(clock[3])
    if (s >= 60 || (clock[1] !== undefined && m >= 60)) return null
    ms = ((h * 60 + m) * 60 + s) * 1000
  }
  if (!Number.isFinite(ms)) return null
  return Math.min(MAX_TIME_MS, Math.max(0, Math.round(ms)))
}

export function formatDb(db: number): string {
  if (db <= -60) return '−∞ dB'
  const r = Math.round(db * 10) / 10
  return `${r > 0 ? '+' : r < 0 ? '−' : ''}${trimZeros(Math.abs(r).toFixed(1))} dB`
}

export function formatPan(pan: number): string {
  const p = Math.round(pan * 100)
  if (p === 0) return 'Centre'
  return p < 0 ? `${-p}% left` : `${p}% right`
}

export function formatPercent(v: number): string {
  return `${Math.round(v * 100)}%`
}

export function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}
