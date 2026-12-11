import { describe, expect, it } from 'vitest'
import { createShow, createSpotifyCue } from '../../../src/shared/defaults'
import { parseShow, parseShowJson, serializeShow } from '../../../src/shared/load'
import { findProblems } from '../../../src/shared/problems'
import type { Show, SpotifyCue } from '../../../src/shared/schema'
import { normaliseSpotifyLink, parseSpotifyLink, spotifyWebUrl } from '../../../src/shared/spotify'

const ID = '37i9dQZF1DXcBWIGoYBM5M'
const ALBUM = '4aawyAB9vmqN3uQ7FjRGTy'

function withCues(...cues: SpotifyCue[]): Show {
  const show = createShow('Spotify')
  show.scenes[0]!.cues.push(...cues)
  return show
}

describe('Spotify links', () => {
  it.each([
    [`https://open.spotify.com/playlist/${ID}?si=1a2b3c4d5e6f`, `spotify:playlist:${ID}`],
    [`https://open.spotify.com/playlist/${ID}`, `spotify:playlist:${ID}`],
    [`  open.spotify.com/playlist/${ID}/  `, `spotify:playlist:${ID}`],
    [`https://open.spotify.com/intl-de/playlist/${ID}?si=x&pt=y`, `spotify:playlist:${ID}`],
    [`https://open.spotify.com/user/someone/playlist/${ID}`, `spotify:playlist:${ID}`],
    [`https://open.spotify.com/embed/playlist/${ID}`, `spotify:playlist:${ID}`],
    [`spotify:playlist:${ID}`, `spotify:playlist:${ID}`],
    [`spotify:user:someone:playlist:${ID}`, `spotify:playlist:${ID}`],
    [`https://open.spotify.com/album/${ALBUM}?si=abc`, `spotify:album:${ALBUM}`],
    [`spotify:album:${ALBUM}`, `spotify:album:${ALBUM}`],
  ])('%s -> %s', (text, uri) => {
    expect(parseSpotifyLink(text)?.uri).toBe(uri)
  })

  it.each([
    '',
    'not a link',
    `https://open.spotify.com/track/${ID}`,
    `https://open.spotify.com/artist/${ID}`,
    `spotify:track:${ID}`,
    'https://spotify.link/AbCdEf123',
    `https://example.com/playlist/${ID}`,
    `https://open.spotify.com.evil.example/playlist/${ID}`,
    `https://open.spotify.com/playlist/${ID.slice(0, 21)}`,
    `ftp://open.spotify.com/playlist/${ID}`,
    `javascript:alert(1)//open.spotify.com/playlist/${ID}`,
  ])('refuses %j', (text) => {
    expect(parseSpotifyLink(text)).toBeNull()
  })

  it('normalises what it understands and keeps the rest as typed; gives the web page back', () => {
    expect(normaliseSpotifyLink(`https://open.spotify.com/playlist/${ID}?si=z`)).toBe(`spotify:playlist:${ID}`)
    expect(normaliseSpotifyLink('  my playlist  ')).toBe('my playlist')
    expect(spotifyWebUrl(`spotify:album:${ALBUM}`)).toBe(`https://open.spotify.com/album/${ALBUM}`)
  })
})

describe('Spotify cues in the show model', () => {
  it('a new Spotify cue has the documented defaults and round-trips unchanged', () => {
    const cue = createSpotifyCue()
    expect(cue.release).toEqual({ on: 'next-go' })
    expect([cue.timing.fadeInMs, cue.timing.fadeOutMs, cue.timing.durationMs]).toEqual([0, 5_000, null])
    expect([cue.playlist, cue.deviceName, cue.shuffle, cue.volumePercent, cue.startFrom]).toEqual(['', null, false, 70, 'beginning'])
    const show = withCues({ ...cue, playlist: `spotify:playlist:${ID}`, deviceName: 'Booth Laptop', shuffle: true, volumePercent: 40, startFrom: 'resume' })
    const again = parseShowJson(serializeShow(show))
    expect(again).toEqual(show)
  })

  it('a hand-written cue needs only the basics; a pasted web link is normalised on load; values are clamped', () => {
    const raw = {
      version: 1,
      id: 'show',
      scenes: [
        {
          id: 's1',
          cues: [
            { id: 'q1', type: 'spotify', start: { trigger: 'go' }, timing: {}, release: { on: 'next-go' } },
            { id: 'q2', type: 'spotify', start: { trigger: 'go' }, timing: {}, release: { on: 'next-go' }, playlist: `https://open.spotify.com/playlist/${ID}?si=abc`, volumePercent: 140.4 },
            { id: 'q3', type: 'spotify', start: { trigger: 'go' }, timing: {}, release: { on: 'next-go' }, playlist: 'garbage', volumePercent: -3 },
          ],
        },
      ],
    }
    const show = parseShow(raw)
    const [q1, q2, q3] = show.scenes[0]!.cues as SpotifyCue[]
    expect(q1).toMatchObject({ playlist: '', deviceName: null, shuffle: false, volumePercent: 70, startFrom: 'beginning' })
    expect(q2).toMatchObject({ playlist: `spotify:playlist:${ID}`, volumePercent: 100 })
    expect(q3).toMatchObject({ playlist: 'garbage', volumePercent: 0 })
  })

  it('refuses an empty device name and an unknown start mode, like any other bad field', () => {
    const cue = (extra: Record<string, unknown>) => ({ version: 1, id: 'show', scenes: [{ id: 's1', cues: [{ id: 'q', type: 'spotify', start: { trigger: 'go' }, timing: {}, release: { on: 'none' }, ...extra }] }] })
    expect(() => parseShow(cue({ deviceName: '' }))).toThrow()
    expect(() => parseShow(cue({ startFrom: 'middle' }))).toThrow()
  })
})

describe('Spotify problems', () => {
  const messages = (show: Show, ctx: Parameters<typeof findProblems>[1] = {}) => findProblems(show, ctx).map((p) => `${p.severity}: ${p.message}`)

  it('no playlist and an unparseable link are errors, whatever main knows', () => {
    expect(messages(withCues(createSpotifyCue({ id: 'a' })))).toEqual(['error: No playlist: paste a Spotify playlist or album link.'])
    expect(messages(withCues(createSpotifyCue({ id: 'b', playlist: 'https://spotify.link/xyz' })))).toEqual([
      'error: This is not a Spotify playlist or album link (copy it with Share > Copy link).',
    ])
    expect(messages(withCues(createSpotifyCue({ id: 'c', playlist: `spotify:playlist:${ID}` })))).toEqual([])
  })

  it('with the connection known: no Client ID, then not connected', () => {
    const show = withCues(createSpotifyCue({ id: 'c', playlist: `spotify:playlist:${ID}` }))
    expect(messages(show, { spotify: { clientId: false, connected: false } })).toEqual(['error: Spotify is not set up on this computer: add your Client ID in Setup > Spotify.'])
    expect(messages(show, { spotify: { clientId: true, connected: false } })).toEqual(['error: Spotify is not connected on this computer: Connect in Setup > Spotify.'])
    expect(messages(show, { spotify: { clientId: true, connected: true } })).toEqual([])
    // A show without Spotify cues never mentions Spotify.
    expect(messages(createShow('x'), { spotify: { clientId: false, connected: false } })).toEqual([])
  })
})
