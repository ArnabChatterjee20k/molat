/**
 * `record[key]` only when `record` has `key` as its own property. Names from input (block, mark,
 * atom and attr names) are looked up with this, so "constructor" or "__proto__" never resolve to a
 * built-in from Object.prototype.
 */
export function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}
