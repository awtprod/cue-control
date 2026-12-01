// Live-path proof for lighting output: the built app, a copy of the demo show whose Art-Net output
// points at a loopback address unique to the run, a UDP listener on 6454 there, and the engine driven over IPC.

import { createSocket, type Socket } from 'node:dgram'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { randomInt } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'

import type { CueApi } from '../../src/shared/ipc'

const root = join(__dirname, '../..')
/** window.cue as the preload exposes it (the renderer's global typing is not part of the test build). */
type CueWindow = Window & {
  cue: CueApi
  __frames: number
  __lastUniverse?: number[]
  __ble: Array<{ fixtureId: string; deviceName: string | null; deviceId: string | null; blackout: boolean; intensity: number }>
  __rosters: string[][]
  __usbError?: string | null
}
let app: ElectronApplication | undefined
let socket: Socket | undefined
let noise: Socket | undefined
let noiseTimer: NodeJS.Timeout | undefined
let dir: string | undefined

interface Packet {
  at: number
  seq: number
  portAddress: number
  data: Buffer
}

/**
 * Launch arguments for an isolated app instance. Each run gets its own Chromium/Electron profile
 * (`--user-data-dir`), which is where the single-instance lock (and userData such as the sACN CID)
 * lives, so several checkouts can run e2e on one machine at once without "already running".
 * Copy this into other specs: `electron.launch({ args: isolatedLaunchArgs(profileDir, '--show', path), cwd: root })`.
 */
function isolatedLaunchArgs(profileDir: string, ...appArgs: string[]): string[] {
  return [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${profileDir}`, ...appArgs]
}

/** Bind the listener to a random 127.x.y.z (falls back to 127.0.0.1 where only that exists). */
async function bindUnique(port: number): Promise<string> {
  const candidates = [`127.${1 + randomInt(254)}.${randomInt(256)}.${1 + randomInt(254)}`, '127.0.0.1']
  const deadline = Date.now() + 15_000
  for (const address of candidates) {
    do {
      const s = createSocket('udp4')
      const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        s.once('error', resolve)
        s.bind(port, address, () => resolve(null))
      })
      if (error === null) {
        socket = s
        return address
      }
      await new Promise<void>((resolve) => s.close(() => resolve()))
      if (address !== '127.0.0.1' || error.code !== 'EADDRINUSE') break
      await delay(250)
    } while (Date.now() < deadline)
  }
  throw new Error(`could not bind a UDP listener on port ${port}`)
}

test.afterEach(async () => {
  clearInterval(noiseTimer)
  await new Promise<void>((resolve) => (noise ? noise.close(() => resolve()) : resolve()))
  noise = undefined
  await app?.close()
  app = undefined
  await new Promise<void>((resolve) => (socket ? socket.close(() => resolve()) : resolve()))
  socket = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

test('Art-Net packets arrive at ~40 Hz, rise over the fade and go dark on panic', async () => {
  // A temporary copy of the demo show (with its media) whose Art-Net output targets loopback.
  // Real path: on macOS the temp dir is under /var, a symlink to /private/var, and Electron reports the resolved path.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cue-lighting-e2e-')))
  cpSync(join(root, 'examples'), dir, { recursive: true })
  const showPath = join(dir, 'demo.cueshow')
  const show = JSON.parse(readFileSync(showPath, 'utf8')) as {
    lighting: { outputs: Array<{ kind: string; host?: string; universe?: number; interfaceAddress?: string | null; enabled?: boolean }> }
    videoOutputs: unknown[]
    scenes: Array<{ cues: Array<{ id: string; timing: { durationMs: number | null } }> }>
  }
  const output = show.lighting.outputs.find((o) => o.kind === 'artnet')
  if (!output) throw new Error('demo show has no Art-Net output')
  // Unique to this run, so another checkout running this e2e at the same time cannot be counted:
  // a random loopback address (Linux routes all of 127.0.0.0/8 to lo; where only 127.0.0.1
  // exists, as on a stock macOS, it falls back to that) and a random Port-Address that every
  // received packet is filtered on.
  const universe = 1 + randomInt(32_767)
  const listenOn = await bindUnique(6454)
  output.host = listenOn
  output.enabled = true // the demo ships switched off so that opening it never transmits
  output.universe = universe
  output.interfaceAddress = '127.0.0.1' // sent from the chosen interface (bound to it)
  // The pre-show wash ends by itself after 2.5 s; let it live until panic instead.
  const wash = show.scenes.flatMap((s) => s.cues).find((c) => c.id === 'cue-preshow-wash')
  if (!wash) throw new Error('demo show has no pre-show wash')
  wash.timing.durationMs = null
  writeFileSync(showPath, JSON.stringify(show, null, 2))

  const packets: Packet[] = []
  let foreign = 0
  socket?.on('message', (msg) => {
    if (msg.length < 18 || msg.toString('latin1', 0, 8) !== 'Art-Net\0' || msg[8] !== 0x00 || msg[9] !== 0x50) return
    const portAddress = (msg[14] as number) | ((msg[15] as number) << 8)
    if (portAddress !== universe) {
      foreign++ // another sender's universe
      return
    }
    packets.push({ at: performance.now(), seq: msg[12] as number, portAddress, data: msg.subarray(18) })
  })

  // Another checkout running this e2e at the same time: its app sends ArtDmx for universe 0 to
  // 127.0.0.1:6454 at 40 Hz. This run must not count those packets.
  noise = createSocket('udp4')
  const noisePacket = Buffer.concat([Buffer.from('Art-Net\0', 'latin1'), Buffer.from([0x00, 0x50, 0, 14, 1, 0, 0, 0, 2, 0]), Buffer.alloc(512, 0x55)])
  noiseTimer = setInterval(() => noise?.send(noisePacket, 6454, '127.0.0.1'), 25)

  const launchedAt = performance.now()
  app = await electron.launch({
    args: isolatedLaunchArgs(join(dir, 'profile'), '--show', showPath),
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
  })
  const page = await app.firstWindow()
  await page.waitForFunction(() => typeof (window as unknown as Partial<CueWindow>).cue?.invoke === 'function')
  // The profile really is the temporary one (so the lock and userData are isolated).
  expect(await app.evaluate(({ app: a }) => a.getPath('userData'))).toBe(join(dir, 'profile'))

  // serialport's native binding loads inside the real Electron main process.
  const ports = await page.evaluate(() => (window as unknown as CueWindow).cue.invoke('system.serialPorts'))
  expect(Array.isArray(ports)).toBe(true)
  for (const p of ports) expect(typeof p.label).toBe('string')
  // Web Bluetooth exists in the control page (the bootstrap's preReady() switches), and its
  // availability answers within a bounded time (false on a machine without an adapter).
  const bt = await page.evaluate(async () => {
    const b = (navigator as Navigator & { bluetooth?: { getDevices?: unknown; getAvailability?: () => Promise<boolean> } }).bluetooth
    const t0 = performance.now()
    const available = b?.getAvailability
      ? await Promise.race([b.getAvailability(), new Promise<string>((r) => setTimeout(() => r('no answer'), 5_000))])
      : 'missing'
    return { bluetooth: typeof b, getDevices: typeof b?.getDevices, available, ms: performance.now() - t0 }
  })
  expect(bt).toMatchObject({ bluetooth: 'object', getDevices: 'function' })
  expect(typeof bt.available).toBe('boolean')
  expect(bt.ms).toBeLessThan(5_000)
  // system.networkInterfaces lists IPv4 interfaces, loopback included.
  const nics = await page.evaluate(() => (window as unknown as CueWindow).cue.invoke('system.networkInterfaces'))
  expect(nics.find((n) => n.address === '127.0.0.1')).toMatchObject({ netmask: '255.0.0.0', broadcast: '127.255.255.255', internal: true })

  // lighting.frame reaches a subscribed window.
  await page.evaluate(() => {
    const w = window as unknown as CueWindow
    w.__frames = 0
    w.cue.on('lighting.frame', (f) => {
      w.__frames++
      w.__lastUniverse = Array.from(f.universes['dmx-artnet'] ?? []).slice(0, 2)
    })
    return w.cue.invoke('lighting.subscribeFrames', { on: true })
  })

  // Idle output streams at ~40 Hz, all dark. Measured only once the app has finished starting: the
  // audio window and the output windows open after the control window has settled, and creating
  // them holds up main's loop (and with it the 25 ms output tick) for a moment. Ready is main's own
  // view of them: every window of the show exists, has finished loading, and the outputs are shown.
  const launched = app
  const expectedWindows = ['audio', ...show.videoOutputs.map(() => 'output'), 'control'].sort()
  await expect
    .poll(
      () =>
        launched.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .filter((w) => !w.isDestroyed())
            .map((w) => {
              const kind = /\/renderer\/(\w+)\//.exec(w.webContents.getURL())?.[1] ?? 'not loaded'
              const ready = !w.webContents.isLoading() && (kind === 'audio' || w.isVisible()) // the audio window stays hidden
              return ready ? kind : `${kind} (starting)`
            })
            .sort(),
        ),
      { timeout: 20_000 },
    )
    .toEqual(expectedWindows)
  const mediaWindowsReadyMs = performance.now() - launchedAt
  await expect.poll(() => packets.length, { timeout: 10_000 }).toBeGreaterThan(5)
  // One second by the listener's own clock, starting at a packet.
  const idleFrom = (packets.at(-1) as Packet).at
  await expect.poll(() => (packets.at(-1) as Packet).at, { timeout: 5_000 }).toBeGreaterThanOrEqual(idleFrom + 1_000)
  const idle = packets.filter((p) => p.at > idleFrom && p.at <= idleFrom + 1_000)
  expect(idle.length).toBeGreaterThanOrEqual(34)
  expect(idle.length).toBeLessThanOrEqual(46)
  expect(idle.every((p) => p.portAddress === universe && p.data.length === 512)).toBe(true)
  expect(idle.every((p) => p.data[0] === 0 && p.data[1] === 0)).toBe(true)
  // Sequence numbers count up 1..255, wrapping past 0.
  for (let i = 1; i < idle.length; i++) {
    const prev = idle[i - 1]?.seq as number
    expect(idle[i]?.seq).toBe(prev === 255 ? 1 : prev + 1)
  }

  // GO: the pre-show wash fades front L/R (channels 1 and 2, dimmers) to 0.6 over 1 s, s-curve.
  const goAt = performance.now()
  await page.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.go'))
  const full = Math.round(0.6 * 255)
  await expect.poll(() => packets.at(-1)?.data[0], { timeout: 5_000 }).toBe(full)
  await page.waitForTimeout(300)
  const fade = packets.filter((p) => p.at >= goAt)
  const ch1 = fade.map((p) => p.data[0] as number)
  const firstFull = fade.findIndex((p) => p.data[0] === full)
  const lastZero = ch1.lastIndexOf(0, firstFull)
  const rise = fade.slice(lastZero, firstFull + 1)
  const riseMs = (rise.at(-1)?.at ?? 0) - (rise[0]?.at ?? 0)
  expect(riseMs).toBeGreaterThan(700)
  expect(riseMs).toBeLessThan(1_400)
  const intermediate = ch1.slice(lastZero + 1, firstFull)
  expect(intermediate.length).toBeGreaterThanOrEqual(25)
  for (let i = 1; i < intermediate.length; i++) expect(intermediate[i]).toBeGreaterThanOrEqual(intermediate[i - 1] as number)
  expect(fade.slice(firstFull).every((p) => p.data[0] === full && p.data[1] === full)).toBe(true)
  // fx-cyc (RGBW at 20, intensity 0.8, colour 0.1/0.25/1) is lit too.
  expect(packets.at(-1)?.data[21]).toBeGreaterThan(100)
  await expect.poll(() => page.evaluate(() => (window as unknown as CueWindow).__lastUniverse), { timeout: 2_000 }).toEqual([full, full])
  expect(await page.evaluate(() => (window as unknown as CueWindow).__frames)).toBeGreaterThan(3)

  // Panic: a blackout frame goes out at once, then output stays dark. "Dark" is every channel that
  // carries light: the dimmers (front L/R at 1-2, the backlight's dimmer at 10) and the cyc's RGBW
  // (20-23, no dimmer channel, so intensity is in the colour). The backlight's colour channels
  // (11-13) rightly stay at white behind its closed dimmer.
  const lightChannels = [0, 1, 9, 19, 20, 21, 22]
  const isDark = (p: Packet) => lightChannels.every((i) => p.data[i] === 0)
  expect(isDark(packets.at(-1) as Packet)).toBe(false)
  const beforePanic = packets.length
  const panicAt = performance.now()
  await page.evaluate(() => (window as unknown as CueWindow).cue.invoke('transport.panic'))
  await expect.poll(() => packets.slice(beforePanic).find(isDark)?.at, { timeout: 2_000 }).toBeDefined()
  const dark = packets.slice(beforePanic).find(isDark) as Packet
  expect(dark.at - panicAt).toBeLessThan(250)
  expect(packets.slice(beforePanic, packets.indexOf(dark)).length).toBeLessThanOrEqual(2) // no fade: the first frames after panic are dark
  await page.waitForTimeout(500)
  const after = packets.slice(packets.indexOf(dark))
  expect(after.length).toBeGreaterThan(15)
  expect(after.every(isDark)).toBe(true)
  expect([...(after.at(-1) as Packet).data.subarray(10, 13)]).toEqual([255, 255, 255])

  mkdirSync(join(root, 'artifacts'), { recursive: true })
  writeFileSync(
    join(root, 'artifacts/lighting-e2e.json'),
    JSON.stringify({ listenOn, universe, foreignPacketsIgnored: foreign, mediaWindowsReadyMs, idlePacketsPerSecond: idle.length, riseMs, intermediateSteps: intermediate.length, panicToDarkMs: dark.at - panicAt }, null, 2),
  )
})

// Review findings 1, 4, 11, 16 and 17 on the live path: the built app, real IPC, the real Setup
// dialog, a UDP listener for what actually leaves the computer. No light or dongle is involved:
// the Bluetooth fixture has no device and the USB output names an interface that does not exist.
test('blackout holds against Identify; Identify says what it did; Forget clears the saved light; a removed fixture is retired', async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cue-lighting-e2e-')))
  cpSync(join(root, 'examples'), dir, { recursive: true })
  const showPath = join(dir, 'demo.cueshow')
  const show = JSON.parse(readFileSync(showPath, 'utf8')) as {
    lighting: {
      outputs: Array<Record<string, unknown>>
      fixtures: Array<Record<string, unknown>>
    }
  }
  const output = show.lighting.outputs.find((o) => o['kind'] === 'artnet')
  if (!output) throw new Error('demo show has no Art-Net output')
  const universe = 1 + randomInt(32_767)
  const listenOn = await bindUnique(6454)
  Object.assign(output, { host: listenOn, enabled: true, universe, interfaceAddress: '127.0.0.1' })
  // A USB output locked to an interface that is not connected (finding 11): it must never open.
  show.lighting.outputs.push({ id: 'usb-e2e', name: 'USB', kind: 'enttec-pro', enabled: true, portPath: process.platform === 'win32' ? 'COM250' : '/dev/cue-e2e-missing', serialNumber: 'CUE-E2E-NONE' })
  // The Bluetooth fixture as an older show file has it: a saved name and no `deviceId` key.
  const key = show.lighting.fixtures.find((f) => f['id'] === 'fx-key')
  if (!key) throw new Error('demo show has no Bluetooth fixture')
  key['deviceName'] = 'NW-OLD-SHOW'
  delete key['deviceId']
  writeFileSync(showPath, JSON.stringify(show, null, 2))

  const packets: Packet[] = []
  socket?.on('message', (msg) => {
    if (msg.length < 18 || msg.toString('latin1', 0, 8) !== 'Art-Net\0' || msg[8] !== 0x00 || msg[9] !== 0x50) return
    if (((msg[14] as number) | ((msg[15] as number) << 8)) !== universe) return
    packets.push({ at: performance.now(), seq: msg[12] as number, portAddress: universe, data: msg.subarray(18) })
  })

  app = await electron.launch({
    args: isolatedLaunchArgs(join(dir, 'profile'), '--show', showPath),
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
  })
  const launched = app
  await expect.poll(() => launched.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const page = launched.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await page.waitForFunction(() => typeof (window as unknown as Partial<CueWindow>).cue?.invoke === 'function')
  await expect(page.getByTestId('show-name')).toBeVisible()
  await page.evaluate(() => {
    const w = window as unknown as CueWindow
    w.__ble = []
    w.__rosters = []
    w.cue.on('ble.command', (c) => w.__ble.push({ fixtureId: c.fixtureId, deviceName: c.deviceName, deviceId: c.deviceId, blackout: c.blackout, intensity: c.state.intensity }))
    w.cue.on('ble.fixtures', (r) => w.__rosters.push(r.fixtureIds))
    w.cue.on('lighting.frame', (f) => (w.__usbError = f.outputs['usb-e2e']?.error ?? null))
    return w.cue.invoke('lighting.subscribeFrames', { on: true })
  })
  const invoke = <C extends 'lighting.identify' | 'transport.setBlackout' | 'show.get' | 'show.save'>(channel: C, payload?: unknown) =>
    page.evaluate(([c, p]) => (window as unknown as { cue: { invoke(c: string, p?: unknown): Promise<unknown> } }).cue.invoke(c as string, p), [channel, payload] as const)
  const ch1 = () => packets.at(-1)?.data[0]
  await expect.poll(() => packets.length, { timeout: 10_000 }).toBeGreaterThan(5)
  expect(ch1()).toBe(0)

  // ---- finding 1: Identify, then Blackout. The flash stops and stays stopped for its whole 3 s.
  expect(await invoke('lighting.identify', { fixtureId: 'fx-front-l' })).toEqual({
    ok: true,
    message: 'Sent to output "Art-Net universe 0": flash at full for 3 s. Nothing confirms that the light received it.',
  })
  await expect.poll(ch1, { timeout: 2_000 }).toBe(255)
  const blackoutAt = performance.now()
  await invoke('transport.setBlackout', { on: true })
  await expect.poll(ch1, { timeout: 2_000 }).toBe(0)
  const firstDark = packets.findIndex((p) => p.at >= blackoutAt && p.data[0] === 0)
  expect((packets[firstDark] as Packet).at - blackoutAt).toBeLessThan(250)
  await page.waitForTimeout(3_300)
  const underBlackout = packets.slice(firstDark)
  expect(underBlackout.length).toBeGreaterThan(100)
  expect(underBlackout.filter((p) => p.data[0] !== 0)).toHaveLength(0)

  // ---- finding 1: Blackout, then Identify, from the Setup dialog. Refused with the reason; still dark.
  await page.getByTestId('open-setup').click()
  await page.getByTestId('setup-tab-fixtures').click()
  const front = page.locator('[data-testid="fixture"][data-fixture-id="fx-front-l"]')
  const afterRefusal = packets.length
  await front.getByTestId('identify').click()
  await expect(front.getByTestId('identify-result')).toHaveText('Identify not sent: Blackout is on, so nothing is flashed. Switch Blackout off to identify a light.')
  await page.waitForTimeout(700)
  expect(packets.slice(afterRefusal).length).toBeGreaterThan(15)
  expect(packets.slice(afterRefusal).filter((p) => p.data[0] !== 0)).toHaveLength(0)
  // The Bluetooth bridge was told about the blackout, with the saved light as the old file has it.
  expect(await page.evaluate(() => (window as unknown as CueWindow).__ble.at(-1))).toEqual({ fixtureId: 'fx-key', deviceName: 'NW-OLD-SHOW', deviceId: null, blackout: true, intensity: 0 })
  await invoke('transport.setBlackout', { on: false })
  await expect.poll(() => page.evaluate(() => (window as unknown as CueWindow).__ble.at(-1)?.blackout)).toBe(false)

  // ---- finding 17: Identify reports what it knows. A Bluetooth light without a connection:
  const ble = page.locator('[data-testid="fixture"][data-fixture-id="fx-key"]')
  await ble.getByTestId('identify').click()
  await expect(ble.getByTestId('identify-result')).toHaveText('Identify not sent: This Bluetooth light is not connected, so it cannot flash.')
  // ...and a DMX fixture on an output that is switched off: nothing leaves the computer.
  // The enumeration on opening Setup finishes after the operator's newer Refresh.
  await launched.evaluate(({ ipcMain }) => {
    let first = true
    ipcMain.removeHandler('system.serialPorts')
    ipcMain.handle('system.serialPorts', async () => {
      if (first) {
        first = false
        await new Promise<void>((resolve) => ipcMain.once('test.finishInitialPortScan', () => resolve()))
        return []
      }
      return ['port-a', 'port-b'].map((path) => ({
        path, label: path, serialNumber: 'CLONE', manufacturer: null, vendorId: null, productId: null,
      }))
    })
  })
  await page.getByTestId('setup-tab-outputs').click()
  await page.getByTestId('output-enabled').first().uncheck()
  await expect(page.getByTestId('output-health').first()).toHaveText('Off: nothing is sent')
  // ---- finding 11: the USB output saved with a serial number that is not connected never opens.
  await expect.poll(() => page.evaluate(() => (window as unknown as CueWindow).__usbError), { timeout: 10_000 }).toBe('The USB interface saved for this output (serial number CUE-E2E-NONE) is not connected.')
  await expect(page.getByTestId('port-identity')).toContainText('Locked to the interface with serial number CUE-E2E-NONE')
  // Two identical serials cannot identify a physical unit. Test operator-selected path mode with sending off.
  await page.getByTestId('output-enabled').last().uncheck()
  const chooser = page.getByTestId('port-chooser')
  await chooser.getByRole('button', { name: 'Refresh' }).click()
  await chooser.locator('select').selectOption('port-b')
  expect(await launched.evaluate(({ ipcMain }) => ipcMain.emit('test.finishInitialPortScan'))).toBe(true)
  await chooser.getByRole('checkbox', { name: /Use this port by name only/ }).check()
  await chooser.getByTestId('port-confirm').click()
  await expect(page.getByTestId('port-identity')).toContainText('Saved by port name only')
  await page.getByTestId('setup-tab-fixtures').click()
  await page.getByTestId('setup-tab-outputs').click()
  const byName = chooser.getByRole('checkbox', { name: /Use this port by name only/ })
  await expect(byName).toBeChecked()
  await expect(chooser.getByTestId('port-confirm')).toBeDisabled()
  await chooser.locator('select').selectOption('port-a')
  await expect(byName).not.toBeChecked()
  await chooser.locator('select').selectOption('port-b')
  await expect(byName).toBeChecked()
  await page.screenshot({ path: join(root, 'artifacts', 'usb-path-selection.png') })

  await page.getByTestId('setup-tab-fixtures').click()
  const whileOff = packets.length
  await front.getByTestId('identify').click()
  await expect(front.getByTestId('identify-result')).toHaveText('Identify not sent: Output "Art-Net universe 0" is switched off, so nothing is sent. Switch Sending on to identify this light.')
  await page.waitForTimeout(400)
  expect(packets.length).toBe(whileOff)

  // ---- finding 16: Forget clears the saved light in the show, and it stays cleared in the saved file.
  await expect(ble.getByTestId('ble-panel')).toBeVisible()
  if (await page.evaluate(() => 'bluetooth' in navigator)) {
    await expect(ble.getByTestId('ble-panel')).toContainText('only the name "NW-OLD-SHOW" is saved')
    await ble.getByTestId('ble-forget').click()
    await expect(ble.getByTestId('ble-forget')).toHaveCount(0)
    await expect(ble.getByTestId('ble-panel')).toContainText('None chosen')
    type Got = { show: { lighting: { fixtures: Array<{ id: string; deviceName?: string | null; deviceId?: string | null }> } } }
    await expect.poll(async () => ((await invoke('show.get')) as Got).show.lighting.fixtures.find((f) => f.id === 'fx-key')).toMatchObject({ deviceName: null, deviceId: null })
    await expect.poll(() => page.evaluate(() => (window as unknown as CueWindow).__ble.at(-1)?.deviceName)).toBeNull()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('setup')).toHaveCount(0)
    expect(await invoke('show.save')).toMatchObject({ ok: true })
    const savedKey = (JSON.parse(readFileSync(showPath, 'utf8')) as typeof show).lighting.fixtures.find((f) => f['id'] === 'fx-key')
    expect(savedKey).toMatchObject({ deviceName: null, deviceId: null })
    await page.getByTestId('open-setup').click()
    await page.getByTestId('setup-tab-fixtures').click()
  } else {
    // No Web Bluetooth in this window at all (the panel only explains that): nothing to press.
    await expect(ble.getByTestId('ble-availability')).toBeVisible()
  }

  // ---- finding 4: removing the fixture tells the bridge to retire its light.
  await ble.getByRole('button', { name: 'Remove Key light (Bluetooth)' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as CueWindow).__rosters.at(-1))).toEqual([])
  // Saved, so that closing the app asks nothing.
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('setup')).toHaveCount(0)
  expect(await invoke('show.save')).toMatchObject({ ok: true })
  expect((JSON.parse(readFileSync(showPath, 'utf8')) as typeof show).lighting.fixtures.some((f) => f['id'] === 'fx-key')).toBe(false)
})
