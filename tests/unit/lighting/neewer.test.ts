// Neewer frames against known-good byte vectors.

import { describe, expect, it } from 'vitest'
import {
  cctFrames,
  checksum,
  clampSetting,
  encodeSetting,
  hex,
  hsiFrame,
  isNeewerLight,
  NEEWER_MODELS,
  NeewerEncodingError,
  needsMac,
  parseMac,
  parseName,
  parseStatus,
  powerFrame,
  profileForAdvertisedName,
  profileForModel,
  STATUS_REQUEST,
} from '../../../src/renderer/control/ble/neewer'
import { stateToSetting } from '../../../src/renderer/control/ble/setting'
import { bytes } from './helpers'

const mac = parseMac('AA:BB:CC:DD:EE:FF') as Uint8Array
const h = (u: Uint8Array) => hex(u)

describe('Neewer frames', () => {
  it('checksum is the sum of the preceding bytes mod 256', () => {
    expect(checksum([0x78, 0x81, 0x01, 0x01])).toBe(0xfb)
    expect(checksum([0xff, 0xff, 0x02])).toBe(0x00)
    expect(checksum([])).toBe(0x00)
  })

  it('classic power', () => {
    expect(h(powerFrame(true))).toBe('78 81 01 01 FB')
    expect(h(powerFrame(false))).toBe('78 81 01 02 FC')
  })

  it('classic CCT 5600 K at 50 %', () => {
    expect(cctFrames(50, 5600, 'classic3').map((c) => h(c.bytes))).toEqual(['78 87 02 32 38 6B'])
    expect(cctFrames(50, 5600, 'classic5', { gm: 0 }).map((c) => h(c.bytes))).toEqual(['78 87 05 32 38 32 00 00 A0'])
  })

  it('classic5 GM encodings', () => {
    expect(cctFrames(50, 5600, 'classic5', { gm: -10, gmEncoding: 'offset50' })[0]?.bytes[5]).toBe(40)
    const signed = cctFrames(50, 5600, 'classic5', { gm: -10, gmEncoding: 'signed' })[0]?.bytes as Uint8Array
    expect(signed[5]).toBe(0xf6)
    expect(signed.at(-1)).toBe(checksum(signed.subarray(0, -1)))
  })

  it('CCT-only lights send brightness, then temperature', () => {
    const cmds = cctFrames(50, 5600, 'cctOnly')
    expect(cmds.map((c) => c.kind)).toEqual(['brightness', 'cctOnlyTemperature'])
    expect(h(cmds[0]?.bytes as Uint8Array)).toBe('78 82 01 32 2D')
    expect(h(cmds[1]?.bytes as Uint8Array)).toBe('78 83 01 38 34')
  })

  it('classic HSI, with the hue high byte above 255', () => {
    expect(h(hsiFrame(240, 100, 50))).toBe('78 86 04 F0 00 64 32 88')
    expect([...hsiFrame(300, 100, 100).subarray(3, 5)]).toEqual([0x2c, 0x01])
  })

  it('MAC-protocol ("infinity") vectors', () => {
    expect(h(powerFrame(true, 'infinity', mac))).toBe('78 8D 08 AA BB CC DD EE FF 81 01 8A')
    expect(cctFrames(50, 5600, 'infinity', { gm: 0, mac }).map((c) => h(c.bytes))).toEqual(['78 90 0B AA BB CC DD EE FF 87 32 38 32 04 35'])
    expect(h(hsiFrame(240, 100, 50, 'infinity', mac))).toBe('78 8F 0C AA BB CC DD EE FF 86 F0 00 64 32 00 1A')
  })

  it('MAC-protocol frames without a MAC throw macRequired', () => {
    const code = (fn: () => unknown) => {
      try {
        fn()
      } catch (e) {
        return e instanceof NeewerEncodingError ? e.code : 'other'
      }
      return 'none'
    }
    expect(code(() => powerFrame(true, 'infinity', null))).toBe('macRequired')
    expect(code(() => cctFrames(1, 3200, 'infinity'))).toBe('macRequired')
    expect(code(() => hsiFrame(1, 1, 1, 'infinity'))).toBe('macRequired')
  })

  it('status request and reply', () => {
    expect(h(STATUS_REQUEST)).toBe('78 85 00 FD')
    expect(parseStatus(Uint8Array.from(bytes('78 02 01 01 7C')))).toBe('on')
    expect(parseStatus(Uint8Array.from(bytes('78 02 01 02 7D')))).toBe('standby')
    expect(parseStatus(Uint8Array.from(bytes('78 02 01 01 00')))).toBeNull() // bad checksum
    expect(parseStatus(Uint8Array.from(bytes('78 01 01 01 7B')))).toBeNull() // other tag
  })

  it('MAC parsing', () => {
    expect(h(parseMac('aa-bb-cc-dd-ee-ff') as Uint8Array)).toBe('AA BB CC DD EE FF')
    expect(h(parseMac('AABBCCDDEEFF') as Uint8Array)).toBe('AA BB CC DD EE FF')
    expect(h(parseMac(' aa:bb:cc:dd:ee:ff ') as Uint8Array)).toBe('AA BB CC DD EE FF')
    expect(parseMac('AA:BB:CC:DD:EE')).toBeNull()
    expect(parseMac('AA:BB:CC:DD:EE:FG')).toBeNull()
    expect(parseMac('AA:BB:CC:DD:EE:FF:00')).toBeNull()
  })
})

describe('Neewer models', () => {
  it('name filter', () => {
    for (const n of ['NEEWER-RGB660 PRO', 'NW-20210012&1A2B3C4D', 'NW-RGB480', 'NWR-RGB530', 'SL90', 'neewer cb60', 'NEE-xyz']) expect(isNeewerLight(n)).toBe(true)
    for (const n of ['NH-PD1&00000000', 'nh-anything', 'JBL Flip 5', '', 'Tesla', 'Island']) expect(isNeewerLight(n)).toBe(false)
    expect(isNeewerLight(null)).toBe(false)
  })

  it('name parsing', () => {
    expect(parseName('NEEWER-RGB660 PRO')).toEqual({ projectName: 'RGB660 PRO', modelId: null, suffix: null })
    expect(parseName('NW-RGB660')).toEqual({ projectName: 'RGB660', modelId: null, suffix: null })
    expect(parseName('NWR-RGB530')).toEqual({ projectName: 'RGB530', modelId: null, suffix: null })
    expect(parseName('NW-20210012&1A2B3C4D')).toEqual({ projectName: 'CB60 RGB', modelId: '20210012', suffix: '1A2B3C4D' })
    expect(parseName('NW-20230112&03440600')).toEqual({ projectName: 'CB120B', modelId: '20230112', suffix: '03440600' })
    expect(parseName('NW-29999999&00000000').projectName).toBe('29999999')
  })

  it('RGB panels', () => {
    for (const name of ['NEEWER-RGB660 PRO', 'NW-RGB660', 'NEEWER-RGB480', 'NW-RGB530', 'NEEWER-RGB530 PRO', 'NW-RGB660PRO']) {
      const p = profileForAdvertisedName(name)
      expect(p).toMatchObject({ kind: 'panel', rgb: true, gm: false, cct: 'classic5', power: 'classic', hsi: 'classic', cctMinK: 3200, cctMaxK: 5600, confidence: 'known' })
      expect(needsMac(p)).toBe(false)
    }
    expect(profileForAdvertisedName('NW-RGB660PRO').model).toBe('RGB660 PRO')
  })

  it('RGB COBs', () => {
    expect(profileForAdvertisedName('NW-20210012&1A2B3C4D')).toMatchObject({ model: 'CB60 RGB', kind: 'cob', rgb: true, gm: true, cct: 'classic5', gmEncoding: 'offset50', cctMinK: 2700, cctMaxK: 6500 })
    const ms60c = profileForAdvertisedName('NW-20210035&5E6F7A8B')
    expect(ms60c).toMatchObject({ model: 'MS60C', cct: 'infinity', power: 'classic', hsi: 'classic' })
    expect(needsMac(ms60c)).toBe(true)
    expect(profileForAdvertisedName('NW-20220051&00112233')).toMatchObject({ model: 'CB100C', cct: 'classic5', gmEncoding: 'signed', rgb: true, gm: true })
  })

  it('other families', () => {
    expect(profileForAdvertisedName('NW-20210034&00000000').cct).toBe('cctOnly')
    expect(profileForAdvertisedName('NW-20240073&00000000')).toMatchObject({ cct: 'infinity', power: 'infinity', hsi: 'infinity' })
    expect(profileForAdvertisedName('NW-20220057&00000000').model).toBe('SL90 Pro')
    expect(profileForAdvertisedName('NW-FOO200B')).toMatchObject({ confidence: 'guess', rgb: false })
    expect(profileForAdvertisedName('NEEWER-MYSTERY').confidence).toBe('guess')
  })

  it('every offered model resolves with a sane CCT range', () => {
    for (const m of NEEWER_MODELS) expect(profileForModel(m).cctMinK).toBeLessThan(profileForModel(m).cctMaxK)
  })
})

describe('Neewer setting encoding', () => {
  const panel = profileForModel('RGB660 PRO')
  const cob = profileForModel('CB60 RGB')

  it('clamps CCT to the light range', () => {
    expect(clampSetting({ power: true, mode: 'cct', brightness: 140, cctK: 2000, gm: 30 }, panel)).toMatchObject({ brightness: 100, cctK: 3200, gm: null })
    expect(clampSetting({ power: true, mode: 'cct', brightness: -5, cctK: 9000, gm: -80 }, cob)).toMatchObject({ brightness: 0, cctK: 6500, gm: -50 })
  })

  it('clamps HSI and refuses it on a light without RGB', () => {
    expect(clampSetting({ power: true, mode: 'hsi', brightness: 50, hue: 400, saturation: 120 }, panel)).toMatchObject({ hue: 360, saturation: 100 })
    expect(() => clampSetting({ power: true, mode: 'hsi', brightness: 50, hue: 10, saturation: 10 }, profileForModel('MS60B'))).toThrow(NeewerEncodingError)
  })

  it('clamps before encoding: 9000 K on a 3200-5600 K panel encodes as 5600 K', () => {
    const cmds = encodeSetting({ power: true, mode: 'cct', brightness: 50, cctK: 9000 }, panel)
    expect(cmds.map((c) => c.kind)).toEqual(['power', 'cct'])
    expect(cmds.map((c) => h(c.bytes))).toEqual(['78 81 01 01 FB', '78 87 05 32 38 32 00 00 A0'])
  })

  it('power off sends only the power frame', () => {
    expect(encodeSetting({ power: false, mode: 'cct', brightness: 50, cctK: 4000 }, panel).map((c) => h(c.bytes))).toEqual(['78 81 01 02 FC'])
  })

  it('MS60C needs a MAC for CCT but keeps classic power', () => {
    const ms60c = profileForModel('MS60C')
    const s = { power: true, mode: 'cct' as const, brightness: 50, cctK: 5600 }
    expect(() => encodeSetting(s, ms60c)).toThrow(NeewerEncodingError)
    expect(encodeSetting(s, ms60c, mac).map((c) => h(c.bytes))).toEqual(['78 81 01 01 FB', '78 90 0B AA BB CC DD EE FF 87 32 38 32 04 35'])
  })

  it('HSI on an RGB panel', () => {
    expect(h(encodeSetting({ power: true, mode: 'hsi', brightness: 50, hue: 240, saturation: 100 }, panel)[1]?.bytes as Uint8Array)).toBe('78 86 04 F0 00 64 32 88')
  })
})

describe('fixture state -> Neewer setting', () => {
  const panel = profileForModel('RGB660 PRO')
  const bicolour = profileForModel('CB60B')

  it('intensity 0 (or below a 1 % step) powers the light off', () => {
    expect(stateToSetting({ intensity: 0, r: 1, g: 1, b: 1, cctK: null }, panel)).toEqual({ power: false, mode: 'cct', brightness: 0 })
    expect(stateToSetting({ intensity: 0.004, r: 1, g: 0, b: 0, cctK: null }, panel).power).toBe(false)
  })

  it('a CCT entry drives CCT mode', () => {
    expect(stateToSetting({ intensity: 0.5, r: 1, g: 0.7, b: 0.4, cctK: 3200 }, panel)).toEqual({ power: true, mode: 'cct', brightness: 50, cctK: 3200 })
  })

  it('a colour drives HSI on an RGB light; blue at half intensity is hue 240, sat 100, 50 %', () => {
    const s = stateToSetting({ intensity: 0.5, r: 0, g: 0, b: 1, cctK: null }, panel)
    expect(s).toEqual({ power: true, mode: 'hsi', brightness: 50, hue: 240, saturation: 100 })
    expect(h(encodeSetting(s, panel)[1]?.bytes as Uint8Array)).toBe('78 86 04 F0 00 64 32 88')
  })

  it('white (a null look colour) and any colour on a bi-colour light run in CCT mode at 5600 K', () => {
    expect(stateToSetting({ intensity: 1, r: 1, g: 1, b: 1, cctK: null }, panel)).toMatchObject({ mode: 'cct', cctK: 5600, brightness: 100 })
    expect(stateToSetting({ intensity: 0.8, r: 1, g: 0, b: 0, cctK: null }, bicolour)).toMatchObject({ mode: 'cct', cctK: 5600, brightness: 80 })
  })
})
