/**
 * Read an id-keyed record by own property only. Plain `record[key]` would find inherited members
 * for ids such as "constructor" or "toString" and feed functions into the mixer.
 */
export function own<V>(record: Readonly<Record<string, V>>, key: string): V | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

export function hasOwn(record: object, key: string): boolean {
  return Object.hasOwn(record, key)
}
