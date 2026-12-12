import type { Attrs, JsonValue } from "./model.ts";

/** Deep equality of JSON values; object key order does not matter. */
export function jsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !jsonEqual(a[key], b[key])) return false;
  }
  return true;
}

/** Attrs equality where missing and `{}` are the same. */
export function attrsEqual(a: Attrs | undefined, b: Attrs | undefined): boolean {
  const aEmpty = a === undefined || Object.keys(a).length === 0;
  const bEmpty = b === undefined || Object.keys(b).length === 0;
  if (aEmpty || bEmpty) return aEmpty && bEmpty;
  return jsonEqual(a as JsonValue, b as JsonValue);
}

/** JSON text with object keys sorted, so equal values give equal strings. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

/** How deeply docs and operations may nest (objects and arrays), so walking them never overflows the stack. */
export const MAX_NESTING = 256;

/** Whether a value nests objects and arrays deeper than MAX_NESTING. Iterative, linear in the value's size. */
export function isTooDeep(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  // An object reached again (only possible for in-process callers: JSON has no shared
  // references) is walked again only when reached deeper, so each is walked at most
  // MAX_NESTING times and the deepest path is always found.
  const deepest = new Map<object, number>();
  while (stack.length > 0) {
    const [item, depth] = stack.pop()!;
    if (item === null || typeof item !== "object" || (deepest.get(item) ?? 0) >= depth) continue;
    if (depth > MAX_NESTING) return true;
    deepest.set(item, depth);
    for (const child of Array.isArray(item) ? item : Object.values(item)) {
      if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return false;
}

/** The value of a record's own property: names that come from input never resolve to built-ins such as "constructor". */
export function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** A 53-bit string hash (cyrb53), as 14 hex digits. Pure JS so it runs anywhere. */
export function hashString(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const value = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return value.toString(16).padStart(14, "0");
}
