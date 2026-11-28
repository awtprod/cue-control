import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkMedia } from '../../../src/main/mediaCheck'
import { resolveMediaPath } from '../../../src/main/show'
import { createAudioCue, createLightCue, createShow, createVideoCue } from '../../../src/shared/defaults'
import type { Show } from '../../../src/shared/schema'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cue-check-'))
  writeFileSync(join(dir, 'here.ogg'), 'x')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const ref = (path: string, kind: 'audio' | 'video' = 'audio') => ({ path, kind, durationMs: null, width: null, height: null })

function show(): Show {
  const s = createShow()
  const out = s.videoOutputs[0]?.id ?? ''
  s.scenes[0]?.cues.push(
    createAudioCue({ id: 'a-here', media: ref('here.ogg') }),
    createAudioCue({ id: 'a-gone', media: ref('gone.ogg') }),
    createAudioCue({ id: 'a-gone-too', media: ref('gone.ogg') }),
    createVideoCue(out, { id: 'v-abs', media: ref(join(dir, 'nope.webm'), 'video') }),
    createAudioCue({ id: 'a-none', media: null }),
    createLightCue({ id: 'l' }),
  )
  return s
}

describe('media.check (item 12)', () => {
  it('lists every cue whose file cannot be read, resolving paths with main’s rule', async () => {
    const file = join(dir, 'show.cueshow')
    const r = await checkMedia(show(), { resolve: (p) => resolveMediaPath(p, file) })
    expect(r.complete).toBe(true)
    expect(r.missing.map((m) => m.cueId).sort()).toEqual(['a-gone', 'a-gone-too', 'v-abs'])
    expect(r.missing.find((m) => m.cueId === 'a-gone')?.path).toBe('gone.ogg')
  })

  it('a relative path in an untitled show cannot be resolved, so it counts as missing', async () => {
    const r = await checkMedia(show(), { resolve: (p) => resolveMediaPath(p, null) })
    expect(r.missing.map((m) => m.cueId)).toContain('a-here')
  })

  it('is bounded in time', async () => {
    const r = await checkMedia(show(), { resolve: (p) => p, readable: () => new Promise(() => undefined), timeoutMs: 50 })
    expect(r.complete).toBe(false)
  })
})
