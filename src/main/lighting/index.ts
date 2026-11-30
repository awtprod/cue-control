// Lighting output (DESIGN.md section 7) — owned by the lighting-io slice.
// This stub is called by the bootstrap; the slice fills it in without editing src/main/index.ts.
// Expected here: the 40 Hz loop (ctx.engine.lightFrame), DMX encoding, Art-Net / sACN / Enttec drivers,
// the `ble.command` / `ble.state` bridge, and handlers for lighting.testOutput, lighting.identify,
// lighting.subscribeFrames and system.serialPorts. Use ctx.engineEvents.onPanic for the blackout frame.

import type { MainContext, SliceRegister } from '../context'

export const register: SliceRegister = (_ctx: MainContext) => {
  // Nothing yet.
}
