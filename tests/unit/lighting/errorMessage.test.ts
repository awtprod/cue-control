import { describe, expect, it } from 'vitest'
import { OutputManager } from '../../../src/main/lighting/outputManager'
import { errorMessage } from '../../../src/shared/errorMessage'
import { artnet, FakeTimers, flush, testLogger } from './helpers'

describe('errorMessage', () => {
  it('gives the plain message: no "Error:" prefixes, whatever was thrown', () => {
    expect(errorMessage(new Error('Error: No such file or directory, cannot open /dev/ttyUSB9'))).toBe('No such file or directory, cannot open /dev/ttyUSB9')
    expect(errorMessage(new TypeError('TypeError: Error: bad thing'))).toBe('bad thing')
    expect(errorMessage(new RangeError('out of range'))).toBe('out of range')
    expect(errorMessage('Error: plain string')).toBe('plain string')
    expect(errorMessage({ message: 'from an object' })).toBe('from an object')
    expect(errorMessage(Object.assign(new Error(''), { code: 'ENETUNREACH' }))).toBe('ENETUNREACH')
    expect(errorMessage(undefined)).toBe('Unknown error')
    expect(errorMessage(new Error('x'.repeat(5_000))).length).toBeLessThanOrEqual(500)
  })

  it('output health and lighting.testOutput carry the plain message', async () => {
    const timers = new FakeTimers()
    const manager = new OutputManager({
      factory: () => Promise.reject(new Error('Error: No such file or directory, cannot open /dev/ttyUSB9')),
      timers,
      log: testLogger(),
    })
    manager.reconcile([artnet('a')])
    await flush()
    expect(manager.health()['a']?.error).toBe('No such file or directory, cannot open /dev/ttyUSB9')
    expect(await manager.test('a', new Uint8Array(512))).toEqual({ ok: false, error: 'No such file or directory, cannot open /dev/ttyUSB9' })
    await manager.dispose()
  })
})
