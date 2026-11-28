// Item 4: output windows follow the show's audio output device, live.

import { describe, expect, it } from 'vitest'
import { ShowAudioDevice, SHOW_READ_TIMEOUT_MS } from '../../../src/renderer/output/showDevice'
import { FakeClock } from './fakes'

type State = { show: { settings: { audioOutputDeviceId: string | null } } }
const state = (id: string | null): State => ({ show: { settings: { audioOutputDeviceId: id } } })

function source(first: Promise<State>) {
  let listener: ((s: State) => void) | null = null
  return {
    src: { get: () => first, onChanged: (fn: (s: State) => void) => ((listener = fn), () => (listener = null)) },
    change: (id: string | null) => listener?.(state(id)),
    subscribed: () => listener !== null,
  }
}

describe('show audio device', () => {
  it('reads the setting, then follows changes', async () => {
    const s = source(Promise.resolve(state('usb-1')))
    const d = new ShowAudioDevice(s.src, () => undefined, () => undefined)
    expect(await d.current()).toBe('usb-1')
    s.change('hdmi')
    expect(await d.current()).toBe('hdmi')
    s.change(null)
    expect(await d.current()).toBeNull()
    d.dispose()
    expect(s.subscribed()).toBe(false)
  })

  it('a change that arrives before the first read wins', async () => {
    let answer: (s: State) => void = () => undefined
    const s = source(new Promise<State>((r) => (answer = r)))
    const d = new ShowAudioDevice(s.src, () => undefined, () => undefined)
    s.change('new')
    answer(state('old'))
    expect(await d.current()).toBe('new')
  })

  it('an unanswered read does not block video sound: default after a bounded wait', async () => {
    const clock = new FakeClock()
    const d = new ShowAudioDevice(source(new Promise<State>(() => undefined)).src, () => undefined, clock.setTimeout)
    const pending = d.current()
    clock.advance(SHOW_READ_TIMEOUT_MS)
    expect(await pending).toBeNull()
  })
})
