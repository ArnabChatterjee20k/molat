// JSON that peers write: block attrs, mark values and atom attrs come straight out of Y updates
// that anyone in the room can send. Reading them must take bounded time and never throw, so
// values are walked with an explicit stack and capped in depth and size. A value that is too
// deep, too big or not plain JSON (a Y type, a BigInt, binary) is refused: its attribute is
// dropped and the block, mark or atom keeps the rest. Every replica refuses the same values.

import * as Y from "yjs";
import type { Attrs } from "@molat/engine";

/** Caps for one attrs object: nesting depth of any value, and values counted over all keys. */
export const jsonLimits = { depth: 64, nodes: 10_000 } as const;

/** Whether `value` is a plain object: made by a literal or JSON.parse, not a class instance. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Whether `value` is plain JSON within `budget` (values left; it is spent) and `maxDepth`. With
 * `isAttrs`, `value` is an attrs object whose own undefined values count as absent, as
 * readPeerAttrs leaves them out; undefined anywhere else is refused.
 */
function isAcceptable(value: unknown, budget: { nodes: number }, maxDepth: number = jsonLimits.depth, isAttrs = false): boolean {
  const stack: Array<{ value: unknown; depth: number; isOptional?: boolean }> = [{ value, depth: 1 }];
  while (stack.length > 0) {
    const { value: current, depth, isOptional } = stack.pop()!;
    // Free, as readPeerAttrs leaves such keys out without counting them.
    if (current === undefined && isOptional === true) continue;
    if (--budget.nodes < 0) return false;
    if (current === null || typeof current === "string" || typeof current === "boolean") continue;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (depth > maxDepth) return false;
    if (Array.isArray(current)) {
      if (Object.getPrototypeOf(current) !== Array.prototype || current.length > budget.nodes) return false;
      for (let i = 0; i < current.length; i++) stack.push({ value: current[i], depth: depth + 1 });
      continue;
    }
    if (!isPlainObject(current)) return false;
    const keys = Object.keys(current);
    if (keys.length > budget.nodes) return false;
    const childIsOptional = isAttrs && depth === 1;
    for (const key of keys) stack.push({ value: current[key], depth: depth + 1, isOptional: childIsOptional });
  }
  return true;
}

/**
 * Attrs as a peer stored them, without the attributes that are too deep, too big or not plain
 * JSON. Undefined when nothing is left, or when `value` is not a plain object at all.
 */
export function readPeerAttrs(value: unknown): Attrs | undefined {
  if (!isPlainObject(value)) return undefined;
  const budget = { nodes: jsonLimits.nodes };
  const kept: Array<[string, unknown]> = [];
  const keys = Object.keys(value);
  for (const key of keys) {
    const item = value[key];
    // An undefined value is no attribute: left out without spending the budget.
    if (item !== undefined && isAcceptable(item, budget)) kept.push([key, item]);
  }
  if (kept.length === 0) return undefined;
  if (kept.length === keys.length) return value as Attrs;
  // Defined, not assigned: a "__proto__" key must stay a key, not set the prototype.
  const attrs: Record<string, unknown> = {};
  for (const [key, item] of kept) Object.defineProperty(attrs, key, { value: item, enumerable: true, writable: true, configurable: true });
  return attrs as Attrs;
}

/**
 * Whether a Yjs (v1) update from a peer holds only JSON this package can read and Yjs can encode
 * again. Yjs writes format values and embeds with a recursive `JSON.stringify` and decodes other
 * values with a recursive reader, so a few thousand levels of nesting make any Y.Doc holding them
 * throw a stack overflow whenever it encodes an update or a snapshot. A relay should check each
 * update with this before applying or forwarding it. Linear in the update's size.
 */
export function isSafePeerUpdate(update: Uint8Array): boolean {
  let structs: ReturnType<typeof Y.decodeUpdate>["structs"];
  try {
    structs = Y.decodeUpdate(update).structs;
  } catch {
    return false;
  }
  // Attrs objects (block attrs, mark values) add one level and one value to what their attrs hold;
  // an atom embed `{ type, attrs }` adds two levels and three values.
  const maxDepth = jsonLimits.depth + 2;
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    const content: unknown = struct.content;
    // The binding never writes subdocuments, and their options are JSON too.
    if (content instanceof Y.ContentDoc) return false;
    const values =
      content instanceof Y.ContentFormat ? [content.value]
      : content instanceof Y.ContentEmbed ? [content.embed]
      : content instanceof Y.ContentAny || content instanceof Y.ContentJSON ? content.arr
      : [];
    // Block attrs live in a Y.Map, whose values keep undefined; readers leave those keys out.
    // Other Y.Map fields (type, order, ...) are read only as strings, so the same rule is harmless there.
    const isAttrs = content instanceof Y.ContentAny;
    for (const value of values) if (!isAcceptable(value, { nodes: jsonLimits.nodes + 3 }, maxDepth, isAttrs)) return false;
  }
  return true;
}

/**
 * JSON with object keys sorted, so equal values give equal strings. Written with an explicit
 * stack, so any depth works. Values JSON has no form for (undefined, BigInt, functions, class
 * instances such as Y types or binary) are written as null.
 */
export function canonicalJson(value: unknown): string {
  const out: string[] = [];
  // Each entry is either a value still to write or literal text (a separator or a closing bracket).
  const stack: Array<{ value: unknown } | string> = [{ value }];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (typeof next === "string") {
      out.push(next);
      continue;
    }
    const current = next.value;
    if (current === null || typeof current !== "object") {
      out.push(typeof current === "bigint" ? "null" : (JSON.stringify(current) ?? "null"));
      continue;
    }
    if (Array.isArray(current)) {
      out.push("[");
      stack.push("]");
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push({ value: current[i] });
        if (i > 0) stack.push(",");
      }
      continue;
    }
    if (!isPlainObject(current)) {
      out.push("null");
      continue;
    }
    const keys = Object.keys(current).sort();
    out.push("{");
    stack.push("}");
    for (let i = keys.length - 1; i >= 0; i--) {
      stack.push({ value: current[keys[i]!] });
      stack.push(`${i > 0 ? "," : ""}${JSON.stringify(keys[i])}:`);
    }
  }
  return out.join("");
}
