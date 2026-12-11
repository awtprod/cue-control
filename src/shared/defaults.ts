// Factories for new shows, scenes and cues. Defaults follow DESIGN.md section 3:
// audio: release none, fades 0/0. video: release replaced, fades 0/0, layer 0, fit contain.
// light: release replaced, fades 2000/2000 s-curve, duration null.
// midi: release replaced, fades 0/0 (MIDI has no fades), a note on channel 1 (note 0 on channel 1
// is avoided: some lighting software reads it as "toggle many buttons"), off at end, show's output.
// playlist: release next-go, fade in 0, fade out 3000 ms s-curve, shuffle, loop, 3 s crossfade.
// spotify: release next-go, fade in 0, fade out 5000 linear, duration null, the active device,
// volume 70, from the beginning, no shuffle.

import { newId } from './ids'
import {
  SHOW_FILE_VERSION,
  type AudioCue,
  type CueTiming,
  type DmxOutput,
  type LightCue,
  type MidiCue,
  type PlaylistCue,
  type Scene,
  type Show,
  type ShowSettings,
  type SpotifyCue,
  type VideoCue,
  type VideoOutput,
} from './schema'

export const DEFAULT_SETTINGS: Readonly<ShowSettings> = Object.freeze({
  goDebounceMs: 250,
  panicFadeMs: 1_500,
  audioOutputDeviceId: null,
  autoAdvanceScenes: true,
  midiOutputName: null,
})

function timing(overrides: Partial<CueTiming> = {}): CueTiming {
  return {
    preWaitMs: 0,
    fadeInMs: 0,
    fadeInCurve: 'linear',
    fadeOutMs: 0,
    fadeOutCurve: 'linear',
    durationMs: null,
    ...overrides,
  }
}

export function createVideoOutput(name = 'Output 1'): VideoOutput {
  return { id: newId(), name, displayId: null, fullscreen: false }
}

/**
 * New DMX outputs start switched off: an operator adding one on a shared venue network must not
 * start broadcasting zeros to universe 1 (and blacking out someone else's rig) before setting it up.
 */
export function createArtNetOutput(name = 'Art-Net'): Extract<DmxOutput, { kind: 'artnet' }> {
  return { id: newId(), name, kind: 'artnet', enabled: false, host: '255.255.255.255', universe: 1, interfaceAddress: null }
}

export function createSacnOutput(name = 'sACN'): Extract<DmxOutput, { kind: 'sacn' }> {
  return { id: newId(), name, kind: 'sacn', enabled: false, universe: 1, host: null, priority: 100, interfaceAddress: null }
}

export function createEnttecOutput(portPath: string, name = 'USB DMX', serialNumber: string | null = null): Extract<DmxOutput, { kind: 'enttec-pro' }> {
  return { id: newId(), name, kind: 'enttec-pro', enabled: false, portPath, serialNumber }
}

export function createScene(name = 'Scene 1'): Scene {
  return { id: newId(), name, color: null, notes: '', cues: [] }
}

export function createShow(name = 'Untitled show'): Show {
  return {
    version: SHOW_FILE_VERSION,
    id: newId(),
    name,
    settings: { ...DEFAULT_SETTINGS },
    videoOutputs: [createVideoOutput()],
    lighting: { outputs: [], fixtures: [], customProfiles: [] },
    scenes: [createScene()],
    script: null,
  }
}

export function createAudioCue(overrides: Partial<Omit<AudioCue, 'type'>> = {}): AudioCue {
  return {
    id: newId(),
    number: '',
    name: 'Audio cue',
    notes: '',
    color: null,
    enabled: true,
    start: { trigger: 'go' },
    timing: timing(),
    release: { on: 'none' },
    script: null,
    media: null,
    volumeDb: 0,
    pan: 0,
    loop: false,
    inMs: 0,
    outMs: null,
    outputDeviceId: null,
    ...overrides,
    type: 'audio',
  }
}

export function createVideoCue(
  outputId: string,
  overrides: Partial<Omit<VideoCue, 'type' | 'outputId'>> = {},
): VideoCue {
  return {
    id: newId(),
    number: '',
    name: 'Video cue',
    notes: '',
    color: null,
    enabled: true,
    start: { trigger: 'go' },
    timing: timing(),
    release: { on: 'replaced' },
    script: null,
    media: null,
    layer: 0,
    fit: 'contain',
    opacity: 1,
    volumeDb: 0,
    loop: false,
    inMs: 0,
    outMs: null,
    holdLastFrame: false,
    ...overrides,
    outputId,
    type: 'video',
  }
}

export function createLightCue(overrides: Partial<Omit<LightCue, 'type'>> = {}): LightCue {
  return {
    id: newId(),
    number: '',
    name: 'Light cue',
    notes: '',
    color: null,
    enabled: true,
    start: { trigger: 'go' },
    timing: timing({ fadeInMs: 2_000, fadeInCurve: 's-curve', fadeOutMs: 2_000, fadeOutCurve: 's-curve' }),
    release: { on: 'replaced' },
    script: null,
    look: {},
    ...overrides,
    type: 'light',
  }
}

export function createMidiCue(overrides: Partial<Omit<MidiCue, 'type'>> = {}): MidiCue {
  return {
    id: newId(),
    number: '',
    name: 'MIDI cue',
    notes: '',
    color: null,
    enabled: true,
    start: { trigger: 'go' },
    timing: timing(),
    release: { on: 'replaced' },
    script: null,
    message: { kind: 'note', channel: 1, note: 1, velocity: 127 },
    offAtEnd: true,
    outputName: null,
    ...overrides,
    type: 'midi',
  }
}

export function createPlaylistCue(overrides: Partial<Omit<PlaylistCue, 'type'>> = {}): PlaylistCue {
  return {
    id: newId(),
    number: '',
    name: 'Playlist',
    notes: '',
    color: null,
    enabled: true,
    start: { trigger: 'go' },
    timing: timing({ fadeOutMs: 3_000, fadeOutCurve: 's-curve' }),
    release: { on: 'next-go' },
    script: null,
    folder: null,
    order: 'shuffle',
    loop: true,
    crossfadeMs: 3_000,
    volumeDb: 0,
    outputDeviceId: null,
    ...overrides,
    type: 'playlist',
  }
}

export function createSpotifyCue(overrides: Partial<Omit<SpotifyCue, 'type'>> = {}): SpotifyCue {
  return {
    id: newId(),
    number: '',
    name: 'Spotify cue',
    notes: '',
    color: null,
    enabled: true,
    start: { trigger: 'go' },
    timing: timing({ fadeOutMs: 5_000 }),
    release: { on: 'next-go' },
    script: null,
    playlist: '',
    deviceName: null,
    shuffle: false,
    volumePercent: 70,
    startFrom: 'beginning',
    ...overrides,
    type: 'spotify',
  }
}
