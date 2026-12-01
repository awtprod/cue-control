// pdf.js, loaded the first time a PDF script is shown (it is large). Its worker is a file of the
// app (CSP: script-src 'self'). Scripts inside PDFs never run: pdf.js has no eval, XFA is off and
// the scripting sandbox is not loaded.

import type * as PdfJsModule from 'pdfjs-dist'

type PdfJs = typeof PdfJsModule

let loading: Promise<PdfJs> | null = null

export function loadPdfJs(): Promise<PdfJs> {
  loading ??= Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default
    return pdfjs
  })
  // A failed load (e.g. a chunk missing) may be retried by the next PDF.
  loading.catch(() => {
    loading = null
  })
  return loading
}
