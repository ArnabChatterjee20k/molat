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
 * `value` is not a plain object at all. `extra` fields (see `Block.extra`) are read the same way.
 * Several values can share one `budget` (values left; it is spent), and `omit` names a key to leave out.
 */
export function readPeerAttrs(value: unknown, budget: { nodes: number } = { nodes: jsonLimits.nodes }, omit?: string): Attrs | undefined {
  if (!isPlainObject(value)) return undefined;
  const attrs: Record<string, unknown> = {};
  let count = 0;
  for (const key of Object.keys(value)) {
    const item = value[key];
    // An undefined value is no attribute: left out without spending the budget. A "__proto__"
    // key is refused: lib0 decodes it as the prototype, so peers could not read it back.
    if (item === undefined || key === "__proto__" || key === omit || !isAcceptable(item, budget)) continue;
    const name = wellFormed(key);
    if (!Object.hasOwn(attrs, name)) count++;
    defineKey(attrs, name, normalized(item));
  }
  return count > 0 ? (attrs as Attrs) : undefined;
}

/** Options for `isSafePeerUpdate` and `classifyPeerUpdate`. */
export interface PeerUpdateCheck {
  /**
   * The document the update will be applied to. With it, the update is also refused when it would
   * leave structs pending (a gap, or an origin or parent that does not resolve), and items whose
   * parent Yjs leaves out can be placed. Without it, only the checks that need no state run, and a
   * Y type is accepted only when it names a root as its parent.
   */
  readonly doc?: Y.Doc;
  /** Largest update accepted, in bytes. Defaults to `jsonLimits.maxUpdateBytes`. */
  readonly maxBytes?: number;
}

/**
 * What a relay does with an update, given the document it would be applied to:
 * - `apply`: it passes `isSafePeerUpdate`, so Yjs integrates all of it at once;
 * - `wait`: it can't be applied yet, and the only reasons are dependencies the document lacks (see
 *   `classifyPeerUpdate`); keep its bytes outside the document and classify them again after the
 *   document changes;
 * - `refuse`: it is unsafe on its own, or can never become safe.
 */
export type PeerUpdateVerdict = "apply" | "wait" | "refuse";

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
 * - a client listed twice, or with clocks that don't run on: Yjs keeps only one of the blocks,
 *   so the structs checked here might not be the ones it integrates;
 * - with `doc`, an update that would leave pending structs: a client's block that starts above
 *   the document's state for that client, or an origin, right origin or parent that resolves
 *   neither in the document nor to a struct of the same update that is integrated before it.
 *   Yjs would park such structs and later merge them with whatever fills the gap, so what was
 *   checked here is not what ends up in the document. `classifyPeerUpdate` tells such an update
 *   from an unsafe one, so a relay can keep it aside until what it builds on arrives;
 * - a delete range of length zero (Yjs throws while applying it, and never writes one);
 * - with `doc`, a delete range that ends above both the document's state for that client and the
 *   end of that client's block in the update: Yjs would keep it as a pending delete set that never
 *   clears, is re-read on every later update, is copied into every state encoding, and deletes
 *   what that client writes later;
 * - subdocuments, which the binding never writes.
 *
 * The answer holds only for the document state it was checked against: check and apply in the
 * same synchronous step, and check again after any other update has been applied.
 */
export function isSafePeerUpdate(update: Uint8Array, check: PeerUpdateCheck = {}): boolean {
  return classify(update, check) === "apply";
}

/**
 * Sorts an update into `apply`, `wait` or `refuse` for `check.doc`. `apply` is exactly what
 * `isSafePeerUpdate` accepts. `wait` means every check that can be made without the missing state
 * passes (size, decoding, structure, JSON limits, nested types, empty ranges), and the update
 * fails only because it would leave structs pending or deletes clocks the document does not hold
 * yet. A delete range counts as known only up to the document's state for its client, and up to
 * the end of that client's block in the update only when the whole update integrates at once, so a
 * struct that itself waits (say, at clock 2^40) never makes a range known. A Y type that a missing
 * neighbour would place waits too, and is placed (or refused) when classified again. Anything else
 * is `refuse`, including a dependency cycle and a struct Yjs would never integrate (a skip).
 * Linear in the update's size.
 */
export function classifyPeerUpdate(update: Uint8Array, check: PeerUpdateCheck & { readonly doc: Y.Doc }): PeerUpdateVerdict {
  return classify(update, check);
}

/** What `assessPeerUpdate` found out about an update. */
export interface PeerUpdateAssessment {
  readonly verdict: PeerUpdateVerdict;
  /**
   * For a `wait` verdict: the state the document must reach before the update can be classified differently. Each
   * entry is a client and the clock its state must have reached (`Y.getState(doc.store, client) >= clock`). Every
   * entry is unmet now. Empty for `apply` and `refuse`.
   */
  readonly needs: ReadonlyMap<number, number>;
  /** The clients that have structs in the update: the clients whose state applying it advances. */
  readonly clients: readonly number[];
}

/**
 * `classifyPeerUpdate`, plus what a `wait` verdict waits for, so a relay can classify the update again only when the
 * document has reached that state instead of after every change. An update that waits is applicable (or refused) once
 * every need is met; classifying it earlier can only answer `wait` again, or `refuse` sooner. Linear in the update's
 * size.
 */
export function assessPeerUpdate(update: Uint8Array, check: PeerUpdateCheck & { readonly doc: Y.Doc }): PeerUpdateAssessment {
  const details = { needs: new Map<number, number>(), clients: [] as number[] };
  const verdict = classify(update, check, details);
  if (verdict !== "wait") details.needs.clear();
  return { verdict, needs: details.needs, clients: details.clients };
}

/** Where `classify` reports what a waiting update needs. */
interface AssessmentDetails {
  readonly needs: Map<number, number>;
  clients: number[];
}

function addNeed(needs: Map<number, number> | undefined, client: number, clock: number): void {
  if (needs !== undefined && clock > (needs.get(client) ?? 0)) needs.set(client, clock);
}

function classify(update: Uint8Array, check: PeerUpdateCheck, details?: AssessmentDetails): PeerUpdateVerdict {
  if (update.byteLength > (check.maxBytes ?? jsonLimits.maxUpdateBytes)) return "refuse";
  let structs: ReturnType<typeof Y.decodeUpdate>["structs"];
  let deletes: ReturnType<typeof Y.decodeUpdate>["ds"];
  try {
    ({ structs, ds: deletes } = Y.decodeUpdate(update));
  } catch {
    return "refuse";
  }
  const byClient = structsByClient(structs);
  if (byClient === undefined) return "refuse";
  if (details !== undefined) details.clients = [...byClient.keys()];
  if (hasEmptyDeleteRange(deletes)) return "refuse";
  const { doc } = check;
  const integration = doc === undefined ? "ok" : integrationOf(structs, byClient, doc, details?.needs);
  if (integration === "never") return "refuse";
  let isWaiting = integration === "waits";
  if (doc !== undefined && !deletesKnownClocks(deletes, byClient, doc, integration === "ok", details?.needs)) isWaiting = true;
  const placement = rootPlacement(byClient, doc);
  // Attrs objects (block attrs, mark values) add one level and one value to what their attrs hold;
  // an atom embed `{ type, attrs, extra }` adds two levels and four values.
  const maxDepth = jsonLimits.depth + 2;
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    const content: unknown = struct.content;
    // The binding never writes subdocuments, and their options are JSON too.
    if (content instanceof Y.ContentDoc) return "refuse";
    if (content instanceof Y.ContentType) {
      const place = placement(struct);
      if (place === "nested") return "refuse";
      // A neighbour that is in neither the document nor the update: the type is placed once it arrives.
      if (place === "unknown") {
        if (integration === "ok") return "refuse";
        isWaiting = true;
      }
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
    // Slack for what wraps the values a reader counts. A mark's value or an atom's embed can hold
    // attrs and extra, each with its own budget of `nodes` (as in the engine): two budgets, plus the
    // values of the wrappers (a mark value and its extra object: 2; an embed with type, attrs and
    // extra: 4). Block attrs and extra are separate entries with one budget each.
    const wrapping = content instanceof Y.ContentEmbed ? 2 * jsonLimits.nodes + 4 : content instanceof Y.ContentFormat ? 2 * jsonLimits.nodes + 3 : jsonLimits.nodes + 3;
    for (const value of values) if (!isAcceptable(value, { nodes: wrapping }, maxDepth, isAttrs)) return "refuse";
  }
  return isWaiting ? "wait" : "apply";
}

type Struct = ReturnType<typeof Y.decodeUpdate>["structs"][number];

/**
 * The update's structs by client, each list sorted by clock. Undefined when a client is listed
 * twice or its clocks don't run on from struct to struct: Yjs keeps only the last block it reads
 * for a client, so a check over all of them could pass on structs Yjs never integrates.
 */
function structsByClient(structs: readonly Struct[]): Map<number, Struct[]> | undefined {
  const byClient = new Map<number, Struct[]>();
  for (const struct of structs) {
    const list = byClient.get(struct.id.client);
    if (list === undefined) {
      byClient.set(struct.id.client, [struct]);
      continue;
    }
    const last = list[list.length - 1]!;
    if (struct.id.clock !== last.id.clock + last.length) return undefined;
    list.push(struct);
  }
  return byClient;
}

/** The ids a struct needs placed before Yjs can integrate it: its origin, right origin and parent. */
function dependenciesOf(struct: Struct): Y.ID[] {
  if (!(struct instanceof Y.Item)) return [];
  const ids: Y.ID[] = [];
  if (struct.origin !== null) ids.push(struct.origin);
  if (struct.rightOrigin !== null) ids.push(struct.rightOrigin);
  if (struct.parent instanceof Y.ID) ids.push(struct.parent);
  return ids;
}

/**
 * Whether the update has a delete range of length zero. Yjs throws while applying one (after its
 * listeners have run) and never writes one, so it needs no document to refuse. Linear in the
 * number of ranges.
 */
function hasEmptyDeleteRange(deletes: ReturnType<typeof Y.decodeUpdate>["ds"]): boolean {
  for (const ranges of deletes.clients.values()) for (const range of ranges) if (range.len === 0) return true;
  return false;
}

/**
 * Whether every delete range of the update is for clocks that exist once the update is applied:
 * at or below the document's state for that client, or, when the whole update integrates at once
 * (`countsUpdate`), the larger of that and the end of that client's block in the update. When the
 * update waits, its block is not counted: it may start far above anything the document holds, and
 * Yjs would keep the range as pending and delete what that client writes later. Linear in the
 * number of ranges.
 */
function deletesKnownClocks(
  deletes: ReturnType<typeof Y.decodeUpdate>["ds"],
  byClient: ReadonlyMap<number, readonly Struct[]>,
  doc: Y.Doc,
  countsUpdate: boolean,
  needs?: Map<number, number>,
): boolean {
  let isKnown = true;
  for (const [client, ranges] of deletes.clients) {
    const list = byClient.get(client);
    const last = list?.[list.length - 1];
    const blockEnd = last === undefined ? 0 : last.id.clock + last.length;
    const state = Y.getState(doc.store, client);
    const known = Math.max(state, countsUpdate ? blockEnd : 0);
    for (const range of ranges) {
      const end = range.clock + range.len;
      if (end <= known) continue;
      isKnown = false;
      // A range inside the update's own block is met by applying the update, so it is not something to wait for.
      if (end > Math.max(state, blockEnd)) addNeed(needs, client, end);
    }
  }
  return isKnown;
}

/**
 * How Yjs would integrate the update into `doc`: `ok` when every struct integrates at once, leaving
 * none pending (each client's block starts at or below the document's state for that client, each
 * struct's dependencies are in the document or in the update, and none wait on each other in a
 * circle); `waits` when it would leave some pending because a block starts above the state or a
 * dependency is missing; `never` for what no later state can integrate: a circle, and a skip (a
 * gap the sender announced). Each struct and dependency is visited once, so the work is linear in
 * the update.
 */
function integrationOf(
  structs: readonly Struct[],
  byClient: ReadonlyMap<number, readonly Struct[]>,
  doc: Y.Doc,
  needs?: Map<number, number>,
): "ok" | "waits" | "never" {
  let waits = false;
  const previous = new Map<Struct, Struct>();
  for (const [client, list] of byClient) {
    if (list[0]!.id.clock > Y.getState(doc.store, client)) {
      waits = true;
      addNeed(needs, client, list[0]!.id.clock);
    }
    for (let i = 1; i < list.length; i++) previous.set(list[i]!, list[i - 1]!);
  }
  // 1: being visited, 2: done. A struct met again while visiting is part of a circle.
  const progress = new Map<Struct, 1 | 2>();
  const requiredBy = (struct: Struct): Struct[] | undefined => {
    if (!(struct instanceof Y.Item) && !(struct instanceof Y.GC)) return undefined;
    const required: Struct[] = [];
    // Yjs integrates a client's structs in clock order.
    const before = previous.get(struct);
    if (before !== undefined) required.push(before);
    for (const id of dependenciesOf(struct)) {
      if (Y.getState(doc.store, id.client) > id.clock) continue;
      const found = structAt(byClient.get(id.client) ?? [], id.clock);
      if (found === undefined) {
        waits = true;
        addNeed(needs, id.client, id.clock + 1);
      } else required.push(found);
    }
    return required;
  };
  const stack: Array<{ struct: Struct; needs: Struct[]; next: number }> = [];
  const enter = (struct: Struct): boolean => {
    const required = requiredBy(struct);
    if (required === undefined) return false;
    progress.set(struct, 1);
    stack.push({ struct, needs: required, next: 0 });
    return true;
  };
  for (const root of structs) {
    if (progress.has(root)) continue;
    if (!enter(root)) return "never";
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.next === frame.needs.length) {
        progress.set(frame.struct, 2);
        stack.pop();
        continue;
      }
      const needed = frame.needs[frame.next++]!;
      const state = progress.get(needed);
      if (state === 1) return "never";
      if (state === undefined && !enter(needed)) return "never";
    }
  }
  return waits ? "waits" : "ok";
}

/**
 * Tells whether a decoded item's parent is a root type. Yjs writes the parent only for an item
 * with no neighbour; otherwise the item shares its neighbour's parent, so this follows neighbours
 * the way Yjs resolves them: from `doc` when it already has that clock (Yjs skips the update's
 * copy), else from the update, but only while `doc` holds no pending structs. `root` and `nested`
 * are answers; `unknown` means a neighbour is in neither the document nor the update, so the item
 * can only be placed once it arrives. What can't be followed any other way (a neighbour cycle, a
 * parent given by id, the update's copy while the document holds pending structs) is `nested`.
 * Each struct is visited once over all calls, so the total work is linear.
 */
function rootPlacement(byClient: ReadonlyMap<number, readonly Struct[]>, doc: Y.Doc | undefined): (item: Y.Item) => "root" | "nested" | "unknown" {
  const find = (id: Y.ID): Struct | undefined | "blocked" => {
    // Without the document, a struct in the update may be one the receiver already has in
    // another form, so a neighbour can't be placed at all.
    if (doc === undefined) return "blocked";
    if (Y.getState(doc.store, id.client) > id.clock) {
      return structAt(doc.store.clients.get(id.client) as Struct[], id.clock);
    }
    // Only for a room that already holds pending structs (the check keeps new ones out): they
    // merge with the update's own ones for the same clocks, and which copy Yjs keeps is not ours
    // to predict, so place nothing then.
    if (doc.store.pendingStructs !== null) return "blocked";
    const inUpdate = byClient.get(id.client);
    return inUpdate === undefined ? undefined : structAt(inUpdate, id.clock);
  };
  const known = new Map<Struct, "root" | "nested" | "unknown">();
  return (item) => {
    const path = new Set<Struct>();
    let current: Struct | undefined = item;
    let answer: "root" | "nested" | "unknown" = "nested";
    for (;;) {
      if (current === undefined) {
        answer = "unknown";
        break;
      }
      if (path.has(current)) break;
      const seen = known.get(current);
      if (seen !== undefined) {
        answer = seen;
        break;
      }
      // A neighbour that was deleted and collected: Yjs drops the item instead of placing it.
      if (current instanceof Y.GC) {
        answer = "root";
        break;
      }
      if (!(current instanceof Y.Item)) break;
      path.add(current);
      const parent: unknown = current.parent;
      if (typeof parent === "string") {
        answer = "root";
        break;
      }
      if (parent instanceof Y.AbstractType) {
        answer = parent._item === null ? "root" : "nested";
        break;
      }
      if (parent instanceof Y.ID) break;
      const neighbour: Y.ID | null = current.origin ?? current.rightOrigin;
      if (neighbour === null) break;
      const next = find(neighbour);
      if (next === "blocked") break;
      current = next;
    }
    for (const struct of path) known.set(struct, answer);
    return answer;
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
