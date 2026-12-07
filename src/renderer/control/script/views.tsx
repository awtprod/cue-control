// The four ways a script is drawn. Each renders `.script-block[data-block]` elements (pages, lines,
// paragraphs) and asks the pane for what goes on each block (cue marks, the placing guide).

import DOMPurify from 'dompurify'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { loadPdfJs } from './pdf'

export type BlockExtras = (block: number) => ReactNode

interface Size {
  w: number
  h: number
}

// ---------- PDF ----------

/** Pages within this distance of the visible area are drawn; others give their memory back. */
const NEAR = '150% 0px'
/** Most pixels one page canvas may have (pdf.js's own viewer uses the same cap). */
const MAX_CANVAS_PIXELS = 2 ** 25

const PdfPage = memo(function PdfPage({ pdf, index, size, width, root, extras }: { pdf: PDFDocumentProxy; index: number; size: Size; width: number; root: HTMLElement | null; extras: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [near, setNear] = useState(false)
  const height = Math.round((width * size.h) / size.w)

  useEffect(() => {
    const el = box.current
    if (el === null) return
    const io = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), { root, rootMargin: NEAR })
    io.observe(el)
    return () => io.disconnect()
  }, [root])

  useEffect(() => {
    const cv = canvas.current
    if (cv === null) return
    if (!near) {
      cv.width = 0
      cv.height = 0
      // Give back the page's decoded images and drawing commands too, not only the canvas.
      void pdf.getPage(index + 1).then((page) => page.cleanup(), () => undefined)
      return
    }
    let task: RenderTask | null = null
    let cancelled = false
    void pdf.getPage(index + 1).then((page) => {
      if (cancelled) return
      const dpr = Math.min(3, window.devicePixelRatio || 1)
      let scale = (width / size.w) * dpr
      const pixels = size.w * size.h * scale * scale
      if (pixels > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels)
      const viewport = page.getViewport({ scale })
      const ctx = cv.getContext('2d')
      if (ctx === null) return
      cv.width = Math.floor(viewport.width)
      cv.height = Math.floor(viewport.height)
      task = page.render({ canvas: cv, canvasContext: ctx, viewport })
      task.promise.catch(() => undefined) // cancelled by a newer render
    })
    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [pdf, index, near, width, size.w, size.h])

  return (
    <div ref={box} className="script-block script-page" data-block={index} data-testid="script-page" style={{ width, height }}>
      <canvas ref={canvas} aria-hidden="true" />
      <span className="page-number" aria-hidden="true">
        {index + 1}
      </span>
      {extras}
    </div>
  )
})

export function PdfView({ bytes, width, root, extras, onLayout }: { bytes: Uint8Array; width: number; root: HTMLElement | null; extras: BlockExtras; onLayout: (pages: number) => void }) {
  // The pane remounts this view for another document (key), so state starts empty for each.
  const [state, setState] = useState<{ pdf: PDFDocumentProxy; sizes: Size[] } | { error: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    let destroy: (() => void) | null = null
    void (async () => {
      const pdfjs = await loadPdfJs()
      if (cancelled) return
      // getDocument hands its buffer to the worker: give it a copy, so the show keeps the original.
      const task = pdfjs.getDocument({
        data: bytes.slice(),
        enableXfa: false,
        stopAtErrors: false,
        // Scanned pages (JBIG2, JPEG 2000): the JavaScript decoders the build ships in assets/pdfjs/.
        useWasm: false,
        wasmUrl: new URL('../assets/pdfjs/', document.baseURI).href,
      })
      destroy = () => void task.destroy()
      const pdf = await task.promise
      const sizes: Size[] = []
      for (let i = 1; i <= pdf.numPages; i++) {
        const vp = (await pdf.getPage(i)).getViewport({ scale: 1 })
        sizes.push({ w: vp.width || 612, h: vp.height || 792 })
        if (cancelled) return
      }
      if (!cancelled) setState({ pdf, sizes })
    })().catch((err: unknown) => {
      if (!cancelled) setState({ error: err instanceof Error ? err.message : String(err) })
    })
    return () => {
      cancelled = true
      destroy?.()
    }
  }, [bytes])

  useEffect(() => {
    if (state !== null && 'pdf' in state) onLayout(state.sizes.length)
  }, [state, onLayout])

  if (state === null) return <p className="script-note" data-testid="script-loading">Reading the PDF…</p>
  if ('error' in state)
    return (
      <p className="script-note error" role="alert" data-testid="script-error">
        This PDF could not be shown: {state.error}
      </p>
    )
  return (
    <>
      {state.sizes.map((size, i) => (
        <PdfPage key={i} pdf={state.pdf} index={i} size={size} width={width} root={root} extras={extras(i)} />
      ))}
    </>
  )
}

// ---------- image ----------

function toBase64(bytes: Uint8Array): string {
  let s = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  return btoa(s)
}

export function ImageView({ bytes, mime, width, extras, onLayout }: { bytes: Uint8Array; mime: string; width: number; extras: BlockExtras; onLayout: (pages: number) => void }) {
  const src = useMemo(() => `data:${mime};base64,${toBase64(bytes)}`, [bytes, mime])
  return (
    <div className="script-block script-page script-image" data-block={0} data-testid="script-page" style={{ width }}>
      <img src={src} alt="The script" onLoad={() => onLayout(1)} draggable={false} />
      {extras(0)}
    </div>
  )
}

// ---------- text ----------

export function TextView({ text, extras, onLayout, range }: { text: string; extras: BlockExtras; onLayout: (blocks: number) => void; range?: { start: number; end: number } | undefined }) {
  const lines = useMemo(() => text.split('\n'), [text])
  const first = range?.start ?? 0
  const visible = useMemo(() => lines.slice(first, range?.end), [lines, first, range?.end])
  const operator = useMemo(() => lines.some((line) => line.startsWith('▸ STAGE  ') || line.startsWith('◆ LIGHTS  ')), [lines])
  const [markedSpeaker, setMarkedSpeaker] = useState<number | null>(null)
  useEffect(() => onLayout(visible.length), [visible, onLayout])
  return (
    <div className={`script-flow script-text${operator ? ' script-operator' : ''}`} data-testid="script-text">
      {visible.map((line, index) => {
        const block = first + index
        const speaker = operator && /^[A-Z][A-Z .'’()-]{1,40}:$/.test(line)
        const role = !operator ? '' : speaker ? ' op-speaker' : line.startsWith('▸ STAGE  ') ? ' op-stage' : line.startsWith('◆ LIGHTS  ') ? ' op-lights' : line.startsWith('◷ JOURNAL  ') ? ' op-journal' : line.startsWith('    ') ? ' op-dialogue' : line === '' ? ' op-gap' : ' op-heading'
        const active = role === ' op-speaker' && block === markedSpeaker
        return (
          <div key={block} className={`script-block script-line${role}${active ? ' op-active' : ''}`} data-block={block}>
            {speaker ? (
              <button type="button" className="op-character" data-testid="script-character" aria-pressed={active}
                onClick={(event) => { event.stopPropagation(); setMarkedSpeaker((current) => current === block ? null : block) }}>
                {line.slice(0, -1)}
              </button>
            ) : role === ' op-dialogue' ? line.trimStart() : line === '' ? '\u00a0' : line}
            {extras(block)}
          </div>
        )
      })}
    </div>
  )
}

// ---------- Word ----------

const WORD_TAGS = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'br', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'img', 'blockquote', 'pre', 'code']

/** mammoth's HTML, sanitised again here (only formatting tags, only embedded raster images), split into top-level blocks. */
export function wordBlocks(html: string): string[] {
  const clean = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: WORD_TAGS,
    ALLOWED_ATTR: ['src', 'alt', 'colspan', 'rowspan'],
    ALLOWED_URI_REGEXP: /^data:image\/(?:png|jpeg|gif|webp);base64,/i,
    RETURN_DOM_FRAGMENT: true,
  })
  const out: string[] = []
  for (const node of Array.from(clean.childNodes)) {
    if (node instanceof Element) out.push(node.outerHTML)
    else if (node.textContent !== null && node.textContent.trim() !== '') {
      const p = document.createElement('p')
      p.textContent = node.textContent
      out.push(p.outerHTML)
    }
  }
  return out
}

export function WordView({ html, extras, onLayout }: { html: string; extras: BlockExtras; onLayout: (blocks: number) => void }) {
  const blocks = useMemo(() => wordBlocks(html), [html])
  useEffect(() => onLayout(blocks.length), [blocks, onLayout])
  if (blocks.length === 0) return <p className="script-note">This document has no text.</p>
  return (
    <div className="script-flow script-word" data-testid="script-word" onLoadCapture={() => onLayout(blocks.length)}>
      {blocks.map((b, i) => (
        <div key={i} className="script-block script-para" data-block={i}>
          {/* Sanitised above: formatting tags and embedded images only. */}
          <div dangerouslySetInnerHTML={{ __html: b }} />
          {extras(i)}
        </div>
      ))}
    </div>
  )
}
