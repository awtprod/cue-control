import { describe, expect, it } from 'vitest'
import { showPathFromArgs } from '../../../src/main/args'

describe('--show / CUE_SHOW', () => {
  it('reads --show <path>, --show=<path>, then CUE_SHOW', () => {
    expect(showPathFromArgs(['electron', '.', '--show', 'a.cueshow'], {})).toBe('a.cueshow')
    expect(showPathFromArgs(['app', '--show=b.cueshow'], { CUE_SHOW: 'c.cueshow' })).toBe('b.cueshow')
    expect(showPathFromArgs(['app'], { CUE_SHOW: 'c.cueshow' })).toBe('c.cueshow')
    expect(showPathFromArgs(['app', '--show'], { CUE_SHOW: '' })).toBeNull()
  })
})
