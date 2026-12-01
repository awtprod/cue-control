// Utility process entry: converts one Word file and exits. Main forks it per file (see index.ts).

import { wordToHtml } from './word'

interface ParentPort {
  on(event: 'message', listener: (e: { data: unknown }) => void): void
  postMessage(message: unknown): void
}

const port = (process as unknown as { parentPort?: ParentPort }).parentPort
port?.on('message', (e) => {
  const bytes = e.data instanceof Uint8Array ? e.data : null
  if (bytes === null) {
    port.postMessage({ ok: false, error: 'No document was sent' })
    return
  }
  wordToHtml(bytes).then(
    (r) => port.postMessage({ ok: true, ...r }),
    (err: unknown) => port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) }),
  )
})
