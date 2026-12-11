// Inline SVG icons. Cue types differ in shape, not only colour: a speaker, a film frame, a lamp,
// a MIDI (5-pin DIN) socket, a stack of tracks with a note for a playlist, a note sent elsewhere
// (Spotify).

import type { CueType } from '../../../shared/schema'

interface IconProps {
  size?: number
  className?: string
}

const base = (size: number) => ({ width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true as const, focusable: false as const })

export function AudioIcon({ size = 18, className }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" />
      <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

export function VideoIcon({ size = 18, className }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <rect x="3" y="5" width="18" height="14" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M3 9h18M3 15h18M7.5 5v4M12 5v4M16.5 5v4M7.5 15v4M12 15v4M16.5 15v4" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  )
}

export function LightIcon({ size = 18, className }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z" fill="currentColor" />
      <path d="M9.5 18.5h5M10.3 21h3.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/** A 5-pin DIN socket, the MIDI connector: a ring, five pins in an arc and the key notch. */
export function MidiIcon({ size = 18, className }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M10.5 3.6v2.2h3V3.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      {[
        [6.6, 12.9],
        [8.2, 8.7],
        [12, 7.6],
        [15.8, 8.7],
        [17.4, 12.9],
      ].map(([x, y]) => (
        <circle key={`${x}`} cx={x} cy={y} r="1.35" fill="currentColor" />
      ))}
    </svg>
  )
}

/** A playlist: three lines of tracks and a note beside them. */
export function PlaylistIcon({ size = 18, className }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <path d="M3.5 6h11M3.5 11h11M3.5 16h6.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M18 5.5v9.7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M18 5.5l3 1.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <ellipse cx="16" cy="16.6" rx="2.4" ry="1.9" fill="currentColor" />
    </svg>
  )
}

export function SkipIcon({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M5 5v14l9-7z" fill="currentColor" />
      <path d="M17 5v14" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  )
}

/**
 * A Spotify cue: a music note with broadcast arcs, for "music played somewhere else, remotely".
 * Deliberately not Spotify's logo.
 */
export function SpotifyIcon({ size = 18, className }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <path d="M10 5.5v9.2a3 3 0 1 1-1.8-2.75V4l7.3-1.6v2.4z" fill="currentColor" />
      <path d="M16.2 10.2a4 4 0 0 1 0 5.6M18.6 7.8a7.4 7.4 0 0 1 0 10.4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}

export function TypeIcon({ type, size, className }: IconProps & { type: CueType }) {
  const cls = `type-icon ti-${type} ${className ?? ''}`
  if (type === 'audio') return <AudioIcon size={size} className={cls} />
  if (type === 'video') return <VideoIcon size={size} className={cls} />
  if (type === 'midi') return <MidiIcon size={size} className={cls} />
  if (type === 'playlist') return <PlaylistIcon size={size} className={cls} />
  if (type === 'spotify') return <SpotifyIcon size={size} className={cls} />
  return <LightIcon size={size} className={cls} />
}

export function PlayIcon({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M7 4.5v15l12-7.5z" fill="currentColor" />
    </svg>
  )
}

export function StandbyIcon({ size = 16, filled }: IconProps & { filled: boolean }) {
  return (
    <svg {...base(size)}>
      <path d="M5 4l13 8-13 8z" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
    </svg>
  )
}

export function WarnIcon({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M12 3l10 18H2z" fill="currentColor" />
      <path d="M12 9.5v5M12 17.2v.3" stroke="var(--bg)" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  )
}

export function GripIcon({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      {[8, 16].map((x) => [6, 12, 18].map((y) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.6" fill="currentColor" />))}
    </svg>
  )
}

export function CloseIcon({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  )
}

export function UndoIcon({ size = 16, flip }: IconProps & { flip?: boolean }) {
  return (
    <svg {...base(size)} style={flip ? { transform: 'scaleX(-1)' } : undefined}>
      <path d="M9 7L4 12l5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M4.5 12H15a5 5 0 0 1 0 10h-2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}
