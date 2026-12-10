import { createEngine, type Engine } from '../../../src/main/engine'
import { createAudioCue, createLightCue, createMidiCue, createPlaylistCue, createShow, createSpotifyCue, createVideoCue } from '../../../src/shared/defaults'
import type { FixtureState, MediaCommand, MidiCommand, SpotifyCommand } from '../../../src/shared/engine'
import type { AudioCue, Cue, Fixture, LightCue, LookEntry, MidiCue, PlaylistCue, Scene, Show, SpotifyCue, VideoCue } from '../../../src/shared/schema'

export const OUT = 'out-1'

export function look(entries: Record<string, number | Partial<LookEntry>>): Record<string, LookEntry> {
  const out: Record<string, LookEntry> = {}
  for (const [k, v] of Object.entries(entries)) {
    out[k] = typeof v === 'number' ? { intensity: v, color: null, cctK: null } : { intensity: 1, color: null, cctK: null, ...v }
  }
  return out
}

type Over<T> = Partial<Omit<T, 'timing' | 'type'>> & { timing?: Partial<Cue['timing']> }

export function light(id: string, o: Over<LightCue> = {}): LightCue {
  const base = createLightCue()
  return createLightCue({ ...o, id, name: o.name ?? id, timing: { ...base.timing, ...o.timing } })
}

export function audio(id: string, o: Over<AudioCue> = {}): AudioCue {
  const base = createAudioCue()
  return createAudioCue({
    media: { path: `${id}.wav`, kind: 'audio', durationMs: 10_000, width: null, height: null },
    ...o,
    id,
    name: o.name ?? id,
    timing: { ...base.timing, ...o.timing },
  })
}

export function video(id: string, o: Over<VideoCue> = {}): VideoCue {
  const base = createVideoCue(OUT)
  return createVideoCue(o.outputId ?? OUT, {
    media: { path: `${id}.mp4`, kind: 'video', durationMs: 10_000, width: 1920, height: 1080 },
    ...o,
    id,
    name: o.name ?? id,
    timing: { ...base.timing, ...o.timing },
  })
}

export function midi(id: string, o: Over<MidiCue> = {}): MidiCue {
  const base = createMidiCue()
  return createMidiCue({ ...o, id, name: o.name ?? id, timing: { ...base.timing, ...o.timing } })
}

export function playlist(id: string, o: Over<PlaylistCue> = {}): PlaylistCue {
  const base = createPlaylistCue()
  return createPlaylistCue({ folder: `${id}-music`, ...o, id, name: o.name ?? id, timing: { ...base.timing, ...o.timing } })
}

export function spotify(id: string, o: Over<SpotifyCue> = {}): SpotifyCue {
  const base = createSpotifyCue()
  return createSpotifyCue({ playlist: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', ...o, id, name: o.name ?? id, timing: { ...base.timing, ...o.timing } })
}

export const go = { trigger: 'go' } as const
export const withPrev = { trigger: 'with-previous' } as const
export const afterPrev = { trigger: 'after-previous' } as const

export function dmx(id: string): Fixture {
  return { id, name: id, kind: 'dmx', outputId: 'dmx-1', address: 1, profileId: 'dimmer' }
}

export function makeShow(scenes: Array<{ id: string; cues: Cue[] }>, fixtures: string[] = ['f1', 'f2', 'f3']): Show {
  const show = createShow('Test show')
  show.id = 'show-1'
  show.videoOutputs = [{ id: OUT, name: 'Main', displayId: null, fullscreen: false }]
  show.lighting.outputs = [{ id: 'dmx-1', name: 'Art-Net', kind: 'artnet', enabled: true, host: '255.255.255.255', universe: 0, interfaceAddress: null }]
  show.lighting.fixtures = fixtures.map(dmx)
  show.scenes = scenes.map((s): Scene => ({ id: s.id, name: s.id, color: null, notes: '', cues: s.cues }))
  return show
}

export interface Rig {
  engine: Engine
  commands: MediaCommand[]
  /** Every MIDI message the engine sent, in order. */
  midi: MidiCommand[]
  /** Every Spotify command the engine sent, in order. */
  spotify: SpotifyCommand[]
  changes: number
  panics: number
  logs: string[]
  now(): number
  /** Advance the fake clock by `ms` and tick once. */
  advance(ms: number): void
  /** Advance in `step` ms ticks, calling `sample` after each tick. */
  run(ms: number, step: number, sample?: (t: number) => void): void
  at(t: number): void
  frame(fixtureId: string): FixtureState
  instance(cueId: string): ReturnType<Engine['status']>['instances'][number] | undefined
  live(): string[]
  commandsFor(instanceId: string): MediaCommand['kind'][]
}

export function rig(show: Show, start = 1_000): Rig {
  let now = start
  const commands: MediaCommand[] = []
  const midiSent: MidiCommand[] = []
  const spotifySent: SpotifyCommand[] = []
  const logs: string[] = []
  const r: Rig = {
    engine: undefined as unknown as Engine,
    commands,
    midi: midiSent,
    spotify: spotifySent,
    changes: 0,
    panics: 0,
    logs,
    now: () => now,
    advance(ms) {
      now += ms
      r.engine.tick(now)
    },
    run(ms, step, sample) {
      const end = now + ms
      while (now < end) {
        now = Math.min(end, now + step)
        r.engine.tick(now)
        sample?.(now)
      }
    },
    at(t) {
      if (t < now) throw new Error('time only moves forward')
      now = t
      r.engine.tick(now)
    },
    frame(fixtureId) {
      const f = r.engine.lightFrame(now).get(fixtureId)
      if (!f) throw new Error(`no fixture ${fixtureId}`)
      return f
    },
    instance(cueId) {
      return r.engine.status().instances.find((i) => i.cueId === cueId)
    },
    live() {
      return r.engine.status().instances.map((i) => i.cueId)
    },
    commandsFor(instanceId) {
      return commands.filter((c) => 'instanceId' in c && c.instanceId === instanceId).map((c) => c.kind)
    },
  }
  r.engine = createEngine(show, {
    clock: () => now,
    onMediaCommand: (c) => commands.push(c),
    onMidiCommand: (c) => midiSent.push(c),
    onSpotifyCommand: (c) => spotifySent.push(c),
    onChange: () => {
      r.changes++
    },
    onPanic: () => {
      r.panics++
    },
    log: (level, message) => logs.push(`${level}: ${message}`),
  })
  r.engine.tick(now)
  return r
}
