// Review items 1a, 6, 13, 17 and the keyboard rule of item 4.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createEngine } from '../../../src/main/engine'
import { copyCues, pasteCues } from '../../../src/renderer/control/model/clipboard'
import { describeInstance } from '../../../src/renderer/control/model/describe'
import * as E from '../../../src/renderer/control/model/edits'
import { dmxOutputOfKind, enttecOutput, newBleFixture, newDmxFixture, newProfile, setBleDevice, setBleField } from '../../../src/renderer/control/model/setup'
import { goPlan, goTarget, nextGoReleaseLabels } from '../../../src/renderer/control/model/steps'
import { stableJson } from '../../../src/renderer/control/state/session'
import { isTyping, togglesWithEnter } from '../../../src/renderer/control/shortcuts'
import { createShow } from '../../../src/shared/defaults'
import { parseShow, parseShowJson, serializeShow } from '../../../src/shared/load'
import type { Cue, Show } from '../../../src/shared/schema'

const demo = (): Show => parseShowJson(readFileSync(join(__dirname, '../../../examples/demo.cueshow'), 'utf8'))

/** What main's show.replace does: parse with the real schema. The UI's object must survive unchanged. */
function acceptedAsIs(show: Show): void {
  const parsed = parseShow(show)
  expect(stableJson(parsed)).toBe(stableJson(show))
}

describe('every add, convert, duplicate and paste helper makes a show main accepts as it is (blocker 1a)', () => {
  const withOutput = (s: Show, o: ReturnType<typeof dmxOutputOfKind>) => ({ ...s, lighting: { ...s.lighting, outputs: [...s.lighting.outputs, o] } })
  const withFixture = (s: Show, f: ReturnType<typeof newDmxFixture>) => ({ ...s, lighting: { ...s.lighting, fixtures: [...s.lighting.fixtures, f] } })

  it('lighting outputs: new and converted, every kind', () => {
    for (const base of [demo(), createShow()]) {
      acceptedAsIs(withOutput(base, dmxOutputOfKind('artnet')))
      acceptedAsIs(withOutput(base, dmxOutputOfKind('sacn')))
      const art = base.lighting.outputs[0] ?? dmxOutputOfKind('artnet')
      acceptedAsIs(withOutput(base, dmxOutputOfKind('sacn', { id: 'conv-1', name: art.name })))
      acceptedAsIs(withOutput(base, dmxOutputOfKind('artnet', { id: 'conv-2', name: '' })))
      const enttec = enttecOutput('COM3')
      expect(enttec).not.toBeNull()
      if (enttec) acceptedAsIs(withOutput(base, enttec))
      const converted = enttecOutput(' /dev/ttyUSB0 ', { id: 'conv-3', name: 'Was Art-Net' })
      if (converted) acceptedAsIs(withOutput(base, converted))
    }
    // Network outputs carry the adapter; switching kind keeps it.
    const pinned = { ...dmxOutputOfKind('artnet'), interfaceAddress: '127.0.0.1' }
    acceptedAsIs(withOutput(demo(), pinned))
    const switched = dmxOutputOfKind('sacn', pinned)
    expect(switched.kind === 'sacn' && switched.interfaceAddress).toBe('127.0.0.1')
    acceptedAsIs(withOutput(demo(), switched))
    expect(dmxOutputOfKind('artnet').kind === 'artnet' && dmxOutputOfKind('artnet')).toMatchObject({ interfaceAddress: null })
    // Made by the shared factories and switched off (item 3); a converted output is off too.
    expect(dmxOutputOfKind('artnet').enabled).toBe(false)
    expect(dmxOutputOfKind('sacn', { id: 'x', name: 'Was on' }).enabled).toBe(false)
    expect(enttecOutput('COM3')?.enabled).toBe(false)
    // No port, no Enttec output: the UI cannot construct what main would reject.
    expect(enttecOutput('')).toBeNull()
    expect(enttecOutput('   ')).toBeNull()
  })

  it('fixtures, profiles, video outputs and scenes', () => {
    for (const base of [demo(), createShow()]) {
      acceptedAsIs(withFixture(base, newDmxFixture(base)))
      acceptedAsIs(withFixture(base, newDmxFixture(base, 'dimmer-rgbw')))
      const ble = newBleFixture(base)
      acceptedAsIs(withFixture(base, ble))
      // The Bluetooth slot's edits: chosen device and model.
      const named = setBleField(withFixture(base, ble), ble.id, 'deviceName', 'NEEWER-RGB660 PRO')
      acceptedAsIs(named)
      acceptedAsIs(setBleField(named, ble.id, 'variant', 'RGB660 PRO'))
      expect(setBleField(named, ble.id, 'deviceName', 'NEEWER-RGB660 PRO')).toBe(named) // same value: no undo step
      // Choosing saves the name and the unit's id in one edit; Forget clears both, so a reload restores nothing.
      const chosen = setBleDevice(named, ble.id, 'NEEWER-RGB660 PRO', 'AA:BB:CC:00:00:01')
      acceptedAsIs(chosen)
      expect(chosen.lighting.fixtures.find((f) => f.id === ble.id)).toMatchObject({ deviceName: 'NEEWER-RGB660 PRO', deviceId: 'AA:BB:CC:00:00:01' })
      expect(setBleDevice(chosen, ble.id, 'NEEWER-RGB660 PRO', 'AA:BB:CC:00:00:01')).toBe(chosen)
      const forgotten = setBleDevice(chosen, ble.id, null, null)
      acceptedAsIs(forgotten)
      expect(forgotten.lighting.fixtures.find((f) => f.id === ble.id)).toMatchObject({ deviceName: null, deviceId: null })
      expect(parseShowJson(serializeShow(forgotten)).lighting.fixtures.find((f) => f.id === ble.id)).toMatchObject({ deviceName: null, deviceId: null })
      // An Enttec output chosen from the list keeps which interface it was.
      expect(enttecOutput('COM3', undefined, 'EN123')).toMatchObject({ portPath: 'COM3', serialNumber: 'EN123', enabled: false })
      expect(enttecOutput('COM3')).toMatchObject({ serialNumber: null })
      acceptedAsIs({ ...base, lighting: { ...base.lighting, customProfiles: [...base.lighting.customProfiles, newProfile()] } })
      acceptedAsIs(E.addVideoOutput(base))
      acceptedAsIs(E.addScene(base).show)
      acceptedAsIs({ ...base, videoOutputs: [] })
    }
  })

  it('cues: add each type (with and without video outputs), duplicate, paste, move', () => {
    for (const base of [demo(), { ...createShow(), videoOutputs: [] }]) {
      const sceneId = base.scenes[0]?.id ?? ''
      for (const type of ['audio', 'video', 'light'] as const) acceptedAsIs(E.addCue(base, type, { sceneId }).show)
    }
    const show = demo()
    const all = show.scenes.flatMap((s) => s.cues.map((c) => c.id))
    acceptedAsIs(E.duplicateCues(show, all).show)
    const text = copyCues(show, all) as string
    acceptedAsIs((pasteCues(show, text, 'scene-curtain', 1) as { show: Show }).show)
    acceptedAsIs((pasteCues(createShow(), text, createShow().scenes[0]?.id ?? 'x', 0) ?? { show: createShow() }).show)
    acceptedAsIs(E.moveCues(show, ['cue-bows', 'cue-logo'], 'scene-act1', 2))
    acceptedAsIs(E.dropOnScene(show, ['cue-bows'], 'scene-preshow'))
  })
})

describe('drop on a scene in the sidebar (item 13)', () => {
  it('is a no-op for cues already in that scene', () => {
    const show = demo()
    expect(E.dropOnScene(show, ['cue-door-chime', 'cue-blackout'], 'scene-act1')).toBe(show)
    const mixed = E.dropOnScene(show, ['cue-door-chime', 'cue-bows'], 'scene-act1')
    expect(mixed.scenes[1]?.cues.map((c) => c.id)).toEqual(['cue-opening-clip', 'cue-opening-look', 'cue-door-chime', 'cue-warm-special', 'cue-blackout', 'cue-bows'])
  })
})

describe('what GO fires (item 6)', () => {
  /** Run one GO in the real engine and list the cues it started (at the moment of GO). */
  function engineGo(show: Show, standby: string): string[] {
    let now = 0
    const engine = createEngine(show, { clock: () => now })
    engine.setPlayhead(standby)
    now = 1_000
    engine.tick(now)
    const before = new Set(engine.status().instances.map((i) => i.instanceId))
    engine.go()
    return engine
      .status()
      .instances.filter((i) => !before.has(i.instanceId))
      .map((i) => i.cueId)
  }

  const variants = (): Array<[string, Show]> => {
    const base = demo()
    const off = (s: Show, ids: string[]) => E.setEnabled(s, ids, false)
    return [
      ['demo', base],
      ['standby cue off', off(base, ['cue-door-chime'])],
      ['two steps off', off(base, ['cue-door-chime', 'cue-warm-special'])],
      ['rest of scene off', off(base, ['cue-door-chime', 'cue-warm-special', 'cue-blackout'])],
      ['rest off, no auto-advance', { ...off(base, ['cue-door-chime', 'cue-warm-special', 'cue-blackout']), settings: { ...base.settings, autoAdvanceScenes: false } }],
      ['follower off', off(base, ['cue-preshow-wash'])],
    ]
  }

  it('matches the engine for every standby position, with cues turned off', () => {
    for (const [label, show] of variants()) {
      for (const scene of show.scenes)
        for (const cue of scene.cues) {
          const target = goTarget(show, { sceneId: scene.id, cueId: cue.id })
          const started = engineGo(show, cue.id)
          // The engine starts the step's cues that can start at once: the lead, with-previous
          // followers, and after-previous followers whose cue above finishes instantly (turned off).
          const expected: string[] = []
          if (target) {
            let chained = true
            for (let i = 0; i < target.cues.length; i++) {
              const q = target.cues[i] as Cue
              const prev = target.cues[i - 1]
              if (i > 0 && q.start.trigger === 'after-previous') chained = chained && prev !== undefined && !prev.enabled
              if (!chained) break
              if (q.enabled) expected.push(q.id)
            }
          }
          expect(started, `${label}: standby on ${cue.id}`).toEqual(expected)
          if (target && !cue.enabled) expect(target.skipped?.id).toBe(cue.id)
        }
    }
  })

  it('the GO button and Space agree: enabled when GO starts cues or ends “until the next GO” cues', () => {
    const show = demo()
    expect(goPlan(show, { sceneId: 'scene-preshow', cueId: 'cue-house-music' }, []).enabled).toBe(true)
    expect(goPlan(show, { sceneId: 'scene-curtain', cueId: null }, []).enabled).toBe(false)
    const engine = createEngine(show, { clock: () => 0 })
    engine.fire('cue-walkout-music')
    const edited = E.setRelease(show, ['cue-walkout-music'], { on: 'none' })
    engine.setShow(edited)
    const parked = goPlan(edited, { sceneId: 'scene-curtain', cueId: null }, nextGoReleaseLabels(engine.status().instances))
    expect(parked.enabled).toBe(true)
    expect(parked.ends).toEqual(['20.1 Walk-out music'])
    const allOff = E.setEnabled(show, ['cue-door-chime', 'cue-warm-special', 'cue-blackout', 'cue-bows', 'cue-fade-to-black'], false)
    expect(goPlan(allOff, { sceneId: 'scene-act1', cueId: 'cue-door-chime' }, []).enabled).toBe(false)
  })
})

describe('running-card wording follows what the engine reports (item 17)', () => {
  it('a background picture being taken over is “held”, not “fading out … until ended”', () => {
    const show = demo()
    const second = { ...(E.findCue(show, 'cue-opening-clip') as Cue), id: 'clip-2', name: 'Clip two', timing: { ...(E.findCue(show, 'cue-opening-clip') as Cue).timing, fadeInMs: 2_000 } }
    const withSecond = E.insertCues(show, 'scene-act1', 1, [second])
    let now = 0
    const engine = createEngine(withSecond, { clock: () => now })
    engine.fire('cue-opening-clip')
    now = 600
    engine.tick(now)
    engine.fire('clip-2')
    now = 900
    engine.tick(now)
    const held = engine.status().instances.find((i) => i.cueId === 'cue-opening-clip')
    expect(held?.state).toBe('fading-out')
    expect(describeInstance(held as NonNullable<typeof held>)).toEqual({ state: 'Held under the new picture', short: 'Held', time: 'goes once the new picture is fully in' })
    const incoming = engine.status().instances.find((i) => i.cueId === 'clip-2')
    expect(describeInstance(incoming as NonNullable<typeof incoming>).state).toBe('Fading in')
  })

  it('a light taken over completely leaves the status; a light fading out says how long', () => {
    const show = demo()
    let now = 0
    const engine = createEngine(show, { clock: () => now })
    engine.fire('cue-warm-special')
    now = 2_000
    engine.tick(now)
    engine.fire('cue-blackout') // releases Warm special (cue-start rule)
    now = 2_500
    engine.tick(now)
    const warm = engine.status().instances.find((i) => i.cueId === 'cue-warm-special')
    expect(warm?.state).toBe('fading-out')
    expect(describeInstance(warm as NonNullable<typeof warm>)).toEqual({ state: 'Fading out', short: 'Fading out', time: '1.0 s left' })
    now = 5_000
    engine.tick(now)
    expect(engine.status().instances.some((i) => i.cueId === 'cue-warm-special')).toBe(false)
    const open = engine.status().instances.find((i) => i.cueId === 'cue-blackout')
    expect(describeInstance(open as NonNullable<typeof open>)).toEqual({ state: 'Running', short: 'Running', time: 'no set end' })
  })
})

describe('the keyboard rule (item 4)', () => {
  it('only text boxes keep Space; checkboxes and radios toggle with Enter', () => {
    const el = (tagName: string, type?: string) => ({ tagName, type })
    expect(isTyping(el('INPUT', 'text'))).toBe(true)
    expect(isTyping(el('TEXTAREA'))).toBe(true)
    expect(isTyping({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    for (const t of ['checkbox', 'radio', 'range', 'button', 'color']) expect(isTyping(el('INPUT', t)), t).toBe(false)
    expect(isTyping(el('SELECT'))).toBe(false)
    expect(isTyping(el('BUTTON'))).toBe(false)
    expect(isTyping(null)).toBe(false)
    expect(togglesWithEnter(el('INPUT', 'checkbox'))).toBe(true)
    expect(togglesWithEnter(el('INPUT', 'radio'))).toBe(true)
    expect(togglesWithEnter(el('INPUT', 'text'))).toBe(false)
  })
})
