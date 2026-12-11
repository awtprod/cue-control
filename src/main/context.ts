// The context object every slice's register(ctx) receives. Slices use it instead of editing index.ts.

import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from 'electron'
import type { EngineStatus, MediaCommand, MidiCommand, SpotifyCommand } from '../shared/engine'
import type {
  EventChannel,
  EventPayload,
  InvokeChannel,
  InvokeRequest,
  InvokeResult,
  SendChannel,
  SendRequest,
} from '../shared/ipc'
import type { PlaylistTrack } from '../shared/playlist'
import type { MediaKind, MediaRef } from '../shared/schema'
import type { Engine } from './engine'
import type { ShowStore } from './show'

export interface Logger {
  info(message: string, ...rest: unknown[]): void
  warn(message: string, ...rest: unknown[]): void
  error(message: string, ...rest: unknown[]): void
  child(scope: string): Logger
}

export interface HandleOptions<C extends InvokeChannel> {
  /** Return this instead of rejecting when the payload fails validation. */
  onInvalid?: (error: string) => InvokeResult<C>
}

export interface TypedIpc {
  /**
   * Handle an invoke channel. The payload is validated with the channel's Zod schema and the sender
   * must be one of our registered windows. Registering a channel twice throws.
   */
  handle<C extends InvokeChannel>(
    channel: C,
    handler: (payload: InvokeRequest<C>, sender: WebContents) => InvokeResult<C> | Promise<InvokeResult<C>>,
    options?: HandleOptions<C>,
  ): () => void
  /** Listen to a renderer -> main send channel (validated, registered windows only). */
  on<C extends SendChannel>(channel: C, handler: (payload: SendRequest<C>, sender: WebContents) => void): () => void
  send<C extends EventChannel>(target: WebContents, channel: C, payload: EventPayload<C>): void
  /** Send to every registered window, or to those whose role passes `filter`. */
  broadcast<C extends EventChannel>(channel: C, payload: EventPayload<C>, filter?: (role: string) => boolean): void
}

export type RendererPage = 'control' | 'audio' | 'output'

export interface CreateWindowOptions {
  /** Query string passed to the page (e.g. which output it is). */
  query?: Record<string, string>
  /** Extra BrowserWindow options. webPreferences security settings cannot be overridden. */
  window?: Omit<BrowserWindowConstructorOptions, 'webPreferences'>
}

export interface WindowRegistry {
  /**
   * Create a window for one of the renderer pages with the secure defaults (preload, context isolation,
   * sandbox, no node integration, no navigation, no popups) and register it under `role`
   * (e.g. 'control', 'audio', 'output:<outputId>'). It is unregistered when closed. Roles are unique.
   */
  create(role: string, page: RendererPage, options?: CreateWindowOptions): BrowserWindow
  get(role: string): BrowserWindow | null
  roleOf(contents: WebContents): string | null
  all(): Array<{ role: string; window: BrowserWindow }>
}

export interface MediaBridge {
  /** cue-media:// URL for a media ref of the loaded show (or of a live instance); null when it cannot be served. */
  urlFor(ref: MediaRef): string | null
  /**
   * Serve a file outside the show until `release()` (e.g. probing a freshly picked file). Null when
   * its extension is not servable for `kind`.
   */
  temporaryUrl(absPath: string, kind: MediaKind): { url: string; release: () => void } | null
  /** Media commands from the engine, in order. Returns an unsubscribe function. */
  onCommand(listener: (cmd: MediaCommand) => void): () => void
  /**
   * List a playlist folder of the loaded show (or of a live instance), stored like a media path, and
   * serve exactly the audio files found there. `tracks` are in name order, each with its URL.
   */
  playlistTracks(folder: string): Promise<PlaylistTracksResult>
}

export type PlaylistTracksResult = { ok: true; tracks: PlaylistTrack[]; truncated: boolean } | { ok: false; error: string }

export interface EngineEvents {
  /** Fires after every engine state change and at 10 Hz while anything is live. */
  onStatus(listener: (status: EngineStatus) => void): () => void
  /** Fires right after panic(), so the lighting loop can send a blackout frame immediately. */
  onPanic(listener: () => void): () => void
  /** The engine's MIDI messages, in order (4.7). */
  onMidi(listener: (cmd: MidiCommand) => void): () => void
  /** The engine's Spotify commands, in order (4.9). */
  onSpotify(listener: (cmd: SpotifyCommand) => void): () => void
}

export interface MediaPaths {
  /** Absolute path for a stored media path of the loaded show, null when relative and the show is untitled. */
  resolve(stored: string): string | null
  /** How to store an absolute media path in the loaded show. */
  toStored(absolute: string): string
  /** Resolves once a pending question about the show's network computers has been answered. */
  settled(): Promise<void>
}

export interface MainContext {
  /** The monotonic clock (ms) the engine runs on. Use it for anything timed against the engine. */
  clock: () => number
  engine: Engine
  show: ShowStore
  ipc: TypedIpc
  windows: WindowRegistry
  media: MediaBridge
  engineEvents: EngineEvents
  mediaPaths: MediaPaths
  log: Logger
}

/** A slice entry point. May return a disposer, which is awaited (bounded) on quit. */
export type SliceRegister = (ctx: MainContext) => void | (() => void | Promise<void>)

/** A tiny typed listener set. */
export class Emitter<T extends unknown[]> {
  private readonly listeners = new Set<(...args: T) => void>()
  constructor(private readonly log: Logger) {}
  on(listener: (...args: T) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  emit(...args: T): void {
    for (const l of this.listeners) {
      try {
        l(...args)
      } catch (err) {
        this.log.error('listener threw', err)
      }
    }
  }
  get size(): number {
    return this.listeners.size
  }
}
