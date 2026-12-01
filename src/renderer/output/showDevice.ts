// The audio output device an output window plays video soundtracks on: the show's
// `settings.audioOutputDeviceId` (null = system default), read at start and followed live.

export interface ShowSettingsSource {
  get(): Promise<{ show: { settings: { audioOutputDeviceId: string | null } } }>
  onChanged(listener: (state: { show: { settings: { audioOutputDeviceId: string | null } } }) => void): () => void
}

export const SHOW_READ_TIMEOUT_MS = 2_000

export class ShowAudioDevice {
  private id: string | null = null
  private readonly ready: Promise<void>
  private readonly off: () => void
  private changedSinceGet = false

  constructor(
    source: ShowSettingsSource,
    private readonly log: (message: string, err?: unknown) => void,
    setTimeout: (fn: () => void, ms: number) => unknown = (fn, ms) => globalThis.setTimeout(fn, ms),
  ) {
    this.off = source.onChanged((state) => {
      this.changedSinceGet = true
      this.id = state.show.settings.audioOutputDeviceId
    })
    const read = source.get().then(
      (state) => {
        // A live change that arrived first is newer than this answer.
        if (!this.changedSinceGet) this.id = state.show.settings.audioOutputDeviceId
      },
      (err: unknown) => this.log('could not read the show audio device; using the system default', err),
    )
    const timeout = new Promise<void>((resolve) => {
      setTimeout(() => resolve(), SHOW_READ_TIMEOUT_MS)
    })
    this.ready = Promise.race([read, timeout])
  }

  /** The device to use now (waits, bounded, for the first read of the show). */
  async current(): Promise<string | null> {
    await this.ready
    return this.id
  }

  dispose(): void {
    this.off()
  }
}
