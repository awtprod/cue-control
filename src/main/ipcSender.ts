// Who may talk to main over IPC: only the main frame of one of our registered windows.
// Electron-free (structural types) so it can be unit tested.

export interface SenderEvent<C, F> {
  sender: C & { mainFrame: F }
  /** null when the frame has navigated away or been destroyed. */
  senderFrame: F | null
}

export function isTrustedSender<C, F>(event: SenderEvent<C, F>, roleOf: (contents: C) => string | null): boolean {
  if (roleOf(event.sender) === null) return false
  // Subframes (an <iframe>, if one ever appears) and frames that went away are refused.
  return event.senderFrame !== null && event.senderFrame === event.sender.mainFrame
}
