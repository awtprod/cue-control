// Where a point of the script pane is in the document, and where a mark is on screen.
// Blocks are the `.script-block[data-block]` elements the views render (pages, lines, paragraphs).

import type { ScriptAnchor } from '../../../shared/schema'

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

function blockIndex(el: Element): number | null {
  const n = Number((el as HTMLElement).dataset['block'])
  return Number.isInteger(n) && n >= 0 ? n : null
}

/** The script point under (clientX, clientY): the block there, or the nearest one above or below. */
export function anchorAt(doc: HTMLElement, clientX: number, clientY: number): ScriptAnchor | null {
  // Under the pointer, looking through cue marks (a dragged mark is under it too).
  const under = document.elementsFromPoint(clientX, clientY).find((e) => e.closest('.script-mark') === null)
  const hit = under?.closest('.script-block')
  let el: Element | null = hit && doc.contains(hit) ? hit : null
  if (el === null) {
    // Between pages, or in the margin: the nearest block vertically.
    let best: { el: Element; d: number } | null = null
    for (const b of doc.querySelectorAll('.script-block')) {
      const r = b.getBoundingClientRect()
      const d = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0
      if (best === null || d < best.d) best = { el: b, d }
      if (d === 0) break
    }
    el = best?.el ?? null
  }
  if (el === null) return null
  const block = blockIndex(el)
  if (block === null) return null
  const r = el.getBoundingClientRect()
  let px = clientY - r.top
  // In flowing text (lines, paragraphs) a mark goes at the top of the row of text that was clicked,
  // in the gap above the words rather than through them.
  if (el.closest('.script-flow') !== null) {
    const lh = parseFloat(getComputedStyle(el).lineHeight)
    if (Number.isFinite(lh) && lh > 0) px = Math.floor(Math.max(0, px) / lh) * lh
  }
  const y = r.height > 0 ? clamp01(px / r.height) : 0
  return { block, y: Math.round(y * 10_000) / 10_000 }
}

/** The scroll position that puts `anchor` 30% down the visible pane, or null when it is not laid out. */
export function scrollTopFor(scroller: HTMLElement, anchor: ScriptAnchor): number | null {
  const el = scroller.querySelector(`.script-block[data-block="${anchor.block}"]`)
  if (el === null) return null
  const s = scroller.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  const at = scroller.scrollTop + (r.top - s.top) + anchor.y * r.height
  return Math.max(0, at - scroller.clientHeight * 0.3)
}
