// Global keyboard shortcuts. Space = GO, Esc = fade all out, Shift+Esc = panic cut, always
// (except Space and Esc while typing in a field or inside a modal dialog; Shift+Esc works everywhere).

import type { Controller } from './state/controller'

const mod = typeof window !== 'undefined' && window.cue?.platform === 'darwin' ? '⌘' : 'Ctrl+'

export const SHORTCUTS: ReadonlyArray<[string, string]> = [
  ['Space', 'GO: fire the standby step'],
  ['Esc', 'Fade all out (in a field with a change: cancels the change first)'],
  ['Shift+Esc', 'Panic cut: stop everything now and black out'],
  ['↑ ↓  Home End', 'Move through the cue list (Shift extends the selection)'],
  ['Enter', 'Set standby on the highlighted cue'],
  [`${mod}Enter`, 'Fire the highlighted cue alone'],
  [`${mod}1  ${mod}2  ${mod}3`, 'Add an audio, video or light cue'],
  [`${mod}Shift+N`, 'Add a scene'],
  [`${mod}D`, 'Duplicate the selected cues'],
  [`${mod}C  ${mod}X  ${mod}V`, 'Copy, cut, paste cues'],
  [`${mod}E`, 'Turn the selected cues off or on'],
  ['Delete', 'Delete the selected cues'],
  [`${mod}A`, 'Select every cue in the scene'],
  [`${mod}Z  ${mod}Shift+Z`, 'Undo, redo'],
  [`${mod}S  ${mod}Shift+S`, 'Save, save as'],
  [`${mod}O  ${mod}N`, 'Open a show, new show'],
  [`${mod}Shift+L`, 'Switch between Edit and Show mode'],
  ['?', 'This list'],
]

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color', 'file'])

export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(target.type)
  return false
}

function modalOpen(): boolean {
  return document.querySelector('dialog.modal[open]') !== null
}

export function handleShortcut(c: Controller, e: KeyboardEvent): void {
  const typing = isTyping(e.target)
  const modKey = e.metaKey || e.ctrlKey
  const key = e.key

  if (key === 'Escape' && e.shiftKey) {
    e.preventDefault()
    void c.panic()
    return
  }
  if (key === 'Escape') {
    if (modalOpen()) return
    // A field that had an edit to cancel stopped this event already; otherwise Esc always fades.
    if (typing && e.target instanceof HTMLElement) e.target.blur()
    e.preventDefault()
    void c.fadeAll()
    return
  }
  if (key === ' ' && !modKey && !e.altKey) {
    if (typing || modalOpen()) return
    e.preventDefault()
    if (!e.repeat) void c.go()
    return
  }

  if (modKey && !e.altKey) {
    const k = key.toLowerCase()
    // File shortcuts work while typing: blur first so the field commits its value.
    if (k === 's' || k === 'o' || k === 'n') {
      if (k === 'n' && e.shiftKey) {
        e.preventDefault()
        c.addScene()
        return
      }
      e.preventDefault()
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      setTimeout(() => {
        if (k === 's') void c.save(e.shiftKey)
        else if (k === 'o') void c.openShow()
        else void c.newShow()
      }, 0)
      return
    }
    if (k === 'l' && e.shiftKey) {
      e.preventDefault()
      c.setMode(c.ui.get().mode === 'edit' ? 'show' : 'edit')
      return
    }
    if (typing || modalOpen()) return
    switch (k) {
      case 'z':
        e.preventDefault()
        if (e.shiftKey) c.redo()
        else c.undo()
        return
      case 'y':
        e.preventDefault()
        c.redo()
        return
      case '1':
      case '2':
      case '3':
        e.preventDefault()
        c.addCue(k === '1' ? 'audio' : k === '2' ? 'video' : 'light')
        return
      case 'd':
        e.preventDefault()
        c.duplicateSelection()
        return
      case 'c':
        e.preventDefault()
        c.copySelection()
        return
      case 'x':
        e.preventDefault()
        c.copySelection(true)
        return
      case 'v':
        e.preventDefault()
        c.paste()
        return
      case 'e':
        e.preventDefault()
        c.toggleEnabledSelection()
        return
    }
    return
  }

  if (typing || modalOpen()) return
  if (key === '?') {
    e.preventDefault()
    c.openDialog('shortcuts')
  } else if ((key === 'ArrowDown' || key === 'ArrowUp') && (e.target === document.body || e.target === document.documentElement)) {
    e.preventDefault()
    c.moveFocus(key === 'ArrowDown' ? 1 : -1, e.shiftKey)
  }
}
