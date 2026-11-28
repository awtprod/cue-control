import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { relaxCspForDev } from '../../../electron.vite.config.mts'

const pages = ['control', 'audio', 'output'] as const

function policyOf(html: string): Map<string, string[]> {
  const m = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)
  if (!m) throw new Error('no CSP meta')
  return new Map(
    (m[1] as string)
      .split(';')
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map((d) => [d[0] as string, d.slice(1)]),
  )
}

describe('renderer Content-Security-Policy', () => {
  for (const page of pages) {
    it(`${page}/index.html ships a strict policy`, () => {
      const html = readFileSync(join(__dirname, `../../../src/renderer/${page}/index.html`), 'utf8')
      const csp = policyOf(html)
      expect(csp.get('default-src')).toEqual(["'self'"])
      expect(csp.get('script-src')).toEqual(["'self'"])
      expect(csp.get('media-src')).toEqual(['cue-media:'])
      expect(csp.get('img-src')).toEqual(["'self'", 'cue-media:', 'data:'])
      expect(csp.get('object-src')).toEqual(["'none'"])
      expect(html).not.toMatch(/unsafe-(inline|eval)/)
      expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<script'))
    })
  }

  it('the dev server relaxes only what the Vite client needs', () => {
    const html = readFileSync(join(__dirname, '../../../src/renderer/control/index.html'), 'utf8')
    const dev = policyOf(relaxCspForDev(html))
    expect(dev.get('script-src')).toEqual(["'self'", "'unsafe-inline'"])
    expect(dev.get('media-src')).toEqual(['cue-media:'])
    expect(dev.get('default-src')).toEqual(["'self'"])
  })
})
