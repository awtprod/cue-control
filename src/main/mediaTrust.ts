// Media on network computers (Windows). A show file is data from somewhere else: it may name media on
// any machine (\\host\share\clip.mp4), and merely checking that such a file is readable makes Windows
// connect to that host and sign in with the operator's account. So main touches a show's network media
// (readability checks, probes, preloads, playback) only on hosts the operator trusts: the host the
// show file itself lives on, or one they allowed on this computer (remembered in userData, never in
// the show). Other platforms have no such paths. No Electron imports: unit tested.

import { readFileSync, statSync } from 'node:fs'
import { win32 } from 'node:path'
import { z } from 'zod'
import { cuePath, type Show } from '../shared/schema'
import { writeFileAtomic } from './show/atomicWrite'
import { resolveMediaPath } from './show/paths'

export type MediaLocation =
  /** A file on this computer (or a drive letter, which the operator mapped themselves). */
  | { kind: 'local' }
  /** A file on another machine: \\host\share\... (also \\?\UNC\host\...). `host` is lower case. */
  | { kind: 'network'; host: string }
  /** A device-namespace path or an unusable host name: never opened for a show. */
  | { kind: 'device' }

// A host name the operator can read and judge in the question: letters, digits and . _ - @ (WebDAV
// "host@SSL@443"). Anything else in that position is not a name we will ask about or connect to.
const HOST = /^[\p{L}\p{N}._@-]{1,255}$/u

function hostKey(raw: string | undefined): string | null {
  if (raw === undefined || !HOST.test(raw)) return null
  const key = raw.toLowerCase()
  return HOST.test(key) ? key : null
}

/** Where an absolute media path points. Only Windows has paths that reach another machine by name. */
export function mediaLocation(absPath: string, platform: NodeJS.Platform = process.platform): MediaLocation {
  if (platform !== 'win32') return { kind: 'local' }
  const p = absPath.replaceAll('/', '\\')
  if (!p.startsWith('\\\\')) return { kind: 'local' }
  let host: string | undefined
  if (/^\\\\[?.]\\/.test(p)) {
    if (/^\\\\\?\\[a-z]:\\/i.test(p)) return { kind: 'local' } // \\?\C:\... : a long local path
    host = /^\\\\\?\\UNC\\([^\\]*)/i.exec(p)?.[1]
  } else {
    host = /^\\\\([^\\]*)/.exec(p)?.[1]
  }
  const key = hostKey(host)
  return key === null ? { kind: 'device' } : { kind: 'network', host: key }
}

export const TRUSTED_HOSTS_FILE = 'trusted-media-hosts.json'
const MAX_TRUSTED_HOSTS = 1_000
const MAX_TRUST_FILE_BYTES = 256 * 1024
const TrustFileSchema = z.object({ version: z.literal(1), hosts: z.array(z.string().refine((h) => [...h].length <= 255)).max(MAX_TRUSTED_HOSTS) })

function trustFileText(hosts: Set<string>): string {
  return JSON.stringify({ version: 1, hosts: [...hosts].sort() })
}

export interface MediaTrustOptions {
  /** Where allowed hosts are remembered; null keeps them for this run only. */
  filePath: string | null
  platform?: NodeJS.Platform
  writeFile?: (path: string, data: string) => Promise<void>
  warn?: (message: string) => void
}

export class MediaTrust {
  private readonly hosts = new Set<string>()
  private readonly platform: NodeJS.Platform
  private readonly filePath: string | null
  private readonly writeFile: (path: string, data: string) => Promise<void>
  private saving: Promise<unknown> = Promise.resolve()

  constructor(options: MediaTrustOptions) {
    this.platform = options.platform ?? process.platform
    this.filePath = options.filePath
    this.writeFile = options.writeFile ?? writeFileAtomic
    if (this.filePath === null) return
    // A missing, oversized or malformed file means no host is trusted yet: the operator is asked again.
    try {
      const info = statSync(this.filePath)
      if (!info.isFile() || info.size > MAX_TRUST_FILE_BYTES) throw new Error('not a small regular file')
      const parsed = TrustFileSchema.parse(JSON.parse(readFileSync(this.filePath, 'utf8')))
      this.addHosts(parsed.hosts)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') options.warn?.(`ignored the list of allowed network computers (${this.filePath}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** May main touch this (absolute) media file of a show stored at `showFilePath`? */
  allows(absPath: string, showFilePath: string | null): boolean {
    const where = mediaLocation(absPath, this.platform)
    if (where.kind === 'local') return true
    if (where.kind === 'device') return false
    if (this.hosts.has(where.host)) return true
    // The operator opened the show from that machine themselves (shows handed over by the OS are
    // refused when they are on one, see args.ts): its own media folder is not a new destination.
    const home = showFilePath === null ? null : mediaLocation(showFilePath, this.platform)
    return home !== null && home.kind === 'network' && home.host === where.host
  }

  /** The network hosts `show` names (media and script) that are not trusted, in the order they appear, each once. */
  untrustedHosts(show: Show, showFilePath: string | null): string[] {
    const found = new Set<string>()
    const check = (stored: string) => {
      // Production: this platform's own rules. (Tests reason about Windows paths from anywhere.)
      const abs = resolveMediaPath(stored, showFilePath, this.platform === 'win32' ? win32 : undefined)
      if (abs === null) return
      const where = mediaLocation(abs, this.platform)
      if (where.kind === 'network' && !this.allows(abs, showFilePath)) found.add(where.host)
    }
    for (const scene of show.scenes) {
      for (const cue of scene.cues) {
        // Media files and playlist folders alike.
        const path = cuePath(cue)
        if (path !== null) check(path)
      }
    }
    // The script is read by main like media, so its computer is asked about too (last: it is not played).
    if (show.script !== null) check(show.script.path)
    return [...found]
  }

  private addHosts(hosts: readonly string[]): void {
    let bytes = Buffer.byteLength(trustFileText(this.hosts))
    for (const raw of hosts) {
      if (this.hosts.size >= MAX_TRUSTED_HOSTS) break
      const host = hostKey(raw)
      if (host === null || this.hosts.has(host)) continue
      // In the compact hosts array each new entry adds its JSON string and a separating comma.
      const added = Buffer.byteLength(JSON.stringify(host)) + (this.hosts.size === 0 ? 0 : 1)
      if (bytes + added > MAX_TRUST_FILE_BYTES) continue
      this.hosts.add(host)
      bytes += added
    }
  }

  /** The operator allowed these hosts: trusted from now on, and remembered on this computer. */
  async trust(hosts: readonly string[]): Promise<void> {
    this.addHosts(hosts)
    const target = this.filePath
    if (target === null) return
    const write = (): Promise<void> => this.writeFile(target, trustFileText(this.hosts))
    const next = this.saving.then(write, write)
    this.saving = next.catch(() => undefined)
    return next
  }
}

/** How many hosts one question names; a show naming more is asked again for the rest. */
export const HOSTS_PER_QUESTION = 6

/**
 * Asks the operator about a show's untrusted network hosts, one question at a time, and at most once
 * per host until another show is opened. Until they answer Allow, nothing touches those hosts.
 */
export function createNetworkMediaReview(deps: {
  trust: MediaTrust
  current: () => { show: Show; filePath: string | null }
  /** Ask about these hosts (at most HOSTS_PER_QUESTION). Null: cannot ask right now (no window yet). */
  ask: (hosts: string[], showName: string) => Promise<boolean> | null
  /** Trust changed: what main serves must be recomputed. */
  onTrusted: () => void
  warn: (message: string) => void
}): { review(): void; forget(): void; settled(): Promise<void> } {
  const declined = new Set<string>()
  let running: Promise<void> | null = null
  let again = false
  const run = async (): Promise<void> => {
    do {
      again = false
      for (;;) {
        const { show, filePath } = deps.current()
        const hosts = deps.trust.untrustedHosts(show, filePath).filter((h) => !declined.has(h)).slice(0, HOSTS_PER_QUESTION)
        if (hosts.length === 0) break
        const asked = deps.ask(hosts, show.name || 'Untitled show')
        if (asked === null) break
        if (await asked) {
          // Trusted for this run even when it cannot be remembered.
          await deps.trust.trust(hosts).catch((err: unknown) => deps.warn(`could not remember the allowed network computers: ${err instanceof Error ? err.message : String(err)}`))
          // Hosts beyond the trust-file limit stay blocked. Suppress another prompt for this show.
          const stillBlocked = new Set(deps.trust.untrustedHosts(show, filePath))
          for (const host of hosts) {
            if (stillBlocked.has(host)) {
              declined.add(host)
              deps.warn(`Could not allow ${host}: the list of trusted network computers is full.`)
            }
          }
          deps.onTrusted()
        } else {
          for (const h of hosts) declined.add(h)
        }
      }
    } while (again)
  }
  return {
    review() {
      if (running) {
        again = true
        return
      }
      running = run()
        .catch((err: unknown) => deps.warn(`could not ask about network media: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          running = null
        })
    },
    forget: () => declined.clear(),
    settled: async () => {
      while (running) await running
    },
  }
}
