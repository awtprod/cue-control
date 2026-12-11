// This computer's Spotify settings (DESIGN.md 4.9): the Client ID of the operator's own Spotify app
// and the sign-in's refresh token, in `userData/spotify.json`. Not part of any show.
//
// The refresh token is stored only encrypted with the system's keychain (Electron `safeStorage`).
// Where the system offers no encryption the token is kept in memory only: Spotify stays connected
// until Cue Control quits, and the UI says so. Access tokens are never written anywhere.

import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { writeFileAtomic } from '../show/atomicWrite'

export const SPOTIFY_FILE = 'spotify.json'

const FileSchema = z.object({
  version: z.literal(1),
  clientId: z.string().max(200).nullable().default(null),
  /** base64 of the safeStorage-encrypted refresh token. */
  refreshToken: z.string().max(20_000).nullable().default(null),
})

export interface SecretBox {
  available(): boolean
  encrypt(plain: string): Buffer
  decrypt(cipher: Buffer): string
}

export interface SpotifyStoreDeps {
  filePath: string
  secrets: SecretBox
  readFile?: (path: string) => string
  writeFile?: (path: string, data: string) => Promise<void>
  warn: (message: string) => void
}

export class SpotifyStore {
  private clientId: string | null = null
  private refreshToken: string | null = null
  private writing: Promise<void> = Promise.resolve()
  private readonly readFile: (path: string) => string
  private readonly writeFile: (path: string, data: string) => Promise<void>

  constructor(private readonly deps: SpotifyStoreDeps) {
    this.readFile = deps.readFile ?? ((p) => readFileSync(p, 'utf8'))
    this.writeFile = deps.writeFile ?? ((p, d) => writeFileAtomic(p, d, 0o600))
  }

  /** Whether a sign-in survives a restart here. */
  get persistent(): boolean {
    return this.deps.secrets.available()
  }

  /** Read the file. A missing or unreadable file is an empty setup; a token that cannot be decrypted is dropped. */
  load(): { clientId: string | null; refreshToken: string | null } {
    let text: string
    try {
      text = this.readFile(this.deps.filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.deps.warn(`could not read the Spotify settings: ${(err as Error).message}`)
      return { clientId: null, refreshToken: null }
    }
    try {
      const file = FileSchema.parse(JSON.parse(text))
      this.clientId = file.clientId
      this.refreshToken = null
      if (file.refreshToken !== null && this.persistent) {
        try {
          this.refreshToken = this.deps.secrets.decrypt(Buffer.from(file.refreshToken, 'base64'))
        } catch (err) {
          this.deps.warn(`the saved Spotify sign-in cannot be decrypted (connect again): ${(err as Error).message}`)
        }
      }
    } catch (err) {
      this.deps.warn(`ignoring unreadable Spotify settings: ${(err as Error).message}`)
    }
    return { clientId: this.clientId, refreshToken: this.refreshToken }
  }

  setClientId(clientId: string | null): Promise<void> {
    this.clientId = clientId
    return this.save()
  }

  setRefreshToken(refreshToken: string | null): Promise<void> {
    this.refreshToken = refreshToken
    return this.save()
  }

  /** Writes go one at a time, each with the latest values. */
  private save(): Promise<void> {
    const run = async () => {
      let token: string | null = null
      if (this.refreshToken !== null && this.persistent) {
        try {
          token = this.deps.secrets.encrypt(this.refreshToken).toString('base64')
        } catch (err) {
          this.deps.warn(`could not encrypt the Spotify sign-in; it is kept in memory only: ${(err as Error).message}`)
        }
      }
      const text = `${JSON.stringify({ version: 1, clientId: this.clientId, refreshToken: token }, null, 2)}\n`
      await this.writeFile(this.deps.filePath, text)
    }
    const next = this.writing.then(run, run)
    this.writing = next.catch((err: unknown) => this.deps.warn(`could not save the Spotify settings: ${(err as Error).message}`))
    return this.writing
  }
}
