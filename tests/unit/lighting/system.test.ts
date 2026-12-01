import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BleCommandSender, bleStateKey } from '../../../src/main/lighting/bleCommands'
import { CID_FILE, loadOrCreateCid } from '../../../src/main/lighting/cid'
import { describePort, listSerialPorts } from '../../../src/main/lighting/serialPorts'
import type { BleCommand } from '../../../src/shared/ipc'
import { showWith, testLogger } from './helpers'

describe('serial port list', () => {
  it('labels every port with ids and a readable name, without filtering by vendor', async () => {
    const ports = await listSerialPorts(() =>
      Promise.resolve([
        { path: '/dev/ttyS0' },
        { path: '/dev/ttyACM0', manufacturer: 'Espressif', vendorId: '303A', productId: '1001', serialNumber: 'AB:CD' },
        { path: '/dev/ttyUSB0', manufacturer: 'FTDI', vendorId: '0403', productId: '6001', serialNumber: 'EN123' },
        { path: 'COM7', manufacturer: 'wch.cn', vendorId: '1a86', productId: '7523' },
      ]),
    )
    expect(ports.map((p) => p.path)).toEqual(['/dev/ttyACM0', '/dev/ttyUSB0', 'COM7', '/dev/ttyS0'])
    expect(ports[0]).toEqual({
      path: '/dev/ttyACM0',
      manufacturer: 'Espressif',
      serialNumber: 'AB:CD',
      vendorId: '303a',
      productId: '1001',
      label: 'Espressif USB JTAG/serial (ESP32-S3/C3) (303A:1001) - ttyACM0',
    })
    expect(ports[1]?.label).toBe('FTDI FT232R (Enttec DMX USB Pro and clones) (0403:6001) - ttyUSB0')
    expect(ports[2]?.label).toBe('wch.cn (1A86:7523) - COM7')
    expect(ports[3]).toMatchObject({ vendorId: null, productId: null, manufacturer: null, label: 'Serial port - ttyS0' })
  })

  it('uses the vendor name when the OS gives no manufacturer, and normalises short ids', () => {
    expect(describePort({ path: '/dev/cu.usbmodem1', vendorId: '0x303a', productId: '4001' }).label).toBe('Espressif (303A:4001) - cu.usbmodem1')
    expect(describePort({ path: 'COM3', vendorId: '403', productId: '6001' }).vendorId).toBe('0403')
  })

  it('a hanging list is bounded', async () => {
    await expect(listSerialPorts(() => new Promise(() => undefined), 20)).rejects.toThrow(/longer than 20 ms/)
  })
})

describe('sACN CID', () => {
  let dir = ''
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = ''
  })

  it('is created once per install and read back unchanged', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cue-cid-'))
    const first = await loadOrCreateCid(dir, testLogger())
    expect(first.length).toBe(16)
    const text = await readFile(join(dir, CID_FILE), 'utf8')
    expect(text.trim()).toMatch(/^[0-9a-f-]{36}$/)
    const second = await loadOrCreateCid(dir, testLogger())
    expect([...second]).toEqual([...first])
  })

  it('replaces a corrupt file', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cue-cid-'))
    await writeFile(join(dir, CID_FILE), 'garbage')
    const log = testLogger()
    const cid = await loadOrCreateCid(dir, log)
    expect(cid.length).toBe(16)
    expect(log.lines.some((l) => l.level === 'warn')).toBe(true)
    expect([...(await loadOrCreateCid(dir, testLogger()))]).toEqual([...cid])
  })
})

describe('BleCommandSender', () => {
  const show = showWith({ fixtures: [{ id: 'k', name: 'k', kind: 'ble', driver: 'neewer', deviceName: 'NW-CB60', deviceId: null, variant: 'CB60 RGB' }] })
  const s = (intensity: number) => ({ intensity, r: 1, g: 1, b: 1, cctK: null })

  it('drops repeats that look the same on the light, resends after the light connects or the window reloads', () => {
    const sent: BleCommand[] = []
    const sender = new BleCommandSender((c) => {
      sent.push(c)
      return true
    })
    sender.update(show, new Map([['k', s(0.5)]]))
    sender.update(show, new Map([['k', s(0.501)]])) // below a light's 1 % step
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ fixtureId: 'k', deviceName: 'NW-CB60', variant: 'CB60 RGB' })
    sender.report('k', 'connecting', null)
    sender.update(show, new Map([['k', s(0.5)]]))
    expect(sent).toHaveLength(1)
    sender.report('k', 'connected', null)
    sender.update(show, new Map([['k', s(0.5)]]))
    expect(sent).toHaveLength(2)
    expect(sender.connections()).toEqual({ k: { connection: 'connected', message: null } })
    sender.resetAll()
    sender.update(show, new Map([['k', s(0.5)]]))
    expect(sent).toHaveLength(3)
    expect(sender.connections()).toEqual({})
  })

  it('a fixture missing from the frame is sent dark; undelivered commands are retried', () => {
    let deliver = false
    const sent: BleCommand[] = []
    const sender = new BleCommandSender((c) => {
      if (deliver) sent.push(c)
      return deliver
    })
    sender.update(show, new Map())
    deliver = true
    sender.update(show, new Map())
    expect(sent).toHaveLength(1)
    expect(sent[0]?.state.intensity).toBe(0)
  })

  it('tells the bridge which Bluetooth fixtures the show has, again after a show change or a window reload (review finding 4)', () => {
    const rosters: string[][] = []
    let deliver = false
    const sender = new BleCommandSender(
      () => true,
      (r) => {
        if (deliver) rosters.push(r.fixtureIds)
        return deliver
      },
    )
    sender.update(show, new Map()) // no control window yet
    deliver = true
    sender.update(show, new Map())
    sender.update(show, new Map())
    expect(rosters).toEqual([['k']]) // sent once it could be delivered, not every frame
    // Another show: its own Bluetooth fixture, and the old one became a DMX fixture with the same id.
    const next = showWith({
      outputs: [{ id: 'a', name: 'a', kind: 'artnet', enabled: false, host: '127.0.0.1', universe: 0, interfaceAddress: null }],
      fixtures: [
        { id: 'k', name: 'k', kind: 'dmx', outputId: 'a', address: 1, profileId: 'dimmer' },
        { id: 'n', name: 'n', kind: 'ble', driver: 'neewer', deviceName: null, deviceId: null, variant: null },
      ],
    })
    sender.update(next, new Map())
    expect(rosters.at(-1)).toEqual(['n'])
    sender.update(showWith({ fixtures: [] }), new Map())
    expect(rosters.at(-1)).toEqual([])
    sender.resetAll() // the control window reloaded: its bridge knows nothing
    sender.update(showWith({ fixtures: [] }), new Map())
    expect(rosters).toHaveLength(4)
  })

  it('a change of the saved unit or of blackout is a new command even when the look is the same', () => {
    const sent: BleCommand[] = []
    const sender = new BleCommandSender((c) => {
      sent.push(c)
      return true
    })
    const withUnit = (deviceName: string | null, deviceId: string | null) =>
      showWith({ fixtures: [{ id: 'k', name: 'k', kind: 'ble', driver: 'neewer', deviceName, deviceId, variant: null }] })
    const look = new Map([['k', s(0.5)]])
    sender.update(withUnit('NW-660', 'AA:01'), look)
    sender.update(withUnit('NW-660', 'AA:01'), look)
    expect(sent).toHaveLength(1)
    sender.update(withUnit('NW-660', 'AA:02'), look) // same name, another unit
    expect(sent.at(-1)).toMatchObject({ deviceName: 'NW-660', deviceId: 'AA:02', blackout: false })
    sender.update(withUnit('NW-660', 'AA:02'), look, true)
    expect(sent.at(-1)).toMatchObject({ blackout: true })
    sender.update(withUnit(null, null), look, true) // Forget
    expect(sent.at(-1)).toMatchObject({ deviceName: null, deviceId: null })
    expect(sent).toHaveLength(4)
    expect(sender.connection('k')).toBeNull()
    sender.report('k', 'connected', null)
    expect(sender.connection('k')).toBe('connected')
  })

  it('keys on brightness steps, colour temperature and colour', () => {
    expect(bleStateKey({ intensity: 0.5, r: 1, g: 1, b: 1, cctK: null })).not.toBe(bleStateKey({ intensity: 0.51, r: 1, g: 1, b: 1, cctK: null }))
    expect(bleStateKey({ intensity: 1, r: 1, g: 1, b: 1, cctK: 3200 })).not.toBe(bleStateKey({ intensity: 1, r: 1, g: 1, b: 1, cctK: 3300 }))
    expect(bleStateKey({ intensity: 1, r: 1, g: 0, b: 0, cctK: null })).not.toBe(bleStateKey({ intensity: 1, r: 0, g: 1, b: 0, cctK: null }))
  })
})
