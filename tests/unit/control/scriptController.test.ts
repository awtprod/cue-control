import { expect, it, vi } from 'vitest'
import { Controller } from '../../../src/renderer/control/state/controller'
import { createShow } from '../../../src/shared/defaults'
import type { CueApi, ShowState } from '../../../src/shared/ipc'
import type { ScriptLoadResult } from '../../../src/shared/script'

it.each(['chosen file', 'unreadable file', 'picker failure'])('ignores a previous show’s script picker result (%s)', async (outcome) => {
  const original: ShowState = { show: createShow('Original'), filePath: '/shows/original.cueshow', dirty: false, problems: [] }
  const current: ScriptLoadResult = {
    ok: true,
    path: 'current.txt',
    name: 'current.txt',
    content: { format: 'text', text: 'The reopened script' },
  }
  let resolvePick!: (result: ScriptLoadResult) => void
  let rejectPick!: (error: Error) => void
  const picked = new Promise<ScriptLoadResult>((resolve, reject) => {
    resolvePick = resolve
    rejectPick = reject
  })
  const invoke = vi.fn((channel: string) => {
    if (channel === 'script.pick') return picked
    if (channel === 'script.load') return Promise.resolve(current)
    if (channel === 'show.replace') return Promise.resolve({ ok: true })
    return Promise.resolve(undefined)
  })
  const controller = new Controller({ invoke } as unknown as CueApi, original)
  const disconnect = controller.scripts.connect()
  try {
    const picking = controller.scripts.pick()
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('script.pick'))

    // A saved copy keeps the original show's ID.
    controller.session.onShowChanged({
      ...original,
      show: { ...original.show, script: { path: current.path } },
      filePath: '/copies/reopened.cueshow',
      cause: 'open',
    })
    await vi.waitFor(() => expect(controller.scripts.store.get().doc).toEqual({ ...current, status: 'ready' }))

    const obsolete = { path: 'obsolete.txt', name: 'obsolete.txt' }
    if (outcome === 'picker failure') rejectPick(new Error('Picker failed'))
    else if (outcome === 'unreadable file') resolvePick({ ...obsolete, ok: false, error: 'File could not be read' })
    else resolvePick({ ...obsolete, ok: true, content: { format: 'text', text: 'An obsolete script' } })
    await picking

    expect(controller.session.show.script?.path).toBe(current.path)
    expect(controller.scripts.store.get().doc).toEqual({ ...current, status: 'ready' })
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['script.pick', 'script.load'])
    expect(controller.ui.get().toasts).toEqual([])
  } finally {
    disconnect()
  }
})
