// The script's path is stored by the same rules as media paths (DESIGN.md 3.4): it follows the show
// when the file is saved elsewhere, is remapped with media, and its network computer is asked about.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MediaTrust, TRUSTED_HOSTS_FILE } from '../../../src/main/mediaTrust'
import { rebaseMediaPaths, toStoredMediaPath } from '../../../src/main/show/paths'
import { remapMediaPaths } from '../../../src/renderer/control/model/edits'
import { createAudioCue, createShow } from '../../../src/shared/defaults'
import { isMediaCue, type Show } from '../../../src/shared/schema'

function showWithScript(path: string | null): Show {
  const show = createShow('Scripted')
  show.script = path === null ? null : { path }
  return show
}

describe.skipIf(process.platform === 'win32')('rebaseMediaPaths and the script', () => {
  it('re-points a relative script at the same file from the new folder', () => {
    const next = rebaseMediaPaths(showWithScript('script/play.pdf'), '/a/show.cueshow', '/b/show.cueshow')
    // Outside the new folder: stored absolute (toStoredMediaPath never writes "../").
    expect(next.script).toEqual({ path: toStoredMediaPath('/a/script/play.pdf', '/b/show.cueshow') })
    expect(next.script?.path).toBe('/a/script/play.pdf')
  })

  it('keeps a script inside the new folder relative', () => {
    const next = rebaseMediaPaths(showWithScript('/a/script/play.pdf'), '/b/show.cueshow', '/a/show.cueshow')
    expect(next.script?.path).toBe('script/play.pdf')
  })

  it('leaves a relative script alone for an untitled show that has never been saved', () => {
    expect(rebaseMediaPaths(showWithScript('script/play.pdf'), null, '/b/show.cueshow').script?.path).toBe('script/play.pdf')
  })

  it('keeps an absolute script absolute when it is outside the new folder', () => {
    expect(rebaseMediaPaths(showWithScript('/elsewhere/play.pdf'), '/a/show.cueshow', '/b/show.cueshow').script?.path).toBe('/elsewhere/play.pdf')
  })

  it('keeps a null script null', () => {
    expect(rebaseMediaPaths(showWithScript(null), '/a/show.cueshow', '/b/show.cueshow').script).toBeNull()
  })

  it('does not change the show it was given, and still rebases media', () => {
    const show = showWithScript('script/play.pdf')
    show.scenes[0]?.cues.push(createAudioCue({ id: 'a1', media: { path: 'media/a.wav', kind: 'audio', durationMs: null, width: null, height: null } }))
    const before = structuredClone(show)
    const next = rebaseMediaPaths(show, '/a/show.cueshow', '/b/show.cueshow')
    expect(show).toEqual(before)
    expect(next).not.toBe(show)
    expect(next.script).not.toBe(show.script)
    const cue = next.scenes[0]?.cues[0]
    expect(cue && isMediaCue(cue) ? cue.media?.path : null).toBe('/a/media/a.wav')
  })
})

describe('remapMediaPaths and the script', () => {
  it('maps the script path through the map', () => {
    const show = showWithScript('old/play.pdf')
    const next = remapMediaPaths(show, new Map([['old/play.pdf', 'new/play.pdf']]))
    expect(next.script).toEqual({ path: 'new/play.pdf' })
    expect(show.script).toEqual({ path: 'old/play.pdf' })
  })

  it('leaves a script that is not in the map, and returns the same show when nothing changes', () => {
    const show = showWithScript('old/play.pdf')
    expect(remapMediaPaths(show, new Map([['other.wav', 'x.wav']]))).toBe(show)
    expect(remapMediaPaths(show, new Map())).toBe(show)
    expect(remapMediaPaths(showWithScript(null), new Map([['a', 'b']])).script).toBeNull()
  })

  it('remaps media and script together', () => {
    const show = showWithScript('s.pdf')
    show.scenes[0]?.cues.push(createAudioCue({ id: 'a1', media: { path: 'a.wav', kind: 'audio', durationMs: null, width: null, height: null } }))
    const next = remapMediaPaths(show, new Map([['s.pdf', 't.pdf'], ['a.wav', 'b.wav']]))
    expect(next.script?.path).toBe('t.pdf')
    const cue = next.scenes[0]?.cues[0]
    expect(cue && isMediaCue(cue) ? cue.media?.path : null).toBe('b.wav')
  })
})

describe('MediaTrust.untrustedHosts and the script', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cue-script-trust-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const LOCAL_SHOW = String.raw`C:\Shows\tonight.cueshow`

  it('reports a script on an untrusted network computer', () => {
    const trust = new MediaTrust({ filePath: null, platform: 'win32' })
    expect(trust.untrustedHosts(showWithScript(String.raw`\\fileserver\share\play.pdf`), LOCAL_SHOW)).toEqual(['fileserver'])
  })

  it('does not report a trusted computer, a local path or no script', async () => {
    const trust = new MediaTrust({ filePath: null, platform: 'win32' })
    expect(trust.untrustedHosts(showWithScript(String.raw`C:\Scripts\play.pdf`), LOCAL_SHOW)).toEqual([])
    expect(trust.untrustedHosts(showWithScript('script/play.pdf'), LOCAL_SHOW)).toEqual([])
    expect(trust.untrustedHosts(showWithScript(null), LOCAL_SHOW)).toEqual([])
    await trust.trust(['fileserver'])
    expect(trust.untrustedHosts(showWithScript(String.raw`\\FileServer\share\play.pdf`), LOCAL_SHOW)).toEqual([])
  })

  it('reads trust from the saved file too', () => {
    const filePath = join(dir, TRUSTED_HOSTS_FILE)
    writeFileSync(filePath, JSON.stringify({ version: 1, hosts: ['fileserver'] }))
    const trust = new MediaTrust({ filePath, platform: 'win32' })
    expect(trust.untrustedHosts(showWithScript(String.raw`\\fileserver\share\play.pdf`), LOCAL_SHOW)).toEqual([])
  })

  it('reports the script host last and once, after the media hosts', () => {
    const trust = new MediaTrust({ filePath: null, platform: 'win32' })
    const show = showWithScript(String.raw`\\fileserver\share\play.pdf`)
    show.scenes[0]?.cues.push(createAudioCue({ id: 'a1', media: { path: String.raw`\\nas\m\a.wav`, kind: 'audio', durationMs: null, width: null, height: null } }), createAudioCue({ id: 'a2', media: { path: String.raw`\\fileserver\m\b.wav`, kind: 'audio', durationMs: null, width: null, height: null } }))
    expect(trust.untrustedHosts(show, LOCAL_SHOW)).toEqual(['nas', 'fileserver'])
  })
})
