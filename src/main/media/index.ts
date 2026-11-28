// Media playback (DESIGN.md sections 2 and 6) — owned by the media slice.
// Expected here eventually: audio/output window management (ctx.windows.create('audio', 'audio', ...)),
// routing ctx.media.onCommand to those windows as `media.command` (with ctx.media.urlFor for the URL),
// probing, and the media.pick handler. `media.event` from renderers is already wired to the engine
// by the bootstrap. Until then a simulated player keeps the engine fully exercisable.

import type { MainContext, SliceRegister } from '../context'
import { startSimulatedPlayer } from './simulatedPlayer'

export const register: SliceRegister = (ctx: MainContext) =>
  startSimulatedPlayer({
    onCommand: (l) => ctx.media.onCommand(l),
    emit: (e) => ctx.engine.handleMediaEvent(e),
    paths: ctx.mediaPaths,
    log: ctx.log.child('media-sim'),
  })
