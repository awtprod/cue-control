// Audit finding 10: the decoded-audio budget covers files that are still loading. Standby asks
// for many files at once; before, each was downloaded and decoded off to the side and only counted
// once finished, so everything in flight came on top of the budget.

import { beforeEach, describe, expect, it } from 'vitest'
import { BufferBudget, decodedBytes, estimateDecodedBytes, TooBigToBuffer } from '../../../src/renderer/audio/bufferBudget'
import { AudioBufferCache, DOWNLOAD_TIMEOUT_MS, type DecodedAudio, type FetchedFile } from '../../../src/renderer/audio/bufferCache'
import { FakeClock } from './fakes'

const RATE = 48_000
/** 10 s of 48 kHz stereo float: 3,840,000 bytes decoded. */
const TEN_S = decodedBytes(10_000, RATE, 2)
const TEN_S_ESTIMATE = estimateDecodedBytes(10_000, RATE)

interface Pending {
  url: string
  finish(buffer?: DecodedAudio): void
  fail(err: Error): void
}

let clock: FakeClock
let budget: BufferBudget
let cache: AudioBufferCache<DecodedAudio>
let decoding: Pending[]
/** Decoded bytes of every decode running at one time, at its highest. */
let peakDecodingBytes: number
let fetched: string[]
let durations: Map<string, number | null>
let fetchHangs: boolean
let contentLength: string | null
let aborted: string[]
let logs: string[]
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const stereo = (ms: number): DecodedAudio => ({ length: Math.ceil((ms / 1000) * RATE), numberOfChannels: 2 })
const outcome = (p: Promise<DecodedAudio>) => p.then(() => 'decoded', (err: unknown) => (err instanceof TooBigToBuffer ? 'stream' : `error: ${(err as Error).message}`))

function make(fileMax: number, totalMax: number): void {
  budget = new BufferBudget(fileMax, totalMax)
  cache = new AudioBufferCache<DecodedAudio>({
    budget,
    probe: (url) => Promise.resolve({ durationMs: durations.get(url) ?? null, error: durations.get(url) === undefined ? 'unreadable' : null }),
    fetch: (url, signal) => {
      fetched.push(url)
      if (fetchHangs) {
        return new Promise<FetchedFile>((_, reject) => signal.addEventListener('abort', () => (aborted.push(url), reject(new Error('aborted')))))
      }
      return Promise.resolve({ ok: true, status: 200, headers: { get: () => contentLength }, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) })
    },
    decode: () =>
      new Promise<DecodedAudio>((resolve, reject) => {
        const url = fetched[decoding.length + done] as string
        decoding.push({ url, finish: (b) => resolve(b ?? stereo(durations.get(url) ?? 0)), fail: reject })
        peakDecodingBytes = Math.max(peakDecodingBytes, decoding.reduce((n, d) => n + decodedBytes(durations.get(d.url) ?? 0, RATE, 2), 0))
      }),
    log: (level, m) => logs.push(`${level} ${m}`),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
}
let done = 0
async function finishAll(): Promise<void> {
  for (let i = 0; i < 100 && decoding.length > 0; i++) {
    const d = decoding.shift() as Pending
    done++
    d.finish()
    await flush()
  }
}

beforeEach(() => {
  clock = new FakeClock()
  decoding = []
  done = 0
  peakDecodingBytes = 0
  fetched = []
  durations = new Map()
  fetchHangs = false
  contentLength = '1000'
  aborted = []
  logs = []
})

describe('decoded-audio cache: loading files count against the budget', () => {
  it('streams a file whose compressed byte count is unknown', async () => {
    make(TEN_S_ESTIMATE, TEN_S_ESTIMATE)
    durations.set('a', 10_000)
    contentLength = null
    expect(await outcome(cache.get('a', 'inst-1', RATE))).toBe('stream')
    expect(decoding).toEqual([])
    expect(cache.usedBytes).toBe(0)
  })

  it('releases the decoded buffer if its last holder leaves before the completion handler', async () => {
    make(TEN_S_ESTIMATE, TEN_S_ESTIMATE)
    durations.set('a', 10_000)
    const loaded = outcome(cache.get('a', 'preload:a', RATE))
    await flush()
    decoding[0]?.finish()
    queueMicrotask(() => cache.drop('a', 'preload:a'))
    expect(await loaded).toBe('decoded')
    expect(cache.usedBytes).toBe(0)
    expect(cache.urls()).toEqual([])
  })

  it('a standby step of 32 clips never has more decoding at once than the budget holds; the rest are streamed', async () => {
    make(TEN_S_ESTIMATE, 8 * TEN_S_ESTIMATE) // room for 8 of these clips
    const results: Array<Promise<string>> = []
    for (let i = 0; i < 32; i++) {
      durations.set(`u${i}`, 10_000)
      results.push(outcome(cache.get(`u${i}`, `preload:c${i}`, RATE)))
    }
    await flush()
    // Only what fits was downloaded at all.
    expect(fetched).toHaveLength(8)
    expect(decoding).toHaveLength(8)
    expect(cache.usedBytes).toBe(8 * TEN_S_ESTIMATE)
    await finishAll()
    const all = await Promise.all(results)
    expect(all.filter((r) => r === 'decoded')).toHaveLength(8)
    expect(all.filter((r) => r === 'stream')).toHaveLength(24)
    expect(peakDecodingBytes).toBeLessThanOrEqual(budget.totalMax)
    expect(cache.usedBytes).toBeLessThanOrEqual(budget.totalMax)
    expect(cache.mustStream('u31')).toBe(false)
    cache.dropHolders(() => true)
    const retry = outcome(cache.get('u31', 'live', RATE))
    await flush()
    await finishAll()
    expect(await retry).toBe('decoded')
    expect(cache.mustStream('u0')).toBe(false)
  })

  it('a file that is loading is not evicted to make room, a finished preload is', async () => {
    make(TEN_S_ESTIMATE, 2 * TEN_S_ESTIMATE)
    for (const u of ['a', 'b', 'c']) durations.set(u, 10_000)
    const a = outcome(cache.get('a', 'preload:a', RATE))
    await flush()
    await finishAll()
    expect(await a).toBe('decoded')
    const b = outcome(cache.get('b', 'preload:b', RATE)) // loading
    await flush()
    // c needs room: the finished preload `a` goes, the loading `b` stays.
    const c = outcome(cache.get('c', 'inst-1', RATE))
    await flush()
    expect(cache.urls().sort()).toEqual(['b', 'c'])
    // Nothing more fits while b and c load.
    durations.set('d', 10_000)
    expect(await outcome(cache.get('d', 'inst-2', RATE))).toBe('stream')
    await finishAll()
    expect([await b, await c]).toEqual(['decoded', 'decoded'])
    expect(cache.usedBytes).toBe(2 * TEN_S)
  })

  it('streams audio of unknown length without downloading and will retry measuring it', async () => {
    make(TEN_S, 3 * TEN_S)
    const p = outcome(cache.get('mystery', 'inst-1', RATE))
    await flush()
    expect(fetched).toEqual([])
    expect(cache.usedBytes).toBe(0)
    expect(await p).toBe('stream')
    expect(cache.mustStream('mystery')).toBe(false)

    durations.set('mystery', 500)
    const retry = outcome(cache.get('mystery', 'inst-2', RATE))
    await flush()
    await finishAll()
    expect(await retry).toBe('decoded')
  })

  it('streams before decoding when a supported channel count could exceed the file budget', async () => {
    make(2 * TEN_S, 4 * TEN_S)
    durations.set('wide', 10_000)
    const result = outcome(cache.get('wide', 'inst-1', RATE))
    await flush()
    expect(fetched).toEqual([])
    expect(await result).toBe('stream')
    expect(cache.mustStream('wide')).toBe(true)
  })

  it('a reservation is released when the load fails, is too big once decoded, or every holder leaves', async () => {
    make(TEN_S_ESTIMATE, 4 * TEN_S_ESTIMATE)
    for (const u of ['bad', 'six-channel', 'left']) durations.set(u, 10_000)
    const bad = outcome(cache.get('bad', 'inst-1', RATE))
    const wide = outcome(cache.get('six-channel', 'inst-2', RATE))
    const left = outcome(cache.get('left', 'preload:x', RATE))
    await flush()
    expect(cache.usedBytes).toBe(3 * TEN_S_ESTIMATE)
    cache.drop('left', 'preload:x') // still loading: the reservation stays until the decode ends
    expect(cache.usedBytes).toBe(3 * TEN_S_ESTIMATE)
    const [d1, d2, d3] = decoding.splice(0) as [Pending, Pending, Pending]
    d1.fail(new Error('corrupt'))
    d2.finish({ length: stereo(100_000).length, numberOfChannels: 6 }) // probe underestimated the duration
    d3.finish()
    expect(await bad).toBe('error: Audio file could not be decoded: corrupt')
    expect(await wide).toBe('stream')
    expect(await left).toBe('error: Audio load was cancelled')
    await flush()
    expect(cache.usedBytes).toBe(0)
    expect(cache.urls()).toEqual([])
    expect(cache.mustStream('six-channel')).toBe(true)
    expect(cache.mustStream('bad')).toBe(false) // a failed load is retried
  })

  it('holders share one load; a file is kept while any holder remains', async () => {
    make(TEN_S_ESTIMATE, 4 * TEN_S_ESTIMATE)
    durations.set('a', 10_000)
    const first = cache.get('a', 'preload:a', RATE)
    const second = cache.get('a', 'inst-1', RATE)
    expect(second).toBe(first)
    await flush()
    expect(fetched).toEqual(['a'])
    await finishAll()
    await first
    cache.drop('a', 'preload:a')
    expect(cache.has('a')).toBe(true)
    cache.drop('a', 'inst-1')
    expect(cache.has('a')).toBe(false)
    expect(cache.usedBytes).toBe(0)
  })

  it('a download that never finishes is aborted and gives its reservation back', async () => {
    make(TEN_S_ESTIMATE, 4 * TEN_S_ESTIMATE)
    fetchHangs = true
    durations.set('slow', 10_000)
    const p = outcome(cache.get('slow', 'inst-1', RATE))
    await flush()
    expect(cache.usedBytes).toBe(TEN_S_ESTIMATE)
    clock.advance(DOWNLOAD_TIMEOUT_MS)
    expect(await p).toBe('error: aborted')
    expect(aborted).toEqual(['slow'])
    await flush()
    expect(cache.usedBytes).toBe(0)
    expect(clock.pending()).toBe(0)
  })

  it('clear forgets everything, also what is still loading', async () => {
    make(TEN_S_ESTIMATE, 4 * TEN_S_ESTIMATE)
    durations.set('a', 10_000)
    const p = outcome(cache.get('a', 'inst-1', RATE))
    await flush()
    cache.clear()
    expect(cache.usedBytes).toBe(0)
    const fresh = outcome(cache.get('a', 'inst-2', RATE))
    await flush()
    await finishAll()
    expect(await p).toBe('error: Audio load was cancelled')
    expect(await fresh).toBe('decoded')
    await flush()
    expect(cache.usedBytes).toBe(TEN_S)
    expect(cache.urls()).toEqual(['a'])
  })
})
