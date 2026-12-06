// MIDI cues end to end (DESIGN.md 4.7): the engine's messages travel main -> the hidden audio
// window -> Web MIDI. No MIDI hardware is needed: the audio page's `navigator.requestMIDIAccess` is
// replaced with a fake whose output ports record every message, then the host is asked to look
// for ports again (Setup's Refresh), which picks the fake up.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { EngineStatus } from '../../src/shared/engine'
import type { CueApi, MidiStatus } from '../../src/shared/ipc'

declare global {
  interface Window {
    readonly cue: CueApi
    __midiSent?: number[][]
    __midiOptions?: unknown
    /** Fake ports: pull one out (statechange), put it back. */
    __midiPlug?: (name: string, connected: boolean) => void
  }
}

const root = join(__dirname, '../..')
const PORT = 'Cue Test Port'
let app: ElectronApplication | undefined
let tmp: string | undefined

test.afterEach(async () => {
  const a = app
  app = undefined
  if (a) {
    let proc: ReturnType<ElectronApplication['process']> | null
    try {
      proc = a.process()
    } catch {
      proc = null // the app already closed itself
    }
    const control = a.windows().find((w) => !w.isClosed() && w.url().includes('/renderer/control/'))
    await control?.evaluate(() => window.cue.invoke('transport.panic')).catch(() => undefined)
    const closed = a.close()
    const done = await Promise.race([closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))])
    if (!done && proc !== null && proc.exitCode === null) {
      if (process.platform === 'win32' && proc.pid !== undefined) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
      else proc.kill('SIGKILL')
      closed.catch(() => undefined)
    }
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  tmp = undefined
})

const timing = { preWaitMs: 0, fadeInMs: 0, fadeInCurve: 'linear', fadeOutMs: 0, fadeOutCurve: 'linear', durationMs: null }
const note = (channel: number, n: number) => ({ kind: 'note', channel, note: n, velocity: 127 })
function midiCue(id: string, message: unknown, extra: Record<string, unknown> = {}) {
  return { id, number: id, name: id, type: 'midi', start: { trigger: 'go' }, timing, release: { on: 'replaced' }, message, offAtEnd: true, outputName: null, ...extra }
}

function writeShow(): string {
  tmp = mkdtempSync(join(tmpdir(), 'cue-midi-e2e-'))
  const show = {
    version: 1,
    id: 'midi-e2e',
    name: 'MIDI e2e',
    settings: { midiOutputName: PORT },
    videoOutputs: [],
    scenes: [
      {
        id: 'scene-1',
        name: 'One',
        cues: [
          midiCue('m-red', note(1, 10)),
          midiCue('m-blue', note(1, 11)),
          midiCue('m-cc', { kind: 'control-change', channel: 2, controller: 7, value: 100 }),
          midiCue('m-held', note(3, 20), { release: { on: 'none' } }),
        ],
      },
    ],
  }
  const file = join(tmp, 'midi.cueshow')
  writeFileSync(file, JSON.stringify(show, null, 2))
  return file
}

async function launch(): Promise<{ control: Page; audio: Page }> {
  const show = writeShow()
  app = await electron.launch({
    args: [join(root, 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${join(tmp as string, 'profile')}`, '--show', show],
    cwd: root,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
  })
  const a = app
  await expect.poll(() => a.windows().some((w) => w.url().includes('/renderer/control/')), { timeout: 15_000 }).toBe(true)
  const control = a.windows().find((w) => w.url().includes('/renderer/control/')) as Page
  await expect(control.getByTestId('show-name')).toBeVisible()
  await expect.poll(() => a.windows().filter((w) => !w.isClosed() && w.url().includes('/renderer/audio/')).length, { timeout: 15_000 }).toBeGreaterThan(0)
  const audio = a.windows().filter((w) => !w.isClosed() && w.url().includes('/renderer/audio/')).at(-1) as Page
  await audio.waitForFunction(() => document.readyState === 'complete')
  return { control, audio }
}

/** Replace Web MIDI in the audio page with output ports that record what they are sent. */
async function fakeMidi(audio: Page, names: string[]): Promise<void> {
  await audio.evaluate((portNames) => {
    const sent: number[][] = []
    const outputs = new Map<string, unknown>()
    portNames.forEach((name, i) => {
      const port = {
        id: `fake-${i}`,
        name,
        manufacturer: 'e2e',
        type: 'output',
        state: 'connected',
        connection: 'closed',
        send(bytes: number[]) {
          if (this.state !== 'connected') throw new DOMException('Port is disconnected', 'InvalidStateError')
          sent.push([...bytes])
          // Also on the console: a quit's last messages are read from there after the page is gone.
          console.log(`MIDI-SENT ${name} ${[...bytes].join(',')}`)
        },
        open() {
          this.connection = 'open'
          return Promise.resolve(this)
        },
      }
      outputs.set(port.id, port)
    })
    const listeners = new Set<(e: Event) => void>()
    const access = {
      inputs: new Map(),
      outputs,
      sysexEnabled: false,
      addEventListener: (_type: string, l: (e: Event) => void) => listeners.add(l),
      removeEventListener: (_type: string, l: (e: Event) => void) => listeners.delete(l),
    }
    window.__midiPlug = (name, connected) => {
      for (const p of outputs.values() as Iterable<{ name: string; state: string }>) if (p.name === name) p.state = connected ? 'connected' : 'disconnected'
      for (const l of listeners) l(new Event('statechange'))
    }
    Object.defineProperty(navigator, 'requestMIDIAccess', {
      configurable: true,
      value: (options: unknown) => {
        window.__midiOptions = options
        return Promise.resolve(access)
      },
    })
    window.__midiSent = sent
  }, names)
}

const sent = (audio: Page) => audio.evaluate(() => window.__midiSent ?? [])
const status = (control: Page): Promise<EngineStatus> => control.evaluate(() => window.cue.invoke('transport.status'))
const midiStatus = (control: Page): Promise<MidiStatus> => control.evaluate(() => window.cue.invoke('midi.status'))

/** Launch, fake the ports, and have the app pick them up through Setup's Refresh. */
async function launchWithFakePorts(): Promise<{ control: Page; audio: Page }> {
  const { control, audio } = await launch()
  await expect.poll(async () => (await midiStatus(control)).host, { timeout: 15_000 }).not.toBe('starting')
  await fakeMidi(audio, [PORT, 'Other Port'])
  await control.getByTestId('open-setup').click()
  await control.getByTestId('setup-tab-show').click()
  await control.getByTestId('midi-refresh').click()
  await expect(control.getByTestId('midi-setting-status')).toHaveAttribute('data-state', 'connected')
  await expect(control.getByTestId('midi-output').locator('option')).toHaveText(['None', PORT, 'Other Port'])
  await control.keyboard.press('Escape')
  await expect(control.getByTestId('setup')).toHaveCount(0)
  expect(await audio.evaluate(() => window.__midiOptions)).toEqual({ sysex: false })
  return { control, audio }
}

test('GO sends the cue\'s bytes; a replacing cue sends off before on; Panic turns notes off', async () => {
  const { control, audio } = await launchWithFakePorts()
  await expect(control.getByTestId('midi-indicator')).toHaveAttribute('data-state', 'connected')

  await control.evaluate(() => window.cue.invoke('transport.go'))
  await expect.poll(() => sent(audio)).toEqual([[0x90, 10, 127]])
  expect((await status(control)).instances.map((i) => i.cueId)).toEqual(['m-red'])

  await new Promise((r) => setTimeout(r, 400)) // past the GO debounce
  await control.evaluate(() => window.cue.invoke('transport.go'))
  await expect.poll(() => sent(audio)).toEqual([
    [0x90, 10, 127],
    [0x90, 10, 0], // the replaced note's off goes out first
    [0x90, 11, 127],
  ])
  expect((await status(control)).instances.map((i) => i.cueId)).toEqual(['m-blue'])

  await control.evaluate(() => window.cue.invoke('transport.fire', { cueId: 'm-held' }))
  await expect.poll(async () => (await sent(audio)).length).toBe(4)
  await control.evaluate(() => window.cue.invoke('transport.panic'))
  await expect.poll(async () => (await sent(audio)).slice(3)).toEqual([
    [0x92, 20, 127],
    [0x90, 11, 0],
    [0x92, 20, 0],
  ])
  expect((await status(control)).instances).toEqual([])

  // A control change is one message and finishes at once.
  await control.evaluate(() => window.cue.invoke('transport.fire', { cueId: 'm-cc' }))
  await expect.poll(async () => (await sent(audio)).at(-1)).toEqual([0xb1, 7, 100])
  expect((await status(control)).instances).toEqual([])
})

test('the Inspector\'s Send and Send off send the message without firing the cue', async () => {
  const { control, audio } = await launchWithFakePorts()
  await control.locator('[data-testid="cue-row"][data-cue-id="m-cc"]').click()
  await expect(control.getByTestId('inspector')).toHaveAttribute('data-cue-id', 'm-cc')
  await expect(control.getByTestId('midi-cue-status')).toHaveAttribute('data-state', 'connected')
  await expect(control.getByTestId('midi-send-off')).toHaveCount(0) // only a note has an off
  await control.getByTestId('midi-send').click()
  await expect.poll(() => sent(audio)).toEqual([[0xb1, 7, 100]])
  await expect(control.getByTestId('midi-test-result')).toContainText(`Sent CC 7 = 100 ch 2 to "${PORT}"`)

  await control.locator('[data-testid="cue-row"][data-cue-id="m-red"]').click()
  await control.getByTestId('midi-send').click()
  await control.getByTestId('midi-send-off').click()
  await expect.poll(() => sent(audio)).toEqual([
    [0xb1, 7, 100],
    [0x90, 10, 127],
    [0x90, 10, 0],
  ])
  // Nothing was fired.
  expect((await status(control)).instances).toEqual([])
  expect((await status(control)).playhead?.cueId).toBe('m-red')

  // A port that is not connected is refused with a message, and nothing is sent.
  await control.getByTestId('midi-cue-output').selectOption('Other Port')
  await audio.evaluate(() => window.__midiPlug?.('Other Port', false))
  await expect(control.getByTestId('midi-cue-status')).toHaveAttribute('data-state', 'missing')
  await expect(control.getByTestId('inspector-problems')).toContainText('MIDI output "Other Port" is not connected.')
  await control.getByTestId('midi-send').click()
  await expect(control.getByTestId('midi-test-result')).toHaveText('MIDI output "Other Port" is not connected.')
  expect(await sent(audio)).toHaveLength(3)
  await control.evaluate(() => window.cue.invoke('show.save')) // closes without the unsaved-changes question
})

test('quitting turns off a note that is still on', async () => {
  const { control, audio } = await launchWithFakePorts()
  const lines: string[] = []
  audio.on('console', (m) => lines.push(m.text()))
  await control.locator('[data-testid="cue-row"][data-cue-id="m-blue"]').click()
  await control.getByTestId('midi-send').click()
  await expect.poll(() => sent(audio)).toEqual([[0x90, 11, 127]])
  const a = app as ElectronApplication
  app = undefined
  await a.close()
  expect(lines).toContain(`MIDI-SENT ${PORT} 144,11,0`)
})

/** A real (unfaked) Web MIDI request in `page`: how it settled. */
function realMidiRequest(page: Page) {
  return page.evaluate(() =>
    navigator.requestMIDIAccess({ sysex: false }).then(
      (access) => ({ ok: true as const, sysexEnabled: access.sysexEnabled, name: '', message: '' }),
      (err: unknown) => ({ ok: false as const, sysexEnabled: null, name: err instanceof Error ? err.name : String(err), message: err instanceof Error ? err.message : '' }),
    ),
  )
}

test('a real Web MIDI request without SysEx passes the permission policy in the audio window', async () => {
  const { control, audio } = await launch()
  // No fake here. With no MIDI ports (CI), the platform may still refuse with InvalidStateError
  // ("Platform dependent initialization failed"): that is past the permission check, which is what
  // this proves. A permission refusal is NotAllowedError ("Permission to use Web MIDI API was not granted").
  const result = await realMidiRequest(audio)
  test.info().annotations.push({ type: 'web-midi', description: JSON.stringify(result) })
  expect(result.name).not.toBe('NotAllowedError')
  expect(result.message).not.toMatch(/not granted/i)
  if (result.ok) expect(result.sysexEnabled).toBe(false)
  // The host's own request at start went the same way.
  await expect.poll(async () => (await midiStatus(control)).host, { timeout: 15_000 }).not.toBe('starting')
  expect((await midiStatus(control)).error ?? '').not.toMatch(/not granted/i)
})

test('only the audio window may use Web MIDI: the control window is refused', async () => {
  const { control } = await launch()
  const result = await realMidiRequest(control)
  expect(result.ok).toBe(false)
  expect(result.name).toBe('NotAllowedError')
  expect(await control.evaluate(async () => (await navigator.permissions.query({ name: 'midi' })).state)).not.toBe('granted')
})

test('a MIDI cue is added from the toolbar and with Ctrl+4, and edited in the Inspector', async () => {
  const { control } = await launch()
  await control.locator('[data-testid="cue-row"][data-cue-id="m-held"]').click()
  await control.getByTestId('add-midi').click()
  await expect(control.getByTestId('cue-row')).toHaveCount(5)
  await expect(control.getByTestId('midi-section')).toBeVisible()
  await expect(control.getByTestId('release-kind')).toHaveValue('replaced')
  await expect(control.getByTestId('timing-fadein')).toHaveCount(0) // MIDI has no fades
  await control.getByTestId('midi-note').fill('36')
  await control.getByTestId('midi-note').press('Enter')
  await control.getByTestId('midi-channel').fill('20')
  await control.getByTestId('midi-channel').press('Enter')
  await expect
    .poll(async () => {
      const show = (await control.evaluate(() => window.cue.invoke('show.get'))).show
      const added = show.scenes[0]?.cues[4]
      return added?.type === 'midi' ? added.message : null
    })
    .toEqual({ kind: 'note', channel: 16, note: 36, velocity: 127 })
  await control.getByTestId('midi-kind').selectOption('control-change')
  await expect(control.getByTestId('midi-controller')).toBeVisible()
  await expect(control.getByTestId('midi-off-at-end')).toHaveCount(0)

  await control.locator('[data-testid="cue-row"][data-cue-id="m-red"]').click()
  await control.keyboard.press('Control+4')
  await expect(control.getByTestId('cue-row')).toHaveCount(6)
  await expect(control.locator('[data-testid="cue-row"]').nth(1).locator('.ti-midi')).toHaveCount(1)
  await control.evaluate(() => window.cue.invoke('show.save')) // closes without the unsaved-changes question
})

test('a note-off whose port was unplugged is kept, shown, and sent when the port is back', async () => {
  const { control, audio } = await launchWithFakePorts()
  await control.evaluate(() => window.cue.invoke('transport.fire', { cueId: 'm-held' }))
  await expect.poll(() => sent(audio)).toEqual([[0x92, 20, 127]])
  await audio.evaluate(() => window.__midiPlug?.('Cue Test Port', false))
  await expect(control.getByTestId('midi-indicator')).toHaveAttribute('data-state', 'missing')
  await control.evaluate(() => window.cue.invoke('transport.stopAll'))
  // The operator sees it: in the running cues' errors and on the MIDI badge.
  await expect
    .poll(async () => (await status(control)).errors.map((e) => `${e.cueId}: ${e.message}`))
    .toEqual([`m-held: MIDI output "${PORT}" is not connected: its note-off is kept and will be sent as soon as the port is back.`])
  await expect(control.getByTestId('midi-indicator')).toHaveAttribute('title', `MIDI output: Not connected: ${PORT} (1 note-off will be sent when it is back)`)
  expect(await sent(audio)).toEqual([[0x92, 20, 127]])
  await audio.evaluate(() => window.__midiPlug?.('Cue Test Port', true))
  await expect.poll(() => sent(audio)).toEqual([
    [0x92, 20, 127],
    [0x92, 20, 0],
  ])
  await expect(control.getByTestId('midi-indicator')).toHaveAttribute('data-state', 'connected')
})

test('a cue whose port is not connected shows the failure, like a missing media file', async () => {
  const { control, audio } = await launchWithFakePorts()
  await audio.evaluate(() => window.__midiPlug?.('Cue Test Port', false))
  await expect.poll(async () => (await midiStatus(control)).outputs).toEqual(['Other Port'])
  await control.evaluate(() => window.cue.invoke('transport.go'))
  await expect
    .poll(async () => (await status(control)).errors.map((e) => `${e.cueId}: ${e.message}`))
    .toEqual([`m-red: MIDI output "${PORT}" is not connected: the message was not sent.`])
  // The cue failed and finished, so it does not look live.
  expect((await status(control)).instances).toEqual([])
  expect(await sent(audio)).toEqual([])
})

