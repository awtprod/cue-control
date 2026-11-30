import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

// Every renderer page carries a strict Content-Security-Policy <meta> in its HTML source. In dev only,
// the Vite client needs inline scripts (React refresh preamble), inline styles (injected CSS) and
// its websocket, so the dev server relaxes the policy. Builds ship the source policy untouched.
const DEV_RELAXATIONS: Record<string, string> = {
  'script-src': "'unsafe-inline'",
  'style-src': "'unsafe-inline'",
  'connect-src': 'ws://localhost:* http://localhost:*',
}

export function relaxCspForDev(html: string): string {
  return html.replace(/(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(")/, (_m, pre: string, policy: string, post: string) => {
    const relaxed = policy
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d !== '')
      .map((d) => {
        const name = d.split(/\s+/)[0] ?? ''
        const extra = DEV_RELAXATIONS[name]
        return extra ? `${d} ${extra}` : d
      })
      .join('; ')
    return `${pre}${relaxed}${post}`
  })
}

function devContentSecurityPolicy(): Plugin {
  return { name: 'cue-control-dev-csp', apply: 'serve', transformIndexHtml: (html) => relaxCspForDev(html) }
}

// pdf.js decodes JBIG2 and JPEG 2000 page images (scanned scripts) with code it imports at run time
// from `wasmUrl`. The app ships the plain JavaScript decoders (no WebAssembly, which the CSP does not
// allow) at a fixed place, assets/pdfjs/, in builds and on the dev server alike.
export const PDFJS_DECODERS = ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js']
const decoderPath = (name: string) => resolve(__dirname, 'node_modules/pdfjs-dist/wasm', name)

function pdfJsDecoders(): Plugin {
  return {
    name: 'cue-control-pdfjs-decoders',
    generateBundle() {
      for (const name of PDFJS_DECODERS) this.emitFile({ type: 'asset', fileName: `assets/pdfjs/${name}`, source: readFileSync(decoderPath(name)) })
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = /^\/assets\/pdfjs\/([\w.]+)$/.exec(req.url ?? '')?.[1]
        if (name === undefined || !PDFJS_DECODERS.includes(name)) return next()
        res.setHeader('Content-Type', 'text/javascript')
        res.end(readFileSync(decoderPath(name)))
      })
    },
  }
}

// One preload script for every window, three renderer pages.
// Later slices add files inside src/renderer/{audio,output,control}; they do not need to edit this file.
export default defineConfig({
  main: {
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } },
    },
  },
  preload: {
    build: {
      // Sandboxed preload scripts cannot require() from node_modules, so bundle everything.
      externalizeDeps: false,
      rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react(), devContentSecurityPolicy(), pdfJsDecoders()],
    build: {
      rollupOptions: {
        input: {
          control: resolve(__dirname, 'src/renderer/control/index.html'),
          audio: resolve(__dirname, 'src/renderer/audio/index.html'),
          output: resolve(__dirname, 'src/renderer/output/index.html'),
        },
      },
    },
  },
})
