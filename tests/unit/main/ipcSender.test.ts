import { describe, expect, it } from 'vitest'
import { isTrustedSender } from '../../../src/main/ipcSender'

describe('IPC sender check', () => {
  const mainFrame = { name: 'main' }
  const subFrame = { name: 'iframe' }
  const ours = { mainFrame }
  const stranger = { mainFrame: { name: 'other' } }
  const roleOf = (c: object) => (c === ours ? 'control' : null)

  it('accepts only the main frame of a registered window', () => {
    expect(isTrustedSender({ sender: ours, senderFrame: mainFrame }, roleOf)).toBe(true)
    expect(isTrustedSender({ sender: ours, senderFrame: subFrame }, roleOf)).toBe(false)
    expect(isTrustedSender({ sender: ours, senderFrame: null }, roleOf)).toBe(false)
    expect(isTrustedSender({ sender: stranger, senderFrame: stranger.mainFrame }, roleOf)).toBe(false)
  })
})
