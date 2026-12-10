// Global keyboard shortcuts. Space = GO, Esc = fade all out, Shift+Esc = panic cut, always
// (except Space and Esc while typing in a field or inside a modal dialog; Shift+Esc works everywhere).

import type { Controller } from './state/controller'

const mod = (globalThis as { cue?: { platform?: string } }).cue?.platform === 'darwin' ? '⌘' : 'Ctrl+'

export const SHORTCUTS: ReadonlyArray<[string, string]> = [
  ['Space', 'GO: fire the standby step'],
  ['Esc', 'Fade all out (in a field with a change: cancels the change first)'],
  ['Shift+Esc', 'Panic cut: stop everything now and black out'],
  ['↑ ↓  Home End', 'Move through the cue list (Shift extends the selection)'],
  ['Enter', 'Set standby on the highlighted cue'],
  [`${mod}Enter`, 'Fire the highlighted cue and its followers'],
  [`${mod}1  ${mod}2  ${mod}3  ${mod}4  ${mod}5  ${mod}6`, 'Add an audio, video, light, MIDI, playlist or Spotify cue'],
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

// The keyboard rule: Space is GO everywhere except while typing in a text box (names, numbers,
// times, notes) or inside a modal dialog (Setup, confirmations), where it does nothing. Enter
// finishes a text box and hands the keyboard back (the next Space is GO). Checkboxes, radio
// buttons, switches, buttons, sliders and drop-down lists never take Space, anywhere: Enter toggles
// or presses them, arrow keys move sliders and lists, Alt+Down opens a list. Esc fades all out
// unless it cancels a text edit or closes a modal dialog; non-modal panels never take it.
const TEXT_INPUTS = new Set(['text', 'search', 'number', 'email', 'url', 'tel', 'password', ''])

interface TargetLike {
  tagName?: string
  type?: string
  isContentEditable?: boolean
}

/** True while the keyboard belongs to a text box. */
export function isTyping(target: EventTarget | TargetLike | null): boolean {
  if (target === null || typeof target !== 'object') return false
  const t = target as TargetLike
  if (t.isContentEditable === true) return true
  const tag = (t.tagName ?? '').toUpperCase()
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') return TEXT_INPUTS.has((t.type ?? '').toLowerCase())
  return false
}

/** Checkboxes and radios toggle with Enter, since Space is GO. */
export function togglesWithEnter(target: EventTarget | TargetLike | null): boolean {
  if (target === null || typeof target !== 'object') return false
  const t = target as TargetLike
  return (t.tagName ?? '').toUpperCase() === 'INPUT' && (t.type === 'checkbox' || t.type === 'radio')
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
  if (key === 'Enter' && !modKey && togglesWithEnter(e.target) && e.target instanceof HTMLElement) {
    e.preventDefault()
    if (!e.repeat) e.target.click()
    return
  }
  if (key === ' ' && !modKey && !e.altKey) {
    if (typing) return
    // Space never presses a button or ticks a box (Enter does), not even inside a dialog.
    e.preventDefault()
    // Inside a modal dialog the keyboard belongs to the dialog: Space is not GO there.
    if (modalOpen()) return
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
      case '4':
      case '5':
      case '6':
        e.preventDefault()
        c.addCue(k === '1' ? 'audio' : k === '2' ? 'video' : k === '3' ? 'light' : k === '4' ? 'midi' : k === '5' ? 'playlist' : 'spotify')
        return
      case 'd':
        e.preventDefault()
        c.duplicateSelection()
        return
      case 'c':
        e.preventDefault()
        void c.copySelection()
        return
      case 'x':
        e.preventDefault()
        void c.copySelection(true)
        return
      case 'v':
        e.preventDefault()
        void c.paste()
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
