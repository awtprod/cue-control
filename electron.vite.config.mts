import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

// Production Content-Security-Policy for every renderer page. Not applied in dev, where the Vite
// client and React refresh need inline scripts and a websocket.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: cue-media:",
  "media-src 'self' blob: cue-media:",
  "font-src 'self' data:",
  "connect-src 'self' cue-media:",
].join('; ')

function contentSecurityPolicy(): Plugin {
  return {
    name: 'cue-control-csp',
    apply: 'build',
    transformIndexHtml: () => [
      { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' },
    ],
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
    plugins: [react(), contentSecurityPolicy()],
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
