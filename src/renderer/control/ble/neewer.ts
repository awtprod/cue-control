// Neewer Bluetooth LE protocol: GATT ids, frames, checksums, model variants and setting encoding.
// Pure TypeScript (no DOM), shared by the bridge and the unit tests.
//
// Byte layouts and the model table follow the open-source NeewerLite (MIT) and NeewerLite-Python
// (MIT) projects, which document these lights. Where the two disagree the model carries a note.
// Unverified against real lights in this application.

export const NEEWER_SERVICE_UUID = '69400001-b5a3-f393-e0a9-e50e24dcca99'
export const NEEWER_WRITE_UUID = '69400002-b5a3-f393-e0a9-e50e24dcca99'
export const NEEWER_NOTIFY_UUID = '69400003-b5a3-f393-e0a9-e50e24dcca99'

/** How a light expects its CCT command. */
export type CctVariant =
  /** `78 87 02 BRI CCT CS` */
  | 'classic3'
  /** `78 87 05 BRI CCT GM 00 00 CS` (GM 0x32 = neutral) */
  | 'classic5'
  /** CCT-only lights: `78 82 01 BRI CS` then `78 83 01 CCT CS` */
  | 'cctOnly'
  /** MAC in every command: `78 90 0B MAC[6] 87 BRI CCT GM+50 04 CS` */
  | 'infinity'

/** How power and HSI frames are built. */
export type FrameVariant = 'classic' | 'infinity'

/** The GM byte of the 5-byte classic CCT frame: gm + 50 (0..100), or a two's-complement signed byte. */
export type GmEncoding = 'offset50' | 'signed'

export type CommandKind = 'power' | 'cct' | 'brightness' | 'cctOnlyTemperature' | 'hsi' | 'status'

export interface NeewerCommand {
  kind: CommandKind
  bytes: Uint8Array
}

export class NeewerEncodingError extends Error {
  constructor(
    readonly code: 'macRequired' | 'hsiUnsupported',
    message: string,
  ) {
    super(message)
    this.name = 'NeewerEncodingError'
  }
}

const macRequired = () =>
  new NeewerEncodingError(
    'macRequired',
    "This model uses Neewer's newer protocol, which needs the light's Bluetooth MAC address. Browsers cannot read it; set the fixture's model (variant) to a classic model to try classic frames.",
  )

export const PREFIX = 0x78

export function checksum(bytes: Iterable<number>): number {
  let sum = 0
  for (const b of bytes) sum += b
  return sum & 0xff
}

/** `78 TAG LEN payload… CS` */
export function classicFrame(tag: number, payload: readonly number[]): Uint8Array {
  const out = [PREFIX, tag, payload.length, ...payload]
  out.push(checksum(out))
  return Uint8Array.from(out)
}

/** `78 TAG LEN MAC[6] SUBTAG payload… CS`, LEN = 6 + 1 + payload. */
export function infinityFrame(tag: number, mac: Uint8Array, subTag: number, payload: readonly number[]): Uint8Array {
  const out = [PREFIX, tag, 6 + 1 + payload.length, ...mac, subTag, ...payload]
  out.push(checksum(out))
  return Uint8Array.from(out)
}

export function hex(bytes: Iterable<number>): string {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')
}

const clampInt = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(v)))

/** Accepts `AA:BB:CC:DD:EE:FF`, `aa-bb-…` or `AABBCCDDEEFF`, spaces tolerated. */
export function parseMac(text: string): Uint8Array | null {
  if (/[^0-9a-fA-F:\-\s]/.test(text)) return null
  const digits = text.replace(/[^0-9a-fA-F]/g, '')
  if (digits.length !== 12) return null
  const out = new Uint8Array(6)
  for (let i = 0; i < 6; i++) out[i] = parseInt(digits.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function powerFrame(on: boolean, variant: FrameVariant = 'classic', mac: Uint8Array | null = null): Uint8Array {
  if (variant === 'classic') return classicFrame(0x81, [on ? 0x01 : 0x02])
  if (mac === null) throw macRequired()
  return infinityFrame(0x8d, mac, 0x81, [on ? 0x01 : 0x02])
}

/** Status request; the light answers on the notify characteristic with `78 02 01 state CS`. */
export const STATUS_REQUEST: Uint8Array = classicFrame(0x85, [])

export function parseStatus(bytes: Uint8Array): 'on' | 'standby' | null {
  if (bytes.length !== 5 || bytes[0] !== PREFIX || bytes[1] !== 0x02 || bytes[2] !== 0x01) return null
  if (checksum(bytes.subarray(0, 4)) !== bytes[4]) return null
  return bytes[3] === 0x01 ? 'on' : bytes[3] === 0x02 ? 'standby' : null
}

/** Brightness 0..100, Kelvin, GM -50..50, already clamped to the light (see encodeSetting). */
export function cctFrames(
  brightness: number,
  kelvin: number,
  variant: CctVariant,
  opts: { gm?: number; gmEncoding?: GmEncoding; mac?: Uint8Array | null } = {},
): NeewerCommand[] {
  const bri = clampInt(brightness, 0, 255)
  const cct = clampInt(kelvin / 100, 0, 255)
  const gm = opts.gm ?? 0
  const gmByte = (opts.gmEncoding ?? 'offset50') === 'offset50' ? clampInt(gm + 50, 0, 255) : clampInt(gm, -128, 127) & 0xff
  switch (variant) {
    case 'classic3':
      return [{ kind: 'cct', bytes: classicFrame(0x87, [bri, cct]) }]
    case 'classic5':
      return [{ kind: 'cct', bytes: classicFrame(0x87, [bri, cct, gmByte, 0x00, 0x00]) }]
    case 'cctOnly':
      return [
        { kind: 'brightness', bytes: classicFrame(0x82, [bri]) },
        { kind: 'cctOnlyTemperature', bytes: classicFrame(0x83, [cct]) },
      ]
    case 'infinity': {
      if (!opts.mac) throw macRequired()
      // Infinity frames always use gm + 50.
      return [{ kind: 'cct', bytes: infinityFrame(0x90, opts.mac, 0x87, [bri, cct, clampInt(gm + 50, 0, 255), 0x04]) }]
    }
  }
}

/** Hue 0..360, saturation 0..100, brightness 0..100. */
export function hsiFrame(hue: number, saturation: number, brightness: number, variant: FrameVariant = 'classic', mac: Uint8Array | null = null): Uint8Array {
  const h = clampInt(hue, 0, 0xffff)
  const lo = h & 0xff
  const hi = h >> 8
  const sat = clampInt(saturation, 0, 255)
  const bri = clampInt(brightness, 0, 255)
  if (variant === 'classic') return classicFrame(0x86, [lo, hi, sat, bri])
  if (mac === null) throw macRequired()
  return infinityFrame(0x8f, mac, 0x86, [lo, hi, sat, bri, 0x00])
}

// ---------- models ----------

export type LightKind = 'panel' | 'cob' | 'tube' | 'other'

export interface NeewerProfile {
  model: string
  kind: LightKind
  rgb: boolean
  gm: boolean
  cctMinK: number
  cctMaxK: number
  cct: CctVariant
  power: FrameVariant
  hsi: FrameVariant
  gmEncoding: GmEncoding
  /** 'known': in the model table. 'guess': a family-level guess for an unknown model. */
  confidence: 'known' | 'guess'
  note: string | null
}

export function needsMac(p: NeewerProfile): boolean {
  return p.cct === 'infinity' || p.power === 'infinity' || (p.rgb && p.hsi === 'infinity')
}

function profile(
  model: string,
  kind: LightKind,
  rgb: boolean,
  gm: boolean,
  cctMinK: number,
  cctMaxK: number,
  cct: CctVariant,
  extra: Partial<Pick<NeewerProfile, 'power' | 'hsi' | 'gmEncoding' | 'confidence' | 'note'>> = {},
): NeewerProfile {
  return {
    model,
    kind,
    rgb,
    gm,
    cctMinK,
    cctMaxK,
    cct,
    power: extra.power ?? 'classic',
    hsi: extra.hsi ?? 'classic',
    gmEncoding: extra.gmEncoding ?? 'offset50',
    confidence: extra.confidence ?? 'known',
    note: extra.note ?? null,
  }
}

/** Should this advertised name be offered as a Neewer light? */
export function isNeewerLight(name: string | null | undefined): boolean {
  if (!name) return false
  const n = name.toLowerCase()
  if (n.startsWith('nh-')) return false // Neewer Home series: a different protocol
  if (n.startsWith('nw-') || n.startsWith('neewer-') || n.startsWith('sl')) return true
  return n.includes('nwr') || n.includes('neewer') || n.includes('nee')
}

/** 8-digit model id (from `NW-<id>&<hex>` names) -> model name. */
export const MODEL_IDS: Readonly<Record<string, string>> = Object.freeze({
  '20200015': 'RGB1',
  '20200037': 'SL90',
  '20240073': 'SL90',
  '20200049': 'RGB1200',
  '20210006': 'Apollo 150D',
  '20210007': 'RGB C80',
  '20210012': 'CB60 RGB',
  '20210018': 'BH-30S RGB',
  '20210034': 'MS60B',
  '20210035': 'MS60C',
  '20210036': 'TL60 RGB',
  '20210037': 'CB200B',
  '20220014': 'CB60B',
  '20220016': 'PL60C',
  '20220035': 'MS150B',
  '20220041': 'AS600B',
  '20220043': 'FS150B',
  '20220046': 'RP19C',
  '20220051': 'CB100C',
  '20220055': 'CB300B',
  '20220057': 'SL90 Pro',
  '20230021': 'BH-30S RGB',
  '20230025': 'RGB1200',
  '20230031': 'TL120C',
  '20230042': 'HS60C',
  '20230050': 'FS230 5600K',
  '20230051': 'FS230B',
  '20230052': 'FS150 5600K',
  '20230064': 'TL60 RGB',
  '20230112': 'CB120B',
  '20240063': 'BH20C',
})

export interface NeewerName {
  /** Model name ("RGB660 PRO", "CB60 RGB") or the raw remainder when unknown. */
  projectName: string
  modelId: string | null
  suffix: string | null
}

export function parseName(raw: string): NeewerName {
  const name = raw.trim()
  const upper = name.toUpperCase()
  const amp = name.lastIndexOf('&')
  if (upper.startsWith('NW-') && amp >= 0) {
    const idPart = name.slice(3, amp)
    const suffix = name.slice(amp + 1)
    if (/^\d{8}$/.test(idPart)) return { projectName: MODEL_IDS[idPart] ?? idPart, modelId: idPart, suffix }
    return { projectName: idPart, modelId: null, suffix }
  }
  if (upper.startsWith('NEEWER-') || upper.startsWith('NEEWER ')) return { projectName: name.slice(7), modelId: null, suffix: null }
  if (upper.startsWith('NWR-') || upper.startsWith('NWR ')) return { projectName: name.slice(4), modelId: null, suffix: null }
  if (upper.startsWith('NW-')) return { projectName: name.slice(3), modelId: null, suffix: null }
  return { projectName: name, modelId: null, suffix: null }
}

const RGB_PANELS = new Set(['RGB480', 'RGB530', 'RGB660', 'RGB530 PRO', 'RGB660 PRO', 'RGB-P200', 'RGB450', 'RGB650'])

export function profileForAdvertisedName(raw: string): NeewerProfile {
  const parsed = parseName(raw)
  return profileForModel(parsed.projectName, parsed.modelId)
}

/** Resolve by model name (as in the model list) and optional 8-digit model id. */
export function profileForModel(model: string, modelId: string | null = null): NeewerProfile {
  const m = model.trim().toUpperCase()
  const squashed = m.replace(/PRO/g, ' PRO').replace(/ {2}/g, ' ')

  if (RGB_PANELS.has(m) || RGB_PANELS.has(squashed)) {
    return profile(RGB_PANELS.has(m) ? m : squashed, 'panel', true, false, 3200, 5600, 'classic5', {
      note: "NeewerLite's database sends the 5-byte CCT frame (GM byte fixed at neutral); NeewerLite-Python sends the 3-byte frame. If CCT changes don't take, set the model to a Classic (78 87 02) one.",
    })
  }
  if (m.includes('CB60 RGB') || m.includes('CB60RGB')) {
    return profile('CB60 RGB', 'cob', true, true, 2700, 6500, 'classic5', {
      gmEncoding: 'offset50',
      note: 'NeewerLite uses the 5-byte classic frame; NeewerLite-Python uses the MAC protocol and 2500-6500 K.',
    })
  }
  if (m.includes('CB100C')) {
    return profile('CB100C', 'cob', true, true, 2700, 6500, 'classic5', {
      gmEncoding: 'signed',
      note: 'NeewerLite encodes GM as a signed byte in the 5-byte frame; unverified on hardware.',
    })
  }
  if (m.includes('MS60C')) {
    return profile('MS60C', 'cob', true, true, 3200, 5600, 'infinity', {
      note: 'NeewerLite sends CCT with the MAC protocol; power and HSI stay classic. The real CCT range may be wider (2700-6500 K).',
    })
  }
  if (m.includes('CB60B')) return profile('CB60B', 'cob', false, false, 3200, 5600, 'classic5')
  if (m.includes('MS60B')) {
    return profile('MS60B', 'cob', false, false, 3200, 5600, 'cctOnly', { note: 'NeewerLite-Python treats MS60B as a MAC-protocol light with 2700-6500 K.' })
  }
  if (m === 'RGB1' || m.includes('RGB1-A')) {
    return profile('RGB1', 'panel', true, false, 3200, 5600, 'classic5', { note: 'NeewerLite-Python treats RGB1 as a MAC-protocol light.' })
  }
  if (m.includes('SL90 PRO')) {
    return profile('SL90 Pro', 'panel', true, true, 2500, 10000, 'infinity', { note: 'NeewerLite-Python uses the MAC protocol for power and HSI too.' })
  }
  if (modelId === '20200037' || modelId === '20240073') {
    return profile('SL90', 'panel', true, true, 2500, 10000, 'infinity', { power: 'infinity', hsi: 'infinity' })
  }
  if (m.includes('BH-30S RGB')) {
    if (modelId === '20230021') return profile('BH-30S RGB', 'tube', true, true, 2500, 10000, 'infinity', { power: 'infinity', hsi: 'infinity' })
    return profile('BH-30S RGB', 'tube', true, true, 3200, 5600, 'infinity')
  }
  if (m.includes('TL60 RGB')) return profile('TL60 RGB', 'tube', true, false, 3200, 5600, 'classic5')
  if (m.includes('RGB62')) return profile('RGB62', 'panel', true, true, 2500, 8500, 'classic5')
  if (m.includes('RGB-P280')) return profile('RGB-P280', 'panel', true, false, 3200, 5600, 'classic3')
  if (m.includes('RGB1200')) return profile('RGB1200', 'cob', true, false, 3200, 5600, modelId === '20230025' ? 'classic3' : 'classic5')
  if (m.includes('CL124 RGB(II)') || m.includes('RGB18(II)')) return profile(m, 'panel', true, false, 3200, 5600, 'classic3')
  if (m.includes('RGB168')) return profile('RGB168', 'panel', true, false, 2500, 8500, 'classic5')
  if (m === 'SL90') {
    return profile('SL90', 'panel', false, false, 3200, 5600, 'classic5', {
      note: 'Newer SL90s advertise as NW-20200037/20240073 and use the MAC protocol with 2500-10000 K.',
    })
  }
  if (m.startsWith('SL') && !m.includes('RGB')) {
    return profile(m, 'panel', false, false, 2500, m.includes('SL140') ? 9000 : 8500, 'cctOnly', {
      confidence: 'guess',
      note: 'No database entry for this SL light; NeewerLite-Python sends classic 78 87 02 for SL70/SL80.',
    })
  }
  if (m.includes('RGB')) return profile(m, 'panel', true, false, 3200, 5600, 'classic5')
  // Unknown: a family guess. Bi-colour models end in "B", RGB models in "C".
  const kind: LightKind =
    m.startsWith('CB') || m.startsWith('MS') || m.startsWith('FS') || m.startsWith('AS') ? 'cob' : m.startsWith('TL') || m.startsWith('BH') ? 'tube' : 'other'
  if (m.endsWith('B')) {
    return profile(m, kind, false, false, 3200, 5600, 'cctOnly', {
      confidence: 'guess',
      note: 'Unknown model, guessed bi-colour. Check the model against how the light responds.',
    })
  }
  return profile(m, kind, m.endsWith('C'), false, 3200, 5600, 'classic3', {
    confidence: 'guess',
    note: 'Unknown model, guessed. Check the model against how the light responds.',
  })
}

/** Models to offer when the operator overrides the model (a fixture's `variant`). */
export const NEEWER_MODELS: readonly string[] = Object.freeze([
  'RGB660 PRO',
  'RGB660',
  'RGB480',
  'RGB530',
  'RGB530 PRO',
  'CB60 RGB',
  'MS60C',
  'CB100C',
  'RGB450',
  'RGB650',
  'RGB-P200',
  'RGB1',
  'RGB62',
  'RGB168',
  'RGB1200',
  'RGB-P280',
  'TL60 RGB',
  'BH-30S RGB',
  'CB60B',
  'MS60B',
  'SL90',
  'SL90 Pro',
  'SL80',
])

// ---------- settings ----------

export interface LightSetting {
  power: boolean
  mode: 'cct' | 'hsi'
  /** 0..100 */
  brightness: number
  cctK?: number | null
  /** -50..50 */
  gm?: number | null
  /** 0..360 */
  hue?: number | null
  /** 0..100 */
  saturation?: number | null
}

/** Clamp a setting to what the light can do. Throws only for HSI on a light without RGB. */
export function clampSetting(s: LightSetting, p: NeewerProfile): LightSetting {
  const out: LightSetting = { ...s, brightness: Math.min(100, Math.max(0, s.brightness)) }
  if (s.mode === 'cct') {
    const lo = Math.min(p.cctMinK, p.cctMaxK)
    const hi = Math.max(p.cctMinK, p.cctMaxK)
    const k = s.cctK ?? (5600 < lo || 5600 > hi ? Math.floor((lo + hi) / 2) : 5600)
    out.cctK = Math.min(hi, Math.max(lo, k))
    out.gm = p.gm ? Math.min(50, Math.max(-50, s.gm ?? 0)) : null
    out.hue = null
    out.saturation = null
  } else {
    if (!p.rgb) throw new NeewerEncodingError('hsiUnsupported', "This light has no RGB, so it can't do colour. Use a colour temperature instead.")
    out.hue = Math.min(360, Math.max(0, s.hue ?? 0))
    out.saturation = Math.min(100, Math.max(0, s.saturation ?? 100))
    out.cctK = null
    out.gm = null
  }
  return out
}

/** The frames to send, in order. Power off sends only the power frame. */
export function encodeSetting(setting: LightSetting, p: NeewerProfile, mac: Uint8Array | null = null): NeewerCommand[] {
  const s = clampSetting(setting, p)
  if (!s.power) return [{ kind: 'power', bytes: powerFrame(false, p.power, mac) }]
  const out: NeewerCommand[] = [{ kind: 'power', bytes: powerFrame(true, p.power, mac) }]
  if (s.mode === 'cct') {
    out.push(...cctFrames(s.brightness, s.cctK ?? p.cctMinK, p.cct, { gm: s.gm ?? 0, gmEncoding: p.gmEncoding, mac }))
  } else {
    out.push({ kind: 'hsi', bytes: hsiFrame(s.hue ?? 0, s.saturation ?? 100, s.brightness, p.hsi, mac) })
  }
  return out
}
