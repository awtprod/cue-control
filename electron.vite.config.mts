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
    plugins: [react(), devContentSecurityPolicy()],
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
