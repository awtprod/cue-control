import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handleMediaRequest, MediaRegistry, SERVABLE_EXTENSIONS } from '../../../src/main/mediaProtocol'
import { allowDevice, allowPermission } from '../../../src/main/media/permissions'
import { filtersFor, pickMedia, PROBE_TIMEOUT_MS, type PickDeps } from '../../../src/main/media/pick'
import { placeOutput, samePlacement } from '../../../src/main/media/placement'
import type { MediaKind } from '../../../src/shared/schema'
import { silentLogger } from './fakes'

function deps(over: Partial<PickDeps> = {}): PickDeps & { probed: Array<[string, MediaKind, number]> } {
  const probed: Array<[string, MediaKind, number]> = []
  return {
    probed,
    showOpenDialog: () => Promise.resolve('/shows/media/clip.webm'),
    probe: (p, k, t) => {
      probed.push([p, k, t])
      return Promise.resolve({ durationMs: 2_000.4, width: 1920, height: 1080, error: null })
    },
    toStored: (abs) => abs.replace('/shows/', ''),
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

  it('probes the picked file (bounded) and stores its path the show way', async () => {
    const d = deps()
    await expect(pickMedia('video', d)).resolves.toEqual({ path: 'media/clip.webm', kind: 'video', durationMs: 2_000, width: 1920, height: 1080 })
    expect(d.probed).toEqual([['/shows/media/clip.webm', 'video', PROBE_TIMEOUT_MS]])
  })

  it('a cancelled dialog is null and probes nothing', async () => {
    const d = deps({ showOpenDialog: () => Promise.resolve(null) })
    await expect(pickMedia('audio', d)).resolves.toBeNull()
    expect(d.probed).toEqual([])
  })

  it('a file that will not probe (or a prober that throws) still returns a ref with nulls', async () => {
    const failing = deps({ probe: () => Promise.resolve({ durationMs: null, width: null, height: null, error: 'timed out' }) })
    await expect(pickMedia('video', failing)).resolves.toEqual({ path: 'media/clip.webm', kind: 'video', durationMs: null, width: null, height: null })
    const throwing = deps({ probe: () => Promise.reject(new Error('boom')) })
    await expect(pickMedia('audio', throwing)).resolves.toEqual({ path: 'media/clip.webm', kind: 'audio', durationMs: null, width: null, height: null })
  })

  it('keeps only what the kind can have', async () => {
    await expect(pickMedia('audio', deps())).resolves.toMatchObject({ durationMs: 2_000, width: null, height: null })
    await expect(pickMedia('image', deps())).resolves.toMatchObject({ durationMs: null, width: 1920, height: 1080 })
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
  it('our windows may select speakers and read audio device labels; nothing else, and nobody else', () => {
    const q = (permission: string, kind: 'request' | 'check', mediaTypes: string[] = [], fromOurWindow = true) => allowPermission({ permission, kind, mediaTypes, fromOurWindow })
    expect(q('speaker-selection', 'request')).toBe(true)
    expect(q('media', 'check', ['audio'])).toBe(true)
    expect(q('media', 'check', ['video'])).toBe(false)
    expect(q('media', 'request', ['audio'])).toBe(false) // never capture
    for (const p of ['geolocation', 'notifications', 'clipboard-read', 'display-capture', 'midi', 'openExternal', 'fullscreen', 'unknown']) {
      expect(q(p, 'request')).toBe(false)
      expect(q(p, 'check')).toBe(false)
    }
    expect(q('speaker-selection', 'request', [], false)).toBe(false)
    expect(q('media', 'check', ['audio'], false)).toBe(false)
    expect(allowDevice()).toBe(false)
  })
})

describe('output placement', () => {
  const primary = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 25, width: 1920, height: 1055 } }
  const side = { id: 7, primary: false, bounds: { x: 1920, y: 0, width: 1280, height: 1024 }, workArea: { x: 1920, y: 0, width: 1280, height: 1024 } }

  it('fullscreen on a connected display; a 16:9 window on the primary otherwise', () => {
    expect(placeOutput({ displayId: 7 }, [primary, side])).toEqual({ mode: 'fullscreen', displayId: 7, bounds: side.bounds })
    const w = placeOutput({ displayId: null }, [primary, side])
    expect(w.mode).toBe('windowed')
    if (w.mode !== 'windowed') return
    expect(w.missingDisplayId).toBeNull()
    expect(w.bounds.width / w.bounds.height).toBeCloseTo(16 / 9, 2)
    expect(w.bounds.y).toBeGreaterThanOrEqual(25)
    expect(placeOutput({ displayId: 9 }, [primary])).toMatchObject({ mode: 'windowed', missingDisplayId: 9 })
    // previews cascade
    expect(placeOutput({ displayId: null }, [primary], 1).bounds.x).toBeGreaterThan(w.bounds.x)
  })

  it('windowed placements compare equal so a resized preview is left alone', () => {
    expect(samePlacement(placeOutput({ displayId: null }, [primary], 0), placeOutput({ displayId: null }, [primary], 3))).toBe(true)
    expect(samePlacement(placeOutput({ displayId: 7 }, [primary, side]), placeOutput({ displayId: null }, [primary, side]))).toBe(false)
  })
})
