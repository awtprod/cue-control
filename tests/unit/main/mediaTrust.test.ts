// A show file is data from elsewhere: main must not reach a network computer it names (on Windows,
// \\host\share\...) until the operator trusts that host. Static checks only: nothing here opens a
// network path; Windows path rules are applied through path.win32, on any platform.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkMedia } from '../../../src/main/mediaCheck'
import { MediaRegistry } from '../../../src/main/mediaProtocol'
import { createNetworkMediaReview, HOSTS_PER_QUESTION, mediaLocation, MediaTrust, TRUSTED_HOSTS_FILE } from '../../../src/main/mediaTrust'
import { resolveMediaPath } from '../../../src/main/show'
import { createAudioCue, createLightCue, createShow } from '../../../src/shared/defaults'
import type { Show } from '../../../src/shared/schema'

const W = 'win32' as const
const ref = (path: string) => ({ path, kind: 'audio' as const, durationMs: null, width: null, height: null })
function showWith(...paths: string[]): Show {
  const s = createShow('Imported show')
  s.scenes[0]?.cues.push(...paths.map((p, i) => createAudioCue({ id: `a${i}`, media: ref(p) })), createAudioCue({ id: 'none', media: null }), createLightCue({ id: 'l' }))
  return s
}
const LOCAL_SHOW = String.raw`C:\Shows\tonight.cueshow`

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cue-trust-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('where a media path points (Windows)', () => {
  it('UNC paths name a network computer, with either slash and in any case', () => {
    expect(mediaLocation(String.raw`\\NAS\media\a.wav`, W)).toEqual({ kind: 'network', host: 'nas' })
    expect(mediaLocation('//nas/media/a.wav', W)).toEqual({ kind: 'network', host: 'nas' })
    expect(mediaLocation(String.raw`\/192.0.2.7\c$\a.wav`, W)).toEqual({ kind: 'network', host: '192.0.2.7' })
    expect(mediaLocation(String.raw`\\?\UNC\nas\media\a.wav`, W)).toEqual({ kind: 'network', host: 'nas' })
    expect(mediaLocation(String.raw`\\evil.example@SSL@443\DavWWWRoot\a.wav`, W)).toEqual({ kind: 'network', host: 'evil.example@ssl@443' })
  })

  it('keeps device paths blocked even when the named host is trusted', async () => {
    const trust = new MediaTrust({ filePath: null, platform: W })
    await trust.trust(['nas'])
    for (const path of ['//./unc/nas/media/a.wav', '//./UNC/NAS/media/a.wav']) {
      const resolved = resolveMediaPath(path, LOCAL_SHOW, win32)!
      expect(mediaLocation(resolved, W)).toEqual({ kind: 'device' })
      expect(trust.allows(resolved, LOCAL_SHOW)).toBe(false)
    }
    expect(trust.allows('//?/UNC/nas/media/a.wav', LOCAL_SHOW)).toBe(true)
  })

  it('drive and long local paths are local', () => {
    expect(mediaLocation(String.raw`C:\Shows\a.wav`, W)).toEqual({ kind: 'local' })
    expect(mediaLocation(String.raw`\\?\C:\Shows\a.wav`, W)).toEqual({ kind: 'local' })
    expect(mediaLocation(String.raw`\Shows\a.wav`, W)).toEqual({ kind: 'local' })
  })

  it('other device-namespace paths and unreadable host names are never opened', () => {
    for (const p of [String.raw`\\.\pipe\x`, String.raw`\\?\GLOBALROOT\Device\Mup\evil\share\a.wav`, String.raw`\\?\UNC\\share\a.wav`, '\\\\\\share\\a.wav', '\\\\ho st\\share\\a.wav', '\\\\host\nname\\share\\a.wav']) {
      expect(mediaLocation(p, W), JSON.stringify(p)).toEqual({ kind: 'device' })
    }
  })

  it('other platforms have no such paths: //host/share is an ordinary local folder there', () => {
    expect(mediaLocation('//nas/media/a.wav', 'linux')).toEqual({ kind: 'local' })
    expect(mediaLocation('//nas/media/a.wav', 'darwin')).toEqual({ kind: 'local' })
  })

  it('a relative media path cannot leave the show folder for a network computer', () => {
    for (const stored of ['media/a.wav', String.raw`..\..\..\..\nas\media\a.wav`, '../..//nas/media/a.wav']) {
      const abs = resolveMediaPath(stored, LOCAL_SHOW, win32) as string
      expect(mediaLocation(abs, W), stored).toEqual({ kind: 'local' })
    }
    // Only an absolute reference does, and it is recognised after resolution.
    expect(mediaLocation(resolveMediaPath('//evil/share/a.wav', LOCAL_SHOW, win32) as string, W)).toEqual({ kind: 'network', host: 'evil' })
  })
})

describe('MediaTrust', () => {
  const evil = String.raw`\\evil\share\a.wav`

  it('local media is always allowed; a network computer only once trusted; device paths never', async () => {
    const trust = new MediaTrust({ filePath: null, platform: W })
    expect(trust.allows(String.raw`C:\Shows\a.wav`, LOCAL_SHOW)).toBe(true)
    expect(trust.allows(evil, LOCAL_SHOW)).toBe(false)
    expect(trust.allows(String.raw`\\.\pipe\x`, LOCAL_SHOW)).toBe(false)
    await trust.trust(['EVIL'])
    expect(trust.allows(evil, LOCAL_SHOW)).toBe(true)
    expect(trust.allows(String.raw`\\other\share\a.wav`, LOCAL_SHOW)).toBe(false)
    expect(trust.allows(String.raw`\\.\pipe\x`, LOCAL_SHOW)).toBe(false)
  })

  it('a show the operator opened from a network computer may use media on that same computer only', () => {
    const trust = new MediaTrust({ filePath: null, platform: W })
    const onNas = String.raw`\\nas\shows\tonight.cueshow`
    expect(trust.allows(String.raw`\\NAS\shows\media\a.wav`, onNas)).toBe(true)
    expect(trust.allows(evil, onNas)).toBe(false)
    expect(trust.untrustedHosts(showWith('media/a.wav', evil), onNas)).toEqual(['evil'])
  })

  it('lists each untrusted host a show names once, in order; trusted and local ones are left out', async () => {
    const trust = new MediaTrust({ filePath: null, platform: W })
    const show = showWith('media/a.wav', evil, String.raw`C:\Media\b.wav`, '//nas/media/c.wav', String.raw`\\EVIL\other\d.wav`, String.raw`\\.\pipe\x`)
    expect(trust.untrustedHosts(show, LOCAL_SHOW)).toEqual(['evil', 'nas'])
    await trust.trust(['nas'])
    expect(trust.untrustedHosts(show, LOCAL_SHOW)).toEqual(['evil'])
    expect(trust.untrustedHosts(show, null)).toEqual(['evil']) // an untitled show: absolute paths still resolve
  })

  it('remembers allowed hosts on this computer, and a production share stays allowed after a restart', async () => {
    const file = join(dir, TRUSTED_HOSTS_FILE)
    const first = new MediaTrust({ filePath: file, platform: W })
    await first.trust(['NAS'])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, hosts: ['nas'] })
    const second = new MediaTrust({ filePath: file, platform: W })
    expect(second.allows(String.raw`\\nas\media\a.wav`, LOCAL_SHOW)).toBe(true)
    expect(second.allows(evil, LOCAL_SHOW)).toBe(false)
  })

  it('keeps the trust file readable after approving many long multibyte host names', async () => {
    const file = join(dir, TRUSTED_HOSTS_FILE)
    const hosts = Array.from({ length: 1000 }, (_, i) => '庫'.repeat(250) + i)
    const trust = new MediaTrust({ filePath: file, platform: W })
    const earlier = ['studio', '𐐨'.repeat(140)]
    await trust.trust(earlier)
    await trust.trust(hosts)
    const saved = readFileSync(file)
    expect(saved.length).toBeLessThanOrEqual(256 * 1024)
    const persisted: string[] = JSON.parse(saved.toString('utf8')).hosts
    expect(persisted).toEqual(expect.arrayContaining(earlier))
    expect(persisted).toContain(hosts[0])
    const reopened = new MediaTrust({ filePath: file, platform: W })
    const persistedHosts = new Set(persisted)
    for (const host of [...earlier, ...hosts]) {
      const path = '//' + host + '/media/a.wav'
      expect(trust.allows(path, LOCAL_SHOW)).toBe(persistedHosts.has(host))
      expect(reopened.allows(path, LOCAL_SHOW)).toBe(persistedHosts.has(host))
    }
  })

  it('no list yet (a profile from before this check), or a damaged one: nothing is trusted, nothing throws', () => {
    const warnings: string[] = []
    const warn = (m: string) => warnings.push(m)
    expect(new MediaTrust({ filePath: join(dir, 'absent.json'), platform: W, warn }).allows(evil, LOCAL_SHOW)).toBe(false)
    expect(warnings).toEqual([])
    for (const text of ['not json', '{"version":2,"hosts":["evil"]}', '{"version":1,"hosts":"evil"}', '[]', `{"version":1,"hosts":[${'"evil",'.repeat(2_000)}"evil"]}`]) {
      const file = join(dir, 'damaged.json')
      writeFileSync(file, text)
      expect(new MediaTrust({ filePath: file, platform: W, warn }).allows(evil, LOCAL_SHOW), text.slice(0, 40)).toBe(false)
    }
    expect(warnings).toHaveLength(5)
    // Entries that are not host names are dropped, the rest kept.
    const file = join(dir, 'mixed.json')
    writeFileSync(file, '{"version":1,"hosts":["nas","bad host","a\\\\b"]}')
    const trust = new MediaTrust({ filePath: file, platform: W, warn })
    expect(trust.allows(String.raw`\\nas\m\a.wav`, LOCAL_SHOW)).toBe(true)
    expect(trust.allows(String.raw`\\bad host\m\a.wav`, LOCAL_SHOW)).toBe(false)
  })

  it('on other platforms every path is local and nothing is ever asked', () => {
    const trust = new MediaTrust({ filePath: null, platform: 'linux' })
    expect(trust.allows('//nas/media/a.wav', '/home/me/show.cueshow')).toBe(true)
    expect(trust.untrustedHosts(showWith('//nas/media/a.wav'), '/home/me/show.cueshow')).toEqual([])
  })
})

describe('what main does with untrusted network media', () => {
  // The gate itself is platform-neutral (a predicate), so these run for real on any platform.
  const blocked = (abs: string) => !abs.includes('untrusted')

  it('cue-media:// serves nothing for it: no URL, so no player, probe or preload can reach the file', () => {
    const registry = new MediaRegistry(undefined, blocked)
    const showFile = join(dir, 'show.cueshow')
    const show = showWith('ok.wav', join(dir, 'untrusted', 'a.wav'))
    registry.update(show, showFile, show.scenes[0]?.cues ?? [])
    expect(registry.urlFor(ref('ok.wav'), showFile)).toMatch(/^cue-media:\/\/media\//)
    expect(registry.urlFor(ref(join(dir, 'untrusted', 'a.wav')), showFile)).toBeNull()
    expect(registry.size()).toBe(1)
    expect(registry.lookup(registry.tokenForPath(join(dir, 'untrusted', 'a.wav')))).toBeNull()
  })

  it('media.check reports it as missing without ever asking the file system about it', async () => {
    writeFileSync(join(dir, 'ok.wav'), 'x')
    const showFile = join(dir, 'show.cueshow')
    const touched: string[] = []
    const r = await checkMedia(showWith('ok.wav', join(dir, 'untrusted', 'a.wav')), {
      resolve: (stored) => {
        const abs = resolveMediaPath(stored, showFile)
        return abs !== null && blocked(abs) ? abs : null
      },
      readable: (abs) => (touched.push(abs), Promise.resolve()),
    })
    expect(touched).toEqual([join(dir, 'ok.wav')])
    expect(r.missing.map((m) => m.cueId)).toEqual(['a1'])
  })
})

describe('asking the operator', () => {
  function setup(answers: boolean[], o: { canAsk?: () => boolean } = {}) {
    const trust = new MediaTrust({ filePath: null, platform: W })
    const state = { show: showWith(String.raw`\\evil\share\a.wav`), filePath: LOCAL_SHOW as string | null }
    const asked: string[][] = []
    let refreshed = 0
    const review = createNetworkMediaReview({
      trust,
      current: () => state,
      ask: (hosts) => {
        if (o.canAsk?.() === false) return null
        asked.push(hosts)
        return Promise.resolve(answers.shift() ?? false)
      },
      onTrusted: () => refreshed++,
      warn: (m) => {
        throw new Error(m)
      },
    })
    return { trust, state, asked, review, refreshed: () => refreshed }
  }

  it('nothing is trusted until the operator allows it; Allow trusts the host and refreshes what is served', async () => {
    const t = setup([true])
    expect(t.trust.allows(String.raw`\\evil\share\a.wav`, LOCAL_SHOW)).toBe(false)
    t.review.review()
    await t.review.settled()
    expect(t.asked).toEqual([['evil']])
    expect(t.trust.allows(String.raw`\\evil\share\a.wav`, LOCAL_SHOW)).toBe(true)
    expect(t.refreshed()).toBe(1)
    t.review.review() // every later edit: nothing left to ask
    await t.review.settled()
    expect(t.asked).toHaveLength(1)
  })

  it("Don't Allow keeps it blocked and is not asked again on every edit, only when a show is opened again", async () => {
    const t = setup([false, false])
    t.review.review()
    await t.review.settled()
    t.review.review()
    await t.review.settled()
    expect(t.asked).toEqual([['evil']])
    expect(t.trust.allows(String.raw`\\evil\share\a.wav`, LOCAL_SHOW)).toBe(false)
    expect(t.refreshed()).toBe(0)
    t.review.forget() // main calls this on new / open / launch
    t.review.review()
    await t.review.settled()
    expect(t.asked).toEqual([['evil'], ['evil']])
  })

  it('asks once and keeps a new host blocked when the trusted list is full', async () => {
    const trust = new MediaTrust({ filePath: null, platform: W })
    await trust.trust(Array.from({ length: 1000 }, (_, i) => 'studio-' + i))
    const current = { show: showWith(String.raw`\\nas\media\a.wav`), filePath: LOCAL_SHOW }
    let prompts = 0
    const warnings: string[] = []
    const review = createNetworkMediaReview({
      trust, current: () => current,
      ask: () => Promise.resolve(++prompts === 1),
      onTrusted: () => undefined,
      warn: (message) => warnings.push(message),
    })
    review.review()
    await review.settled()
    review.review()
    await review.settled()
    expect(prompts).toBe(1)
    expect(warnings).toHaveLength(1)
    expect(trust.untrustedHosts(current.show, current.filePath)).toEqual(['nas'])
  })

  it('a host added by an edit while a question is open is asked about next', async () => {
    const t = setup([false, true])
    t.review.review()
    t.state.show = showWith(String.raw`\\evil\share\a.wav`, String.raw`\\nas\media\b.wav`)
    t.review.review()
    await t.review.settled()
    expect(t.asked).toEqual([['evil'], ['nas']])
    expect(t.trust.untrustedHosts(t.state.show, LOCAL_SHOW)).toEqual(['evil'])
  })

  it('a show naming many hosts cannot get them all allowed by one answer: each question names every host it covers', async () => {
    const t = setup([true, false])
    t.state.show = showWith(...Array.from({ length: HOSTS_PER_QUESTION + 2 }, (_, i) => String.raw`\\host${i}\s\a.wav`))
    t.review.review()
    await t.review.settled()
    expect(t.asked.map((h) => h.length)).toEqual([HOSTS_PER_QUESTION, 2])
    expect(t.trust.untrustedHosts(t.state.show, LOCAL_SHOW)).toEqual([`host${HOSTS_PER_QUESTION}`, `host${HOSTS_PER_QUESTION + 1}`])
  })

  it('when it cannot ask (no window) nothing is trusted and nothing is marked refused', async () => {
    let can = false
    const t = setup([true], { canAsk: () => can })
    t.review.review()
    await t.review.settled()
    expect(t.asked).toEqual([])
    expect(t.trust.allows(String.raw`\\evil\share\a.wav`, LOCAL_SHOW)).toBe(false)
    can = true
    t.review.review()
    await t.review.settled()
    expect(t.asked).toEqual([['evil']])
  })
})
