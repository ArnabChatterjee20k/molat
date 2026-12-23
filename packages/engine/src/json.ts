import { MAX_BLOCK_DEPTH } from "./doc-index.ts";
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
/** How deeply one attr value (of a block, mark or atom) may nest objects and arrays. */
export const MAX_ATTR_NESTING = 64;

/** How many values one attrs object may hold in all, counting every value at every level of every attr. */
export const MAX_ATTR_VALUES = 10_000;

/**
 * The limits on one attrs object (of a block, mark or atom), in the shape `@molat/sync` checks
 * peers' values against, so the engine and every replica refuse the same attrs.
 */
export const attrLimits = { depth: MAX_ATTR_NESTING, nodes: MAX_ATTR_VALUES } as const;

/** Why an attrs object is refused, and the attr it was found in. */
export interface AttrsProblem {
  readonly attr: string;
  readonly reason: "too_deep" | "too_large" | "not_json";
}

/** Whether `value` is a plain object: made by a literal or JSON.parse, not a class instance. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The first reason an attrs object is outside attrLimits, or null when it is within them. Each
 * attr value must be plain JSON (finite numbers, plain objects and arrays, no undefined below the
 * attrs object itself), nest at most MAX_ATTR_NESTING deep, and all values together number at
 * most MAX_ATTR_VALUES. An attr whose value is undefined is absent and costs nothing. Iterative,
 * and stops after MAX_ATTR_VALUES values, so any input, even a cyclic one, takes bounded time.
 */
export function findAttrsProblem(attrs: Readonly<Record<string, unknown>>): AttrsProblem | null {
  let budget = MAX_ATTR_VALUES;
  const stack: [unknown, number][] = [];
  for (const attr of Object.keys(attrs)) {
    const value = attrs[attr];
    if (value === undefined) continue;
    stack.push([value, 1]);
    while (stack.length > 0) {
      const [current, depth] = stack.pop()!;
      if (--budget < 0) return { attr, reason: "too_large" };
      if (current === null || typeof current === "string" || typeof current === "boolean") continue;
      if (typeof current === "number") {
        if (!Number.isFinite(current)) return { attr, reason: "not_json" };
        continue;
      }
      if (Array.isArray(current)) {
        if (Object.getPrototypeOf(current) !== Array.prototype) return { attr, reason: "not_json" };
      } else if (!isPlainObject(current)) {
        return { attr, reason: "not_json" };
      }
      if (depth > MAX_ATTR_NESTING) return { attr, reason: "too_deep" };
      if (Array.isArray(current)) {
        if (current.length > budget) return { attr, reason: "too_large" };
        // By index, so a hole reads as undefined and is refused.
        for (let i = 0; i < current.length; i++) stack.push([current[i], depth + 1]);
      } else {
        const record = current as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length > budget) return { attr, reason: "too_large" };
        for (const key of keys) stack.push([record[key], depth + 1]);
      }
    }
  }
  return null;
}

/**
 * How deeply a document or operation may nest objects and arrays in all: the most a valid document
 * reaches. Each block level adds two (the block and its children list), and the deepest attr
 * value sits six levels below its block (content, inline, marks, mark, attrs, value). Blocks
 * nest at most MAX_BLOCK_DEPTH deep and attr values MAX_ATTR_NESTING, and both are checked the
 * same way on load and on every transaction, so a document that operations build always loads.
 */
export const MAX_NESTING = 1 + 2 * MAX_BLOCK_DEPTH + 5 + MAX_ATTR_NESTING;

/** How many objects and arrays a value may hold to be checked without keeping track of which were seen. */
const SMALL_VALUE = 64;

/**
 * What is left of `budget` after one for each object and array in `value`, or less than 0 when that is too
 * little, they nest deeper than `levels`, or a list has a hole. Goes no deeper than the budget.
 */
function fitsWithin(value: unknown, levels: number, budget: number): number {
  if (value === null || typeof value !== "object") return budget;
  if (levels <= 0 || budget <= 0) return -1;
  let left = budget - 1;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && left >= 0; i++) {
      if (value[i] === undefined && !(i in value)) return -1;
      left = fitsWithin(value[i], levels - 1, left);
    }
    return left;
  }
  for (const key of Object.keys(value)) {
    left = fitsWithin((value as Record<string, unknown>)[key], levels - 1, left);
    if (left < 0) return left;
  }
  return left;
}

/**
 * What makes a value unfit to read: objects and arrays nested deeper than `limit` (default
 * MAX_NESTING), or a list with a hole, which neither JSON nor any valid document or operation has.
 * Iterative, and linear in what is present: a list is read only up to its first hole, so a list
 * with a huge length and few items costs no more than its items.
 */
export function nestingProblem(value: unknown, limit: number = MAX_NESTING): "too_deep" | "hole" | null {
  // Almost every operation is small, and this is asked for each.
  if (fitsWithin(value, limit, SMALL_VALUE) >= 0) return null;
  const stack: [unknown, number][] = [[value, 1]];
  // An object reached again (only possible for in-process callers: JSON has no shared
  // references) is walked again only when reached deeper, so each is walked at most
  // `limit` times and the deepest path is always found.
  const deepest = new Map<object, number>();
  while (stack.length > 0) {
    const [item, depth] = stack.pop()!;
    if (item === null || typeof item !== "object" || (deepest.get(item) ?? 0) >= depth) continue;
    if (depth > limit) return "too_deep";
    deepest.set(item, depth);
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) {
        if (!(i in item)) return "hole";
        const child: unknown = item[i];
        if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
      }
      continue;
    }
    for (const child of Object.values(item)) {
      if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return null;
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
