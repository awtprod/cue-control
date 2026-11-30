/** A new opaque, globally unique id for anything stored in a show. */
export function newId(): string {
  return globalThis.crypto.randomUUID()
}
