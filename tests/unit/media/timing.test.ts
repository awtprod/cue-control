// Item 3: the output window gives up on a first frame before the engine's handoff safety stop.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HANDOFF_SAFETY_MS as ENGINE_HANDOFF_SAFETY_MS } from '../../../src/main/engine/engine'
import { FIRST_FRAME_TIMEOUT_MS, HANDOFF_SAFETY_MS } from '../../../src/shared/mediaTiming'

describe('media timing', () => {
  it('the first-frame timeout is shorter than the handoff safety window, which is the engine\'s own (one constant)', () => {
    expect(ENGINE_HANDOFF_SAFETY_MS).toBe(HANDOFF_SAFETY_MS)
    expect(FIRST_FRAME_TIMEOUT_MS).toBeLessThanOrEqual(HANDOFF_SAFETY_MS - 1_000)
  })

  it('the output layer takes its timeout from the shared constant', () => {
    const src = readFileSync(join(__dirname, '../../../src/renderer/output/domLayer.ts'), 'utf8')
    expect(src).toMatch(/import \{ FIRST_FRAME_TIMEOUT_MS \} from '\.\.\/\.\.\/shared\/mediaTiming'/)
    expect(src).not.toMatch(/FIRST_FRAME_TIMEOUT_MS\s*=/)
  })

  it('the engine has no local copy of the handoff window', () => {
    const src = readFileSync(join(__dirname, '../../../src/main/engine/engine.ts'), 'utf8')
    expect(src).toMatch(/import \{ HANDOFF_SAFETY_MS(, \w+)* \} from '\.\.\/\.\.\/shared\/mediaTiming'/)
    expect(src).not.toMatch(/HANDOFF_SAFETY_MS\s*=/)
  })
})
