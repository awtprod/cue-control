// The script pane's pure model: ordering, placement, following, labels, grouping (DESIGN.md 3.4).

import { describe, expect, it } from 'vitest'
import { compareAnchors, describeAnchor, followTarget, groupMarks, markLabel, nextInScene, outOfOrder, placementFor, scriptMarks } from '../../../src/renderer/control/model/script'
import { createLightCue, createScene, createShow } from '../../../src/shared/defaults'
import type { Cue, ScriptAnchor, Show } from '../../../src/shared/schema'

type Spec = string | [id: string, anchor: ScriptAnchor | null, number?: string]

/** A show of scenes of cues: `[id, anchor]`, or a bare id for a cue that is not placed. */
function build(scenes: Record<string, Spec[]>): Show {
  const show = createShow('Script')
  show.scenes = Object.entries(scenes).map(([sid, specs]) => {
    const scene = createScene(sid)
    scene.id = sid
    scene.cues = specs.map((spec) => {
      const [id, script, number] = typeof spec === 'string' ? [spec, null, undefined] : spec
      return createLightCue({ id, script, number: number ?? '' })
    })
    return scene
  })
  return show
}
const at = (block: number, y = 0): ScriptAnchor => ({ block, y })

describe('compareAnchors', () => {
  it('orders by block, then by y', () => {
    expect(compareAnchors(at(1, 0.9), at(2, 0.1))).toBeLessThan(0)
    expect(compareAnchors(at(3, 0.1), at(2, 0.9))).toBeGreaterThan(0)
    expect(compareAnchors(at(2, 0.2), at(2, 0.5))).toBeLessThan(0)
    expect(compareAnchors(at(2, 0.5), at(2, 0.5))).toBe(0)
  })
})

describe('scriptMarks', () => {
  it('lists the placed cues in show order across scenes', () => {
    const show = build({ s1: [['a', at(5)], 'b', ['c', at(1)]], s2: [['d', at(3)]], s3: [] })
    expect(scriptMarks(show).map((m) => [m.cueId, m.sceneId])).toEqual([
      ['a', 's1'],
      ['c', 's1'],
      ['d', 's2'],
    ])
    expect(scriptMarks(show)[0]?.anchor).toEqual(at(5))
    expect(scriptMarks(show)[0]?.cue.id).toBe('a')
  })

  it('is empty when nothing is placed', () => {
    expect(scriptMarks(build({ s1: ['a', 'b'] }))).toEqual([])
  })
})

describe('outOfOrder', () => {
  it('flags nothing when the script and the list agree', () => {
    expect(outOfOrder(build({ s1: [['a', at(1)], ['b', at(2)]], s2: [['c', at(3)]] })).size).toBe(0)
  })

  it('flags a cue placed earlier in the script than a cue before it in the list', () => {
    const show = build({ s1: [['a', at(1)], ['b', at(5)], ['c', at(3)], ['d', at(6)]] })
    expect([...outOfOrder(show)]).toEqual(['c'])
  })

  it('compares across scenes and ignores unplaced cues', () => {
    const show = build({ s1: [['a', at(4)], 'x'], s2: ['y', ['b', at(2)], ['c', at(9)]] })
    expect([...outOfOrder(show)]).toEqual(['b'])
  })

  it('does not flag equal anchors, and uses y within a block', () => {
    expect(outOfOrder(build({ s1: [['a', at(2, 0.5)], ['b', at(2, 0.5)]] })).size).toBe(0)
    expect([...outOfOrder(build({ s1: [['a', at(2, 0.5)], ['b', at(2, 0.1)]] }))]).toEqual(['b'])
  })

  it('measures later cues against the latest in-order one, not the flagged one', () => {
    const show = build({ s1: [['a', at(5)], ['b', at(1)], ['c', at(3)], ['d', at(6)]] })
    expect([...outOfOrder(show)].sort()).toEqual(['b', 'c'])
  })
})

describe('placementFor', () => {
  const show = build({ s1: [['a', at(1)], 'u', ['b', at(4)]], s2: [['c', at(8)]], s3: ['z'] })

  it('goes right after the latest mark at or before the anchor, in its scene', () => {
    expect(placementFor(show, at(2), 's3')).toEqual({ sceneId: 's1', index: 1 })
    expect(placementFor(show, at(5), 's3')).toEqual({ sceneId: 's1', index: 3 })
    expect(placementFor(show, at(9), 's1')).toEqual({ sceneId: 's2', index: 1 })
  })

  it('goes after a mark at exactly the anchor', () => {
    expect(placementFor(show, at(4), null)).toEqual({ sceneId: 's1', index: 3 })
  })

  it('uses y within a block', () => {
    const s = build({ s1: [['a', at(2, 0.2)], ['b', at(2, 0.8)]] })
    expect(placementFor(s, at(2, 0.5), null)).toEqual({ sceneId: 's1', index: 1 })
  })

  it('goes before the first later mark when none is earlier', () => {
    const s = build({ s1: ['u', ['a', at(3)], ['b', at(6)]] })
    expect(placementFor(s, at(1), null)).toEqual({ sceneId: 's1', index: 1 })
  })

  it('goes at the end of the fallback scene when nothing is placed', () => {
    const s = build({ s1: ['a'], s2: ['b', 'c'] })
    expect(placementFor(s, at(1), 's2')).toEqual({ sceneId: 's2', index: 2 })
  })

  it('falls back to the first scene when the fallback is null or unknown', () => {
    const s = build({ s1: ['a'], s2: ['b', 'c'] })
    expect(placementFor(s, at(1), null)).toEqual({ sceneId: 's1', index: 1 })
    expect(placementFor(s, at(1), 'nope')).toEqual({ sceneId: 's1', index: 1 })
  })

  it('is null when there are no scenes', () => {
    const s = build({})
    expect(placementFor(s, at(1), null)).toBeNull()
  })
})

describe('followTarget', () => {
  const show = build({ s1: [['a', at(1)], 'b', 'c'], s2: ['d', ['e', at(5)]], s3: ['f'] })

  it('is the cue itself when it is placed', () => {
    expect(followTarget(show, 'a')?.cueId).toBe('a')
    expect(followTarget(show, 'a')?.anchor).toEqual(at(1))
  })

  it('is the next placed cue in show order, across scenes', () => {
    expect(followTarget(show, 'b')).toMatchObject({ cueId: 'e', sceneId: 's2' })
    expect(followTarget(show, 'c')?.cueId).toBe('e')
    expect(followTarget(show, 'd')?.cueId).toBe('e')
  })

  it('is null when no placed cue follows, or for a null or unknown cue', () => {
    expect(followTarget(show, 'f')).toBeNull()
    expect(followTarget(show, null)).toBeNull()
    expect(followTarget(show, 'nope')).toBeNull()
  })
})

describe('nextInScene', () => {
  const show = build({ s1: ['a', 'b'], s2: ['c'] })
  it('is the next cue of the same scene only', () => {
    expect(nextInScene(show, 'a')?.id).toBe('b')
    expect(nextInScene(show, 'b')).toBeNull()
    expect(nextInScene(show, 'c')).toBeNull()
    expect(nextInScene(show, 'nope')).toBeNull()
  })
})

describe('describeAnchor', () => {
  it('counts from 1 for people, in the format\'s own word', () => {
    expect(describeAnchor(at(2), 'pdf')).toBe('page 3')
    expect(describeAnchor(at(0), 'text')).toBe('line 1')
    expect(describeAnchor(at(4), 'word')).toBe('paragraph 5')
    expect(describeAnchor(at(0), 'image')).toBe('the image')
    expect(describeAnchor(at(3), null)).toBe('place 4')
  })
})

describe('markLabel', () => {
  const cue = (number: string): Cue => createLightCue({ id: 'x', number })
  it('is the cue number', () => {
    expect(markLabel(cue('12'), 0)).toBe('12')
    expect(markLabel(cue(' 7A '), 3)).toBe('7A')
    expect(markLabel(cue('123456'), 0)).toBe('123456')
  })
  it('shortens a long number to 5 characters and an ellipsis', () => {
    expect(markLabel(cue('1234567'), 0)).toBe('12345…')
  })
  it('is #n (1-based) without a number', () => {
    expect(markLabel(cue(''), 0)).toBe('#1')
    expect(markLabel(cue('   '), 4)).toBe('#5')
  })
})

describe('groupMarks', () => {
  const marksOf = (...specs: Array<[string, number, number]>) => scriptMarks(build({ s1: specs.map(([id, block, y]) => [id, at(block, y)] as Spec) }))
  const ids = (groups: Array<Array<{ cueId: string }>> | undefined) => groups?.map((g) => g.map((m) => m.cueId))

  it('groups marks near the first mark of a group, per block, top to bottom', () => {
    const grouped = groupMarks(marksOf(['a', 0, 0.8], ['b', 0, 0.1], ['c', 0, 0.11], ['d', 1, 0.5]), 0.05)
    expect(ids(grouped.get(0))).toEqual([['b', 'c'], ['a']])
    expect(ids(grouped.get(1))).toEqual([['d']])
    expect([...grouped.keys()].sort()).toEqual([0, 1])
  })

  it('keeps members in show order even when their y order differs', () => {
    const grouped = groupMarks(marksOf(['a', 0, 0.12], ['b', 0, 0.1], ['c', 0, 0.11]), 0.05)
    expect(ids(grouped.get(0))).toEqual([['a', 'b', 'c']])
  })

  it('measures from the start of the group, so a chain does not merge', () => {
    const grouped = groupMarks(marksOf(['a', 0, 0.1], ['b', 0, 0.12], ['c', 0, 0.14]), 0.025)
    expect(ids(grouped.get(0))).toEqual([['a', 'b'], ['c']])
  })

  it('never groups marks of different blocks, and handles no marks', () => {
    expect(ids(groupMarks(marksOf(['a', 0, 0.5], ['b', 1, 0.5]), 1).get(0))).toEqual([['a']])
    expect(groupMarks([], 0.1).size).toBe(0)
  })

  it('puts marks at the same y together (keeping show order)', () => {
    const grouped = groupMarks(marksOf(['a', 2, 0.3], ['b', 2, 0.3]), 0.001)
    expect(ids(grouped.get(2))).toEqual([['a', 'b']])
  })
})
