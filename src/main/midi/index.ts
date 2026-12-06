// MIDI output, main side (DESIGN.md 4.7, 6). Web MIDI runs in the hidden audio window (see
// src/renderer/audio/midi.ts for why there); this slice forwards the engine's MIDI messages to it,
// keeps the port state it reports for the control window, answers the Inspector's test sends, and
// makes sure no note is left on when the app quits.

import { app, type WebContents } from 'electron'
import type { MainContext, SliceRegister } from '../context'
import { MIDI_HOST_ROLE } from '../media/permissions'
import { MidiService, wantedMidiPorts } from './service'

/** How long quitting waits for the host to confirm its note-offs went out. */
const QUIT_FLUSH_MS = 1_000

export const register: SliceRegister = (ctx: MainContext) => {
  const log = ctx.log.child('midi')
  const hostless = process.env['CUE_MEDIA'] === 'simulated'
  let host: WebContents | null = null
  const disposers: Array<() => void> = []

  const service = new MidiService(
    {
      send: (cmd) => {
        if (host === null || host.isDestroyed()) return false
        ctx.ipc.send(host, 'midi.command', cmd)
        return true
      },
      publish: (status) => ctx.ipc.broadcast('midi.status', status, (role) => role === 'control'),
      defaultPort: () => ctx.show.current().settings.midiOutputName,
      // Shown like a media failure: in the running cues' errors (an error also ends a cue still running).
      failed: (instanceId, message, severity) => ctx.engine.midiProblem(instanceId, message, severity),
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout), now: () => ctx.clock() },
      log,
    },
    hostless ? 'MIDI output needs the hidden audio window, which this run does not open (CUE_MEDIA=simulated).' : null,
  )

  const lose = (contents: WebContents) => () => {
    if (host !== contents) return
    host = null
    service.hostGone()
  }
  /** The host is whichever audio window last reported; a new one (recreated after a crash) replaces it. */
  const adopt = (contents: WebContents) => {
    if (host === contents) return
    host = contents
    const gone = lose(contents)
    contents.once('destroyed', gone)
    contents.once('render-process-gone', gone)
    // A reload: the page reports again once it is up.
    contents.once('did-start-loading', gone)
  }

  disposers.push(
    ctx.ipc.on('midi.state', (state, sender) => {
      if (ctx.windows.roleOf(sender) !== MIDI_HOST_ROLE) {
        log.warn('ignored a MIDI state that did not come from the audio window')
        return
      }
      adopt(sender)
      service.hostState(state)
    }),
  )
  disposers.push(
    ctx.ipc.on('midi.ack', ({ requestId }, sender) => {
      if (sender === host) service.ack(requestId)
    }),
  )
  disposers.push(
    ctx.ipc.on('midi.failed', ({ instanceId, port, message }, sender) => {
      if (sender !== host) return
      log.warn(`MIDI to "${port}" not delivered: ${message}`)
      if (instanceId !== null) ctx.engine.midiProblem(instanceId, message, 'error')
    }),
  )
  disposers.push(ctx.engineEvents.onMidi((cmd) => service.engineCommand(cmd)))
  service.setWanted(wantedMidiPorts(ctx.show.current()))
  disposers.push(ctx.show.on('changed', (state) => service.setWanted(wantedMidiPorts(state.show))))

  disposers.push(ctx.ipc.handle('midi.status', () => service.current()))
  disposers.push(ctx.ipc.handle('midi.refresh', () => service.refresh()))
  disposers.push(
    ctx.ipc.handle(
      'midi.test',
      ({ message, outputName, off }, sender) => {
        if (ctx.windows.roleOf(sender) !== 'control') return { ok: false, error: 'Only the control window may send test messages.' }
        const result = service.test(message, outputName, off)
        if (!result.ok) log.warn(`test send not made: ${result.error}`)
        return result
      },
      { onInvalid: (error) => ({ ok: false, error }) },
    ),
  )

  // Quitting: the audio window closes as part of the quit, so before it does, the host sends
  // whatever it was given and turns every note still on off (bounded). Closing a running show
  // already turned its notes off through the engine (stopAll); this covers everything else.
  // Only once the control window is gone: while it is open the quit is still a question (it may
  // ask "A show is running..." and the operator may cancel), and the show's notes must stay on.
  let flushing = false
  const onBeforeQuit = (event: Electron.Event) => {
    if (flushing) {
      event.preventDefault()
      return
    }
    if (ctx.windows.get('control') !== null || !service.needsFlush()) return
    event.preventDefault()
    flushing = true
    void service.flush(true, QUIT_FLUSH_MS).then((ok) => {
      if (!ok) log.warn('quitting without confirmation that every MIDI note was turned off')
      flushing = false
      app.quit()
    })
  }
  app.on('before-quit', onBeforeQuit)
  disposers.push(() => app.removeListener('before-quit', onBeforeQuit))

  return () => {
    for (const d of disposers.reverse()) {
      try {
        d()
      } catch (err) {
        log.error('midi disposer failed', err)
      }
    }
    service.dispose()
  }
}
