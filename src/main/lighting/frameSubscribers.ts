// Windows that asked for `lighting.frame` (lighting.subscribeFrames { on: true }). A subscription
// ends when the window asks, navigates or reloads (the new page must subscribe again), its
// renderer dies, or it is destroyed.

import type { WebContents } from 'electron'

interface Subscription {
  contents: WebContents
  detach(): void
}

export class FrameSubscribers {
  private readonly subs = new Map<number, Subscription>()

  set(contents: WebContents, on: boolean): void {
    if (!on) {
      this.remove(contents.id)
      return
    }
    if (this.subs.has(contents.id) || contents.isDestroyed()) return
    const id = contents.id
    const end = () => this.remove(id)
    const onNavigate = (details: { isMainFrame?: boolean; isSameDocument?: boolean }, _url?: string, isInPlace?: boolean, isMainFrame?: boolean) => {
      const main = details.isMainFrame ?? isMainFrame ?? false
      const sameDocument = details.isSameDocument ?? isInPlace ?? false
      if (main && !sameDocument) end()
    }
    contents.once('destroyed', end)
    contents.once('render-process-gone', end)
    contents.on('did-start-navigation', onNavigate)
    this.subs.set(id, {
      contents,
      detach: () => {
        if (contents.isDestroyed()) return
        contents.off('destroyed', end)
        contents.off('render-process-gone', end)
        contents.off('did-start-navigation', onNavigate)
      },
    })
  }

  get size(): number {
    return this.subs.size
  }

  forEach(fn: (contents: WebContents) => void): void {
    for (const [id, s] of this.subs) {
      if (s.contents.isDestroyed()) this.subs.delete(id)
      else fn(s.contents)
    }
  }

  clear(): void {
    for (const id of [...this.subs.keys()]) this.remove(id)
  }

  private remove(id: number): void {
    const s = this.subs.get(id)
    if (!s) return
    this.subs.delete(id)
    s.detach()
  }
}
