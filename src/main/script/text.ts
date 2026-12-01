// Text scripts (.txt, .md, .fountain): decoded as UTF-8 (or UTF-16 with a byte-order mark), and
// as Windows-1252 when the bytes are not valid UTF-8 (older Windows editors). Lines end in \n.

export function decodeText(bytes: Uint8Array): string {
  let text: string
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes)
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes)
  else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      text = new TextDecoder('windows-1252').decode(bytes)
    }
  }
  return text.replace(/\r\n?/g, '\n')
}
