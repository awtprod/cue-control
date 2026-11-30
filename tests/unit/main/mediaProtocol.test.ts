import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { handleMediaRequest, MediaRegistry, parseRange } from '../../../src/main/mediaProtocol'
import { createAudioCue, createShow } from '../../../src/shared/defaults'

let dir: string
const bytes = Buffer.from(Array.from({ length: 1_000 }, (_, i) => i % 251))

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cue-media-'))
  await writeFile(join(dir, 'tone.wav'), bytes)
  await writeFile(join(dir, 'secret.txt'), 'not referenced')
  await writeFile(join(dir, 'notes.txt'), 'referenced, but not media')
  await writeFile(join(dir, 'id_ed25519'), 'a key')
  await writeFile(join(dir, 'clip.mp4'), bytes)
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function setup() {
  const show = createShow()
  show.scenes[0]!.cues.push(createAudioCue({ media: { path: 'tone.wav', kind: 'audio', durationMs: 1_000, width: null, height: null } }))
  const registry = new MediaRegistry()
  const showFile = join(dir, 'show.cueshow')
  registry.update(show, showFile)
  const ref = show.scenes[0]!.cues[0]!
  const url = ref.type === 'audio' && ref.media ? registry.urlFor(ref.media, showFile) : null
  if (url === null) throw new Error('no url')
  return { registry, url, show, showFile }
}

describe('cue-media:// protocol', () => {
  it('serves a referenced file with its content type and range support', async () => {
    const { registry, url } = setup()
    expect(url).toMatch(/^cue-media:\/\/media\/[A-Za-z0-9_-]{40,}$/)
    expect(url).not.toContain('tone')
    const full = await handleMediaRequest(new Request(url), registry)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('audio/wav')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes)
  })

  it('a range request returns 206 with exactly the requested bytes', async () => {
    const { registry, url } = setup()
    const res = await handleMediaRequest(new Request(url, { headers: { range: 'bytes=100-199' } }), registry)
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 100-199/1000')
    expect(res.headers.get('content-length')).toBe('100')
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes.subarray(100, 200))
    const tail = await handleMediaRequest(new Request(url, { headers: { range: 'bytes=-10' } }), registry)
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(bytes.subarray(990))
    const open = await handleMediaRequest(new Request(url, { headers: { range: 'bytes=995-' } }), registry)
    expect(open.headers.get('content-range')).toBe('bytes 995-999/1000')
    const bad = await handleMediaRequest(new Request(url, { headers: { range: 'bytes=5000-' } }), registry)
    expect(bad.status).toBe(416)
    expect(bad.headers.get('content-range')).toBe('bytes */1000')
  })

  it('an unreferenced file cannot be fetched, by path or by guessing', async () => {
    const { registry } = setup()
    const tries = [
      `cue-media://media/${encodeURIComponent(join(dir, 'secret.txt'))}`,
      'cue-media://media/../secret.txt',
      `cue-media://media/${registry.tokenForPath(join(dir, 'secret.txt'))}`,
      'cue-media://media/',
      'cue-media://other/abc',
    ]
    for (const u of tries) {
      const res = await handleMediaRequest(new Request(u), registry)
      expect(res.status, u).toBe(404)
    }
  })

  it('a file dropped from the show stops being served; live instances keep theirs', async () => {
    const { registry, url, show, showFile } = setup()
    const cue = show.scenes[0]!.cues.pop()!
    registry.update(show, showFile, [cue])
    expect((await handleMediaRequest(new Request(url), registry)).status).toBe(200)
    registry.update(show, showFile, [])
    expect((await handleMediaRequest(new Request(url), registry)).status).toBe(404)
  })

  it('rejects other methods', async () => {
    const { registry, url } = setup()
    expect((await handleMediaRequest(new Request(url, { method: 'POST', body: 'x' }), registry)).status).toBe(405)
  })

  it('parseRange edge cases', () => {
    expect(parseRange(null, 10)).toBeNull()
    expect(parseRange('bytes=0-0', 10)).toEqual({ start: 0, end: 0 })
    expect(parseRange('bytes=5-100', 10)).toEqual({ start: 5, end: 9 })
    expect(parseRange('bytes=0-1,4-5', 10)).toBeNull()
    expect(parseRange('bytes=-0', 10)).toBe('unsatisfiable')
    expect(parseRange('bytes=7-3', 10)).toBe('unsatisfiable')
  })

  it('a show that references non-media files cannot fetch them, and a ref of the wrong kind is refused', async () => {
    const show = createShow()
    const ref = (path: string, kind: 'audio' | 'video' | 'image') => ({ path, kind, durationMs: null, width: null, height: null })
    show.scenes[0]!.cues.push(
      createAudioCue({ media: ref('notes.txt', 'audio') }),
      createAudioCue({ media: ref('id_ed25519', 'audio') }),
      createAudioCue({ media: ref(join(dir, 'secret.txt'), 'audio') }),
      createAudioCue({ media: ref('clip.mp4', 'audio') }),
    )
    const registry = new MediaRegistry()
    const showFile = join(dir, 'show.cueshow')
    registry.update(show, showFile)
    for (const name of ['notes.txt', 'id_ed25519', 'secret.txt']) {
      const url = `cue-media://media/${registry.tokenForPath(join(dir, name))}`
      expect((await handleMediaRequest(new Request(url), registry)).status, name).toBe(404)
    }
    expect(registry.urlFor(ref('notes.txt', 'audio'), showFile)).toBeNull()
    // an mp4 soundtrack is fine for audio, but an mp4 is not an image
    expect(registry.urlFor(ref('clip.mp4', 'audio'), showFile)).not.toBeNull()
    const asImage = createShow()
    asImage.scenes[0]!.cues.push(createAudioCue({ media: ref('clip.mp4', 'image') }))
    registry.update(asImage, showFile)
    expect(registry.urlFor(ref('clip.mp4', 'image'), showFile)).toBeNull()
  })
})
