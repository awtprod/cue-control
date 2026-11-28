/// <reference lib="dom" />
// Generates the packaging icons from assets/icon.svg:
//   build/icon.png        1024x1024 (source for anything else that needs a PNG)
//   build/icon.ico        Windows: 16-256 px (BMP entries up to 48 px, PNG above)
//   build/icon.icns       macOS: 16-1024 px including @2x variants (PNG entries)
//   build/icons/NxN.png   Linux: 16-512 px (electron-builder's linux.icon directory)
//
// The SVG is rasterised by Chromium (Electron, driven by Playwright), so it looks exactly as the app
// renders it. Run after changing the SVG and commit the results: `npm run icons`.
// Text in the SVG uses the system sans-serif font of the machine that runs this.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from '@playwright/test'

const root = resolve(import.meta.dirname, '..')
const svg = readFileSync(join(root, 'assets/icon.svg'), 'utf8')
const buildDir = join(root, 'build')
const linuxDir = join(buildDir, 'icons')

const SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024]
const LAUNCH_TIMEOUT_MS = 60_000

interface Raster {
  size: number
  png: Buffer
  /** Straight (non-premultiplied) RGBA, top row first. */
  rgba: Buffer
}

async function rasterise(sizes: number[]): Promise<Map<number, Raster>> {
  const tmp = mkdtempSync(join(tmpdir(), 'cue-icons-'))
  // A minimal Electron app: one hidden window with a blank page to draw into.
  writeFileSync(
    join(tmp, 'main.cjs'),
    "const { app, BrowserWindow } = require('electron')\n" +
      "app.whenReady().then(() => { new BrowserWindow({ show: false }).loadURL('about:blank') })\n",
  )
  const app = await electron.launch({ args: [join(tmp, 'main.cjs'), '--no-sandbox', `--user-data-dir=${join(tmp, 'profile')}`], timeout: LAUNCH_TIMEOUT_MS })
  try {
    const page = await app.firstWindow({ timeout: LAUNCH_TIMEOUT_MS })
    const out = await page.evaluate(
      async ([source, list]) => {
        const img = new Image()
        img.src = `data:image/svg+xml;base64,${btoa(source)}`
        await img.decode()
        const result: Array<{ size: number; png: string; rgba: number[] }> = []
        for (const size of list) {
          const canvas = document.createElement('canvas')
          canvas.width = size
          canvas.height = size
          const g = canvas.getContext('2d')
          if (!g) throw new Error('no 2d context')
          g.imageSmoothingQuality = 'high'
          g.drawImage(img, 0, 0, size, size)
          const rgba = Array.from(g.getImageData(0, 0, size, size).data)
          result.push({ size, png: canvas.toDataURL('image/png').slice('data:image/png;base64,'.length), rgba })
        }
        return result
      },
      [svg, sizes] as const,
    )
    return new Map(out.map((r) => [r.size, { size: r.size, png: Buffer.from(r.png, 'base64'), rgba: Buffer.from(r.rgba) }]))
  } finally {
    await app.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** A 32-bit BMP (DIB) icon image: BITMAPINFOHEADER, bottom-up BGRA rows, then a 1-bit AND mask. */
function bmpEntry(r: Raster): Buffer {
  const { size, rgba } = r
  const maskRow = Math.ceil(size / 32) * 4
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8) // XOR image + AND mask
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16) // BI_RGB
  header.writeUInt32LE(size * size * 4 + maskRow * size, 20)
  const pixels = Buffer.alloc(size * size * 4)
  const mask = Buffer.alloc(maskRow * size)
  for (let y = 0; y < size; y++) {
    const src = (size - 1 - y) * size * 4
    for (let x = 0; x < size; x++) {
      const s = src + x * 4
      const d = (y * size + x) * 4
      pixels[d] = rgba[s + 2] as number
      pixels[d + 1] = rgba[s + 1] as number
      pixels[d + 2] = rgba[s] as number
      pixels[d + 3] = rgba[s + 3] as number
      if ((rgba[s + 3] as number) === 0) mask[y * maskRow + (x >> 3)] = (mask[y * maskRow + (x >> 3)] as number) | (0x80 >> (x & 7))
    }
  }
  return Buffer.concat([header, pixels, mask])
}

function ico(rasters: Raster[]): Buffer {
  const images = rasters.map((r) => (r.size >= 64 ? r.png : bmpEntry(r)))
  const dir = Buffer.alloc(6 + 16 * rasters.length)
  dir.writeUInt16LE(0, 0)
  dir.writeUInt16LE(1, 2) // icon
  dir.writeUInt16LE(rasters.length, 4)
  let offset = dir.length
  rasters.forEach((r, i) => {
    const e = 6 + 16 * i
    dir.writeUInt8(r.size >= 256 ? 0 : r.size, e)
    dir.writeUInt8(r.size >= 256 ? 0 : r.size, e + 1)
    dir.writeUInt8(0, e + 2)
    dir.writeUInt8(0, e + 3)
    dir.writeUInt16LE(1, e + 4)
    dir.writeUInt16LE(32, e + 6)
    dir.writeUInt32LE((images[i] as Buffer).length, e + 8)
    dir.writeUInt32LE(offset, e + 12)
    offset += (images[i] as Buffer).length
  })
  return Buffer.concat([dir, ...images])
}

/** ICNS with PNG payloads. Types per Apple's IconFamily: icp4/icp5 16/32, ic07-ic10 128-1024, ic11-ic14 @2x. */
function icns(png: (size: number) => Buffer): Buffer {
  const entries: Array<[string, number]> = [
    ['icp4', 16],
    ['icp5', 32],
    ['ic11', 32],
    ['ic12', 64],
    ['ic07', 128],
    ['ic13', 256],
    ['ic08', 256],
    ['ic14', 512],
    ['ic09', 512],
    ['ic10', 1024],
  ]
  const chunks = entries.map(([type, size]) => {
    const data = png(size)
    const head = Buffer.alloc(8)
    head.write(type, 0, 'ascii')
    head.writeUInt32BE(data.length + 8, 4)
    return Buffer.concat([head, data])
  })
  const body = Buffer.concat(chunks)
  const head = Buffer.alloc(8)
  head.write('icns', 0, 'ascii')
  head.writeUInt32BE(body.length + 8, 4)
  return Buffer.concat([head, body])
}

const rasters = await rasterise(SIZES)
const get = (size: number): Raster => {
  const r = rasters.get(size)
  if (!r) throw new Error(`missing ${size} px raster`)
  return r
}

mkdirSync(linuxDir, { recursive: true })
writeFileSync(join(buildDir, 'icon.png'), get(1024).png)
writeFileSync(join(buildDir, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256].map(get)))
writeFileSync(join(buildDir, 'icon.icns'), icns((s) => get(s).png))
for (const s of [16, 24, 32, 48, 64, 128, 256, 512]) writeFileSync(join(linuxDir, `${s}x${s}.png`), get(s).png)
console.log(`wrote ${join('build', 'icon.png')}, icon.ico, icon.icns and icons/*.png`)
