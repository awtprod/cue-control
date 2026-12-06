import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handleMediaRequest, MediaRegistry, SERVABLE_EXTENSIONS } from '../../../src/main/mediaProtocol'
import { allowDevice, allowPermission, MIDI_HOST_ROLE } from '../../../src/main/media/permissions'
import { AUDIO_KEY } from '../../../src/main/media/router'
import { filtersFor, pickMedia, reprobeMedia, type PickDeps, type ReprobeDeps } from '../../../src/main/media/pick'
import { placeOutput, samePlacement } from '../../../src/main/media/placement'
import type { MediaKind } from '../../../src/shared/schema'
import { silentLogger } from './fakes'

function deps(over: Partial<PickDeps> = {}): PickDeps & { probed: Array<[string, MediaKind]> } {
  const probed: Array<[string, MediaKind]> = []
  return {
    probed,
    showOpenDialog: () => Promise.resolve('/shows/media/clip.webm'),
    probe: (p, k) => {
      probed.push([p, k])
      return Promise.resolve({ durationMs: 2_000.4, width: 1920, height: 1080, error: null })
    },
    log: silentLogger(),
    ...over,
  }
}

describe('media.pick', () => {
  it('filters the dialog by exactly what the protocol serves for the kind', () => {
    for (const kind of ['audio', 'video', 'image'] as const) {
      const [f] = filtersFor(kind)
      expect(new Set(f?.extensions.map((e) => `.${e}`))).toEqual(SERVABLE_EXTENSIONS[kind])
    }
  })

  it('probes the picked file and returns its absolute path', async () => {
    const d = deps()
    await expect(pickMedia('video', d)).resolves.toEqual({ path: '/shows/media/clip.webm', kind: 'video', durationMs: 2_000, width: 1920, height: 1080 })
    expect(d.probed).toEqual([['/shows/media/clip.webm', 'video']])
  })

  it('a cancelled dialog is null and probes nothing', async () => {
    const d = deps({ showOpenDialog: () => Promise.resolve(null) })
    await expect(pickMedia('audio', d)).resolves.toBeNull()
    expect(d.probed).toEqual([])
  })

  it('a file that will not probe (or a prober that throws) still returns a ref with nulls', async () => {
    const failing = deps({ probe: () => Promise.resolve({ durationMs: null, width: null, height: null, error: 'timed out' }) })
    await expect(pickMedia('video', failing)).resolves.toEqual({ path: '/shows/media/clip.webm', kind: 'video', durationMs: null, width: null, height: null })
    const throwing = deps({ probe: () => Promise.reject(new Error('boom')) })
    await expect(pickMedia('audio', throwing)).resolves.toEqual({ path: '/shows/media/clip.webm', kind: 'audio', durationMs: null, width: null, height: null })
  })

  it('keeps only what the kind can have', async () => {
    await expect(pickMedia('audio', deps())).resolves.toMatchObject({ durationMs: 2_000, width: null, height: null })
    await expect(pickMedia('image', deps())).resolves.toMatchObject({ durationMs: null, width: 1920, height: 1080 })
  })
})

describe('media.reprobe', () => {
  const stored = { path: 'media/tone.ogg', kind: 'audio' as const, durationMs: null, width: null, height: null }
  const rdeps = (over: Partial<ReprobeDeps> = {}): ReprobeDeps & { probed: string[] } => {
    const probed: string[] = []
    return {
      probed,
      findRef: (id) => (id === 'cue-1' ? stored : null),
      resolve: (p) => `/shows/${p}`,
      probe: (abs) => {
        probed.push(abs)
        return Promise.resolve({ durationMs: 3006.5, width: null, height: null, error: null })
      },
      log: silentLogger(),
      ...over,
    }
  }

  it("reads the cue's file again, resolving the path from the loaded show, and keeps its stored path", async () => {
    const d = rdeps()
    await expect(reprobeMedia('cue-1', d)).resolves.toEqual({ ok: true, ref: { ...stored, durationMs: 3007 }, error: null })
    expect(d.probed).toEqual(['/shows/media/tone.ogg'])
  })

  it('a cue without media, an unknown cue, or an unresolvable path is refused without probing', async () => {
    const d = rdeps({ resolve: () => null })
    await expect(reprobeMedia('nope', d)).resolves.toMatchObject({ ok: false })
    await expect(reprobeMedia('cue-1', d)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Save the show/) })
    expect(d.probed).toEqual([])
  })

  it('when the length still cannot be read, the ref says so and the error says why', async () => {
    const d = rdeps({ probe: () => Promise.resolve({ durationMs: null, width: null, height: null, error: 'Probing timed out (2 attempts of 8000 ms)' }) })
    await expect(reprobeMedia('cue-1', d)).resolves.toEqual({ ok: true, ref: stored, error: 'Probing timed out (2 attempts of 8000 ms)' })
  })
})

describe('temporary media URLs (probing a file outside the show)', () => {
  it('serves the file until released, never a non-media file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cue-temp-'))
    try {
      await writeFile(join(dir, 'clip.webm'), 'x')
      const registry = new MediaRegistry()
      expect(registry.temporaryUrl(join(dir, 'notes.txt'), 'video')).toBeNull()
      const a = registry.temporaryUrl(join(dir, 'clip.webm'), 'video')
      const b = registry.temporaryUrl(join(dir, 'clip.webm'), 'video')
      expect(a?.url).toBe(b?.url)
      const get = async () => (await handleMediaRequest(new Request(a!.url), registry)).status
      expect(await get()).toBe(200)
      a!.release()
      a!.release() // idempotent
      expect(await get()).toBe(200) // b still holds it
      b!.release()
      expect(await get()).toBe(404)
      // show updates do not drop a temporary entry
      const c = registry.temporaryUrl(join(dir, 'clip.webm'), 'video')
      registry.update({ scenes: [] } as never, null)
      expect(await get()).toBe(200)
      c!.release()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('responses allow CORS so players can route media through Web Audio', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cue-temp-'))
    try {
      await writeFile(join(dir, 'a.wav'), 'x')
      const registry = new MediaRegistry()
      const t = registry.temporaryUrl(join(dir, 'a.wav'), 'audio')
      const res = await handleMediaRequest(new Request(t!.url), registry)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      t!.release()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('permissions', () => {
  const q = (permission: string, kind: 'request' | 'check', mediaTypes: string[] = [], fromOurWindow = true, mainFrame = true, role: string | null = 'control') =>
    allowPermission({ permission, kind, mediaTypes, fromOurWindow, mainFrame, role: fromOurWindow ? role : null })

  it('our windows may select speakers, read audio device labels and use MIDI without SysEx; nothing else, and nobody else', () => {
    expect(q('speaker-selection', 'request')).toBe(true)
    // Web MIDI: only the audio window's main frame. Electron 45 asks `midiSysex` for { sysex: false },
    // so both names are granted there; SysEx itself is kept out by the host and main (src/shared/midi.ts).
    for (const p of ['midi', 'midiSysex']) {
      for (const kind of ['request', 'check'] as const) {
        expect(q(p, kind, [], true, true, 'audio')).toBe(true)
        expect(q(p, kind, [], true, true, 'control')).toBe(false)
        expect(q(p, kind, [], true, true, 'output:o1')).toBe(false)
        expect(q(p, kind, [], true, false, 'audio')).toBe(false) // a subframe of the audio window
        expect(q(p, kind, [], false, true, null)).toBe(false)
      }
    }
    expect(q('media', 'check', ['audio'])).toBe(true)
    expect(q('media', 'check', ['video'])).toBe(false)
    expect(q('media', 'request', ['audio'])).toBe(false) // never capture
    expect(q('speaker-selection', 'request', [], false)).toBe(false)
    expect(q('media', 'check', ['audio'], false)).toBe(false)
    expect(allowDevice()).toBe(false)
  })

  it('Web MIDI is granted to the window that hosts it: the audio window', () => {
    expect(MIDI_HOST_ROLE).toBe(AUDIO_KEY)
  })

  it('item 10: only the main frame of our window, never a subframe', () => {
    expect(q('speaker-selection', 'request', [], true, false)).toBe(false)
    expect(q('media', 'check', ['audio'], true, false)).toBe(false)
  })

  it('item 10: the operator UI gets no clipboard, notification or fullscreen permission (default deny)', () => {
    for (const p of ['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen', 'geolocation', 'display-capture', 'midi', 'midiSysex', 'openExternal', 'hid', 'serial', 'usb', 'unknown']) {
      expect(q(p, 'request')).toBe(false)
      expect(q(p, 'check')).toBe(false)
    }
  })
})

describe('output placement (item 11)', () => {
  const primary = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 25, width: 1920, height: 1055 } }
  const side = { id: 7, primary: false, bounds: { x: 1920, y: 0, width: 1280, height: 1024 }, workArea: { x: 1920, y: 0, width: 1280, height: 1024 } }
  const both = [primary, side]

  it('fullscreen: true is frameless fullscreen on the chosen display, or on the primary for displayId null', () => {
    expect(placeOutput({ displayId: 7, fullscreen: true }, both)).toEqual({ mode: 'fullscreen', displayId: 7, bounds: side.bounds, missingDisplayId: null })
    expect(placeOutput({ displayId: null, fullscreen: true }, both)).toEqual({ mode: 'fullscreen', displayId: 1, bounds: primary.bounds, missingDisplayId: null })
  })

  it('fullscreen: false is a resizable 16:9 window on the chosen display (or the primary)', () => {
    const onSide = placeOutput({ displayId: 7, fullscreen: false }, both)
    expect(onSide).toMatchObject({ mode: 'windowed', displayId: 7, missingDisplayId: null })
    expect(onSide.bounds.x).toBeGreaterThanOrEqual(1920)
    expect(onSide.bounds.width / onSide.bounds.height).toBeCloseTo(16 / 9, 2)
    const onPrimary = placeOutput({ displayId: null, fullscreen: false }, both)
    expect(onPrimary).toMatchObject({ mode: 'windowed', displayId: 1 })
    expect(onPrimary.bounds.y).toBeGreaterThanOrEqual(25)
    expect(placeOutput({ displayId: null, fullscreen: false }, both, 1).bounds.x).toBeGreaterThan(onPrimary.bounds.x) // cascade
  })

  it('a display that is not connected: a normal window on the primary, never fullscreen over it, flagged for a warning', () => {
    const fs = placeOutput({ displayId: 9, fullscreen: true }, [primary])
    expect(fs).toMatchObject({ mode: 'windowed', displayId: 1, missingDisplayId: 9 })
    expect(fs.bounds.width).toBeLessThan(primary.bounds.width)
    expect(fs.bounds.width / fs.bounds.height).toBeCloseTo(16 / 9, 2)
    expect(placeOutput({ displayId: 9, fullscreen: false }, [primary])).toMatchObject({ mode: 'windowed', displayId: 1, missingDisplayId: 9 })
  })

  it('when the missing display appears, the output goes to it as configured', () => {
    const before = placeOutput({ displayId: 7, fullscreen: true }, [primary])
    const after = placeOutput({ displayId: 7, fullscreen: true }, both)
    expect(after).toEqual({ mode: 'fullscreen', displayId: 7, bounds: side.bounds, missingDisplayId: null })
    expect(samePlacement(before, after)).toBe(false)
  })

  it('a window that stays windowed on the same display is left alone; a display or mode change is not', () => {
    expect(samePlacement(placeOutput({ displayId: null, fullscreen: false }, both, 0), placeOutput({ displayId: null, fullscreen: false }, both, 3))).toBe(true)
    expect(samePlacement(placeOutput({ displayId: 7, fullscreen: false }, both), placeOutput({ displayId: null, fullscreen: false }, both))).toBe(false)
    expect(samePlacement(placeOutput({ displayId: 7, fullscreen: true }, both), placeOutput({ displayId: 7, fullscreen: false }, both))).toBe(false)
  })
})
