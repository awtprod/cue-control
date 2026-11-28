// One way to turn anything thrown into text for the operator: the plain message, without the
// "Error: " / "TypeError: " prefixes that String(err) adds (and that some native modules, such as
// serialport, already put inside their messages), never empty, bounded in length.

const PREFIX = /^\s*(?:[A-Z][A-Za-z]*)?Error:\s*/
const MAX_LENGTH = 500

export function errorMessage(err: unknown): string {
  let text: string
  if (err instanceof Error) text = err.message
  else if (typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string') text = (err as { message: string }).message
  else if (typeof err === 'string') text = err
  else if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') text = String(err)
  else text = ''
  for (let i = 0; i < 5 && PREFIX.test(text); i++) text = text.replace(PREFIX, '')
  text = text.trim()
  if (text === '') {
    const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
    text = typeof code === 'string' && code !== '' ? code : 'Unknown error'
  }
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 1)}…` : text
}
