// JSON that peers write: block attrs, mark values and atom attrs come straight out of Y updates
// that anyone in the room can send. Reading them must take bounded time and never throw, so
// values are walked with an explicit stack and capped in depth and size. A value that is too
// deep, too big or not plain JSON (a Y type, a BigInt, binary) is refused: its attribute is
// dropped and the block, mark or atom keeps the rest. Every replica refuses the same values, and
// local values go through the same reader before they are stored.

import * as Y from "yjs";
import type { Attrs, Block, Inline, Mark, Operation } from "@molat/engine";

/**
 * Caps: nesting depth of any attrs value, values counted over one attrs object, and the size of
 * one update (the same as @molat/backend's default update cap).
 */
export const jsonLimits = { depth: 64, nodes: 10_000, maxUpdateBytes: 512 * 1024 } as const;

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

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` with each lone surrogate replaced by U+FFFD, as Yjs's TextEncoder writes it. */
export function wellFormed(text: string): string {
  return text.replace(loneSurrogate, "\uFFFD");
}

/**
 * `text` well-formed except for a low surrogate that starts it or a high surrogate that ends it:
 * those may pair with a neighbouring insert in the same batch, so the binding settles them once
 * the batch is written (see `isLoneInStore`).
 */
export function wellFormedInside(text: string): string {
  return text.replace(loneSurrogate, (half: string, at: number) =>
    (at === 0 && isLowSurrogate(half.charCodeAt(0))) || (at === text.length - 1 && isHighSurrogate(half.charCodeAt(0))) ? half : "\uFFFD",
  );
}

export const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
export const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * `op` with every block id, type and mark type well-formed (see `wellFormed`), as Yjs stores
 * them, and its text well-formed inside each inline (see `wellFormedInside`). Lengths don't
 * change, so offsets still hold. Attrs are left to `readPeerAttrs`.
 */
export function wellFormedOperation(op: Operation): Operation {
  switch (op.type) {
    case "insert_inline":
      return { ...op, blockId: wellFormed(op.blockId), inlines: op.inlines.map(wellFormedInline) };
    case "add_mark":
      return { ...op, blockId: wellFormed(op.blockId), mark: wellFormedMark(op.mark) };
    case "remove_mark":
      return { ...op, blockId: wellFormed(op.blockId), markType: wellFormed(op.markType) };
    case "insert_block":
      return { ...op, parentId: op.parentId === null ? null : wellFormed(op.parentId), block: wellFormedBlock(op.block) };
    case "move_block":
      return { ...op, blockId: wellFormed(op.blockId), parentId: op.parentId === null ? null : wellFormed(op.parentId) };
    case "set_block":
      return { ...op, blockId: wellFormed(op.blockId), ...(op.blockType === undefined ? {} : { blockType: wellFormed(op.blockType) }) };
    case "split_block":
      return {
        ...op,
        blockId: wellFormed(op.blockId),
        newBlockId: wellFormed(op.newBlockId),
        ...(op.newBlockType === undefined ? {} : { newBlockType: wellFormed(op.newBlockType) }),
      };
    case "merge_block":
      return { ...op, blockId: wellFormed(op.blockId), intoBlockId: wellFormed(op.intoBlockId) };
    case "remove_inline":
    case "remove_block":
      return { ...op, blockId: wellFormed(op.blockId) };
  }
}

function wellFormedMark(mark: Mark): Mark {
  return { ...mark, type: wellFormed(mark.type) };
}

function wellFormedInline(inline: Inline): Inline {
  const marks = inline.marks === undefined ? {} : { marks: inline.marks.map(wellFormedMark) };
  return "text" in inline ? { ...inline, text: wellFormedInside(inline.text), ...marks } : { ...inline, type: wellFormed(inline.type), ...marks };
}

/** Written with an explicit stack, so any nesting depth works. */
function wellFormedBlock(root: Block): Block {
  // Children are rebuilt bottom-up: each block is visited once to queue its children, once to build it.
  const built = new Map<Block, Block>();
  const stack: Array<{ block: Block; isQueued: boolean }> = [{ block: root, isQueued: false }];
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    const { block } = top;
    if (!top.isQueued && block.children !== undefined) {
      top.isQueued = true;
      for (const child of block.children) stack.push({ block: child, isQueued: false });
      continue;
    }
    stack.pop();
    built.set(block, {
      ...block,
      id: wellFormed(block.id),
      type: wellFormed(block.type),
      ...(block.content === undefined ? {} : { content: block.content.map(wellFormedInline) }),
      ...(block.children === undefined ? {} : { children: block.children.map((child) => built.get(child)!) }),
    });
  }
  return built.get(root)!;
}

function defineKey(object: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * A copy of acceptable JSON in the form every replica reads back, whichever way Yjs encodes it:
 * strings well-formed, -0 as 0, and no "__proto__" keys (lib0 decodes one as the prototype).
 */
function normalized(value: unknown): unknown {
  const root: Record<string, unknown> = {};
  const stack: Array<{ source: unknown; into: Record<string, unknown> | unknown[]; at: string | number }> = [{ source: value, into: root, at: "value" }];
  while (stack.length > 0) {
    const { source, into, at } = stack.pop()!;
    let copy: unknown = source;
    if (typeof source === "string") copy = wellFormed(source);
    else if (source === 0) copy = 0;
    else if (Array.isArray(source)) {
      const array: unknown[] = new Array(source.length);
      for (let i = 0; i < source.length; i++) stack.push({ source: source[i], into: array, at: i });
      copy = array;
    } else if (source !== null && typeof source === "object") {
      const object: Record<string, unknown> = {};
      for (const key of Object.keys(source)) {
        if (key === "__proto__") continue;
        const name = wellFormed(key);
        // Defined first, in source order, so the copy keeps its key order.
        if (!Object.hasOwn(object, name)) defineKey(object, name, null);
        stack.push({ source: (source as Record<string, unknown>)[key], into: object, at: name });
      }
      copy = object;
    }
    if (Array.isArray(into)) into[at as number] = copy;
    else into[at as string] = copy;
  }
  return root.value;
}

/**
 * Attrs as every replica reads them: without the attributes that are too deep, too big or not
 * plain JSON, and normalized (see `normalized`). Used for local values before they are stored
 * too, so the writer stores what its peers will read. Undefined when nothing is left, or when
 * `value` is not a plain object at all.
 */
export function readPeerAttrs(value: unknown): Attrs | undefined {
  if (!isPlainObject(value)) return undefined;
  const budget = { nodes: jsonLimits.nodes };
  const attrs: Record<string, unknown> = {};
  let count = 0;
  for (const key of Object.keys(value)) {
    const item = value[key];
    // An undefined value is no attribute: left out without spending the budget. A "__proto__"
    // key is refused: lib0 decodes it as the prototype, so peers could not read it back.
    if (item === undefined || key === "__proto__" || !isAcceptable(item, budget)) continue;
    const name = wellFormed(key);
    if (!Object.hasOwn(attrs, name)) count++;
    defineKey(attrs, name, normalized(item));
  }
  return count > 0 ? (attrs as Attrs) : undefined;
}

/** Options for `isSafePeerUpdate`. */
export interface PeerUpdateCheck {
  /** The document the update will be applied to; needed to place items whose parent Yjs leaves out. */
  readonly doc?: Y.Doc;
  /** Largest update accepted, in bytes. Defaults to `jsonLimits.maxUpdateBytes`. */
  readonly maxBytes?: number;
}

/**
 * Whether a Yjs (v1) update from a peer is one this package can read and Yjs can handle without a
 * stack overflow. A relay should check each update with this before applying or forwarding it.
 * Linear in the update's size. It refuses:
 * - updates over `maxBytes`, or that don't decode;
 * - JSON nested or sized past the attrs limits: Yjs writes format values and embeds with a
 *   recursive `JSON.stringify` and decodes other values with a recursive reader, so a few thousand
 *   levels make a Y.Doc holding them throw whenever it encodes an update or a snapshot;
 * - a Y type inside another Y type, or one it can't place: Yjs deletes nested types recursively,
 *   and the binding only ever puts types directly under a root (`blocks`, `texts`);
 * - subdocuments, which the binding never writes.
 */
export function isSafePeerUpdate(update: Uint8Array, check: PeerUpdateCheck = {}): boolean {
  if (update.byteLength > (check.maxBytes ?? jsonLimits.maxUpdateBytes)) return false;
  let structs: ReturnType<typeof Y.decodeUpdate>["structs"];
  try {
    structs = Y.decodeUpdate(update).structs;
  } catch {
    return false;
  }
  const isUnderRoot = rootPlacement(structs, check.doc);
  // Attrs objects (block attrs, mark values) add one level and one value to what their attrs hold;
  // an atom embed `{ type, attrs }` adds two levels and three values.
  const maxDepth = jsonLimits.depth + 2;
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    const content: unknown = struct.content;
    // The binding never writes subdocuments, and their options are JSON too.
    if (content instanceof Y.ContentDoc) return false;
    if (content instanceof Y.ContentType) {
      if (!isUnderRoot(struct)) return false;
      continue;
    }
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

type Struct = ReturnType<typeof Y.decodeUpdate>["structs"][number];

/**
 * Tells whether a decoded item's parent is a root type. Yjs writes the parent only for an item
 * with no neighbour; otherwise the item shares its neighbour's parent, so this follows neighbours
 * through the update and then `doc`. An item it can't place counts as not under a root. Each
 * struct is visited once over all calls, so the total work is linear.
 */
function rootPlacement(structs: readonly Struct[], doc: Y.Doc | undefined): (item: Y.Item) => boolean {
  const byClient = new Map<number, Struct[]>();
  for (const struct of structs) {
    const list = byClient.get(struct.id.client);
    if (list) list.push(struct);
    else byClient.set(struct.id.client, [struct]);
  }
  const find = (id: Y.ID): Struct | undefined => {
    const inUpdate = byClient.get(id.client);
    const found = inUpdate === undefined ? undefined : structAt(inUpdate, id.clock);
    if (found !== undefined) return found;
    const stored = doc?.store.clients.get(id.client) as Struct[] | undefined;
    return stored === undefined ? undefined : structAt(stored, id.clock);
  };
  const known = new Map<Struct, boolean>();
  return (item) => {
    const path = new Set<Struct>();
    let current: Struct | undefined = item;
    let isRoot = false;
    for (;;) {
      if (current === undefined || path.has(current)) break;
      const seen = known.get(current);
      if (seen !== undefined) {
        isRoot = seen;
        break;
      }
      // A neighbour that was deleted and collected: Yjs drops the item instead of placing it.
      if (current instanceof Y.GC) {
        isRoot = true;
        break;
      }
      if (!(current instanceof Y.Item)) break;
      path.add(current);
      const parent: unknown = current.parent;
      if (typeof parent === "string") {
        isRoot = true;
        break;
      }
      if (parent instanceof Y.AbstractType) {
        isRoot = parent._item === null;
        break;
      }
      if (parent instanceof Y.ID) break;
      const neighbour: Y.ID | null = current.origin ?? current.rightOrigin;
      current = neighbour === null ? undefined : find(neighbour);
    }
    for (const struct of path) known.set(struct, isRoot);
    return isRoot;
  };
}

/** The struct covering `clock` in a client's structs (sorted by clock), if any. */
function structAt(list: readonly Struct[], clock: number): Struct | undefined {
  let low = 0;
  let high = list.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const struct = list[mid]!;
    if (clock < struct.id.clock) high = mid - 1;
    else if (clock >= struct.id.clock + struct.length) low = mid + 1;
    else return struct;
  }
  return undefined;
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
