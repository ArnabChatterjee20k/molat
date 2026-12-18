// The shared Y.Text that holds every text block's content, kept as a list of segments.
// A segment is a boundary embed naming a block, that block's content, and end markers.
// Applying a Y.Text delta updates the list and says where each unit of content came from,
// which is what turns one shared-text change into per-block Molat operations.
import type { BlockId } from "@molat/engine";
import { canonicalJson } from "./layout.ts";
import { isHighSurrogate, isLowSurrogate } from "./peer-json.ts";

export type Attributes = Readonly<Record<string, unknown>>;

/** The block a segment belongs to. `token` tells this boundary apart from older ones of the same block. */
export interface Boundary {
  readonly block: BlockId;
  readonly token: string;
}

/** One unit of a segment after its boundary: a run of text, an inline atom, or an end marker. */
export type Unit =
  | { readonly kind: "text"; readonly text: string; readonly attributes: Attributes }
  | { readonly kind: "atom"; readonly embed: object; readonly attributes: Attributes }
  | { readonly kind: "end" };

export interface Segment {
  /** Null only for the first segment: text before any boundary, which no block shows. */
  readonly boundary: Boundary | null;
  readonly units: readonly Unit[];
  /** Content length in Molat offsets: text in UTF-16 units, 1 per atom. End markers do not count. */
  readonly length: number;
  /** Length in the Y.Text: boundary, content and end markers. */
  readonly size: number;
}

/** Where a content unit of a rebuilt segment was before the change: a segment and an offset in it. */
export interface Origin {
  readonly segment: Segment;
  readonly offset: number;
  readonly attributes: Attributes;
}

/** A content unit of a rebuilt segment (never an end marker), with its origin, or null when it is new. */
export type Piece = Exclude<Unit, { kind: "end" }> & { readonly origin: Origin | null };

export interface TextChange {
  /** Segments the change built, each with its content pieces in order. */
  readonly rebuilt: ReadonlyMap<Segment, readonly Piece[]>;
  /** Segments the change took apart. A segment not in here is unchanged. */
  readonly consumed: ReadonlySet<Segment>;
  /** Each boundary token's segment before the change. */
  readonly before: ReadonlyMap<string, Segment>;
}

export type DeltaOp =
  | { readonly insert: string | object; readonly attributes?: Attributes }
  | { readonly retain: number; readonly attributes?: Attributes }
  | { readonly delete: number };

/** Embed that starts a block's segment. */
export interface BoundaryEmbed {
  readonly block: BlockId;
  readonly boundary: string;
}

/** Embed after a block's content. Insertions after a block go after it, typing at the end goes before it. */
export const endEmbed = { end: true } as const;

export function boundaryEmbed(boundary: Boundary): BoundaryEmbed {
  return { block: boundary.block, boundary: boundary.token };
}

function asBoundary(embed: object): Boundary | undefined {
  const { block, boundary } = embed as Partial<BoundaryEmbed>;
  return typeof block === "string" && typeof boundary === "string" ? { block, token: boundary } : undefined;
}

function isEnd(embed: object): boolean {
  return (embed as { end?: unknown }).end === true;
}

type Item =
  | { readonly kind: "boundary"; readonly boundary: Boundary }
  | { readonly kind: "end" }
  | Piece;

const emptyLead: Segment = { boundary: null, units: [], length: 0, size: 0 };

function sizeOf(item: Item | Unit): number {
  return item.kind === "text" ? item.text.length : 1;
}

function withAttributes(attributes: Attributes, changes: Attributes | undefined): Attributes {
  if (changes === undefined) return attributes;
  const next: Record<string, unknown> = { ...attributes };
  for (const [key, value] of Object.entries(changes)) {
    // Keys come from peers: never let one set the prototype.
    if (key === "__proto__") continue;
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

export function sameAttributes(a: Attributes, b: Attributes): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => key in b && canonicalJson(a[key]) === canonicalJson(b[key]));
}

function cleanAttributes(attributes: Attributes | undefined): Attributes {
  return withAttributes({}, attributes);
}

/** The items of a segment, each content unit tagged with where it is now. */
function itemsOf(segment: Segment): Item[] {
  const items: Item[] = [];
  if (segment.boundary !== null) items.push({ kind: "boundary", boundary: segment.boundary });
  let offset = 0;
  for (const unit of segment.units) {
    if (unit.kind === "end") {
      items.push(unit);
      continue;
    }
    items.push({ ...unit, origin: { segment, offset, attributes: unit.attributes } });
    offset += sizeOf(unit);
  }
  return items;
}

function buildSegment(boundary: Boundary | null, items: readonly Item[]): Segment {
  const units: Unit[] = [];
  let length = 0;
  for (const item of items) {
    if (item.kind === "boundary") continue;
    if (item.kind === "end") {
      units.push({ kind: "end" });
      continue;
    }
    length += sizeOf(item);
    const last = units[units.length - 1];
    if (item.kind === "text" && last?.kind === "text" && sameAttributes(last.attributes, item.attributes)) {
      units[units.length - 1] = { kind: "text", text: last.text + item.text, attributes: last.attributes };
    } else if (item.kind === "text") {
      units.push({ kind: "text", text: item.text, attributes: item.attributes });
    } else {
      units.push({ kind: "atom", embed: item.embed, attributes: item.attributes });
    }
  }
  const markers = units.length - units.filter((unit) => unit.kind !== "end").length;
  return { boundary, units, length, size: (boundary === null ? 0 : 1) + length + markers };
}

/**
 * Splits an item after `size` Y.Text units, into parts whose sizes up to the cut add up to `size`.
 * Only text runs are ever split. A cut between the halves of a surrogate pair replaces each half
 * with U+FFFD, as Yjs does when it splits a stored string there (`ContentString.splice`); the
 * replacements are new content, so whoever reads the change sees the text change.
 */
function splitItem(item: Item, size: number): Piece[] {
  if (item.kind !== "text") throw new Error("sync: cannot split a non-text item");
  const { text, origin } = item;
  const part = (from: number, to: number): Piece => ({ ...item, text: text.slice(from, to), origin: origin === null || from === 0 ? origin : { ...origin, offset: origin.offset + from } });
  if (!isHighSurrogate(text.charCodeAt(size - 1)) || !isLowSurrogate(text.charCodeAt(size))) return [part(0, size), part(size, text.length)];
  const replacement = (): Piece => ({ kind: "text", text: "\uFFFD", attributes: item.attributes, origin: null });
  return [part(0, size - 1), replacement(), replacement(), part(size + 1, text.length)].filter((piece) => piece.kind !== "text" || piece.text.length > 0);
}

/** A segment's content as pieces that came from nowhere: all of it is new to whoever reads them. */
export function piecesOf(segment: Segment): Piece[] {
  const pieces: Piece[] = [];
  for (const unit of segment.units) if (unit.kind !== "end") pieces.push({ ...unit, origin: null });
  return pieces;
}

export class SegmentedText {
  private segments: Segment[] = [emptyLead];
  private byToken = new Map<string, Segment>();

  /** Reads a whole Y.Text delta (from `toDelta()`). */
  static from(delta: readonly DeltaOp[]): SegmentedText {
    const text = new SegmentedText();
    text.apply(delta);
    return text;
  }

  /** The current segment of a boundary token. */
  segmentOf(token: string): Segment | undefined {
    return this.byToken.get(token);
  }

  /** Each boundary token's segment. */
  segmentsByToken(): ReadonlyMap<string, Segment> {
    return this.byToken;
  }

  /** All segments in Y.Text order. */
  all(): readonly Segment[] {
    return this.segments;
  }

  /** Index of a segment in Y.Text order; compares where two segments sit. Linear. */
  ordinal(segment: Segment): number {
    return this.segments.indexOf(segment);
  }

  /** Length of the whole Y.Text. Linear. */
  get size(): number {
    let size = 0;
    for (const segment of this.segments) size += segment.size;
    return size;
  }

  /** Y.Text index where a segment starts (at its boundary). Linear. */
  startOf(segment: Segment): number {
    let at = 0;
    for (const each of this.segments) {
      if (each === segment) return at;
      at += each.size;
    }
    throw new Error("sync: segment is not in the shared text");
  }

  /**
   * Y.Text index of a content offset in a segment: right after the offset-th content unit,
   * before any end marker that follows it. Offset 0 is right after the boundary.
   */
  indexIn(segment: Segment, offset: number): number {
    if (offset < 0 || offset > segment.length) throw new RangeError(`sync: offset ${offset} is outside the text (length ${segment.length})`);
    let at = this.startOf(segment) + (segment.boundary === null ? 0 : 1);
    let remaining = offset;
    for (const unit of segment.units) {
      if (remaining === 0) break;
      if (unit.kind === "end") {
        at += 1;
        continue;
      }
      const size = sizeOf(unit);
      const step = Math.min(size, remaining);
      at += step;
      remaining -= step;
    }
    return at;
  }

  /** Which segment a Y.Text index (a place between items) falls in, and the content offset there. An index right before a boundary belongs to the segment before it. */
  pointAt(index: number): { segment: Segment; offset: number } | undefined {
    let start = 0;
    for (const segment of this.segments) {
      const end = start + segment.size;
      if (index <= end) {
        let at = start + (segment.boundary === null ? 0 : 1);
        let offset = 0;
        for (const unit of segment.units) {
          if (at >= index) break;
          const step = Math.min(sizeOf(unit), index - at);
          if (unit.kind !== "end") offset += step;
          at += step;
        }
        return { segment, offset };
      }
      start = end;
    }
    return undefined;
  }

  /** Applies a Y.Text delta (a change event's, or one about to be applied to the Y.Text). */
  apply(delta: readonly DeltaOp[]): TextChange {
    const old = this.segments;
    const out: Segment[] = [];
    const built = new Map<Segment, Item[]>();
    const consumed = new Set<Segment>();
    // An empty first segment has no position of its own; inserts at index 0 go before it.
    let next = old[0]!.boundary === null && old[0]!.size === 0 ? 1 : 0;
    let queue: Item[] = [];
    let builder: { boundary: Boundary | null; items: Item[] } | null = null;

    const close = (): void => {
      if (builder === null) return;
      const segment = buildSegment(builder.boundary, builder.items);
      out.push(segment);
      built.set(segment, builder.items);
      builder = null;
    };
    const emit = (item: Item): void => {
      if (item.kind === "boundary") {
        close();
        builder = { boundary: item.boundary, items: [] };
        return;
      }
      if (builder === null) {
        // Content right after a deleted boundary joins the segment before it.
        const last = out.pop();
        if (last === undefined) {
          builder = { boundary: null, items: [] };
        } else if (built.has(last)) {
          builder = { boundary: last.boundary, items: built.get(last)! };
          built.delete(last);
        } else {
          consumed.add(last);
          builder = { boundary: last.boundary, items: itemsOf(last).filter((each) => each.kind !== "boundary") };
        }
      }
      builder.items.push(item);
    };
    const take = (): void => {
      const segment = old[next++];
      if (segment === undefined) throw new RangeError("sync: a text change goes past the end of the shared text");
      consumed.add(segment);
      queue = itemsOf(segment);
    };

    for (const op of joinedRetains(delta)) {
      if ("insert" in op) {
        emit(newItem(op.insert, op.attributes));
        continue;
      }
      const isDelete = "delete" in op;
      const changes = "retain" in op ? op.attributes : undefined;
      let remaining = isDelete ? op.delete : op.retain;
      while (remaining > 0) {
        if (queue.length === 0) {
          const segment = old[next];
          if (segment !== undefined && segment.boundary !== null && !isDelete && changes === undefined && segment.size <= remaining) {
            // Untouched segment: keep it as it is.
            close();
            out.push(segment);
            next++;
            remaining -= segment.size;
            continue;
          }
          take();
          continue;
        }
        let item = queue.shift()!;
        if (sizeOf(item) > remaining) {
          const [head, ...rest] = splitItem(item, remaining);
          item = head!;
          queue.unshift(...rest);
        }
        remaining -= sizeOf(item);
        if (isDelete) continue;
        if (changes !== undefined && (item.kind === "text" || item.kind === "atom")) {
          item = { ...item, attributes: withAttributes(item.attributes, changes) };
        }
        emit(item);
      }
    }
    for (const item of queue) emit(item);
    queue = [];
    // The rest is unchanged, except that the first segment left joins an open builder when it has no boundary.
    if (next < old.length && old[next]!.boundary === null) take();
    for (const item of queue) emit(item);
    close();
    while (next < old.length) out.push(old[next++]!);
    if (out[0]?.boundary !== null) out.unshift(emptyLead);
    this.segments = out;

    // A token seen twice (only a hostile or broken peer writes that) belongs to its first
    // segment in text order, whatever order the boundaries arrived in, as `from` reads it.
    const before = this.byToken;
    this.byToken = new Map();
    for (const segment of out) if (segment.boundary !== null && !this.byToken.has(segment.boundary.token)) this.byToken.set(segment.boundary.token, segment);
    const rebuilt = new Map<Segment, readonly Piece[]>();
    for (const [segment, items] of built) rebuilt.set(segment, items.filter((item): item is Piece => item.kind === "text" || item.kind === "atom"));
    return { rebuilt, consumed, before };
  }
}

/**
 * `delta` with plain retains next to each other joined, and a trailing one left out (it changes
 * nothing). Every place a retain then ends is one the change cuts in the Y.Text too (see `splitItem`).
 */
function joinedRetains(delta: readonly DeltaOp[]): DeltaOp[] {
  const ops: DeltaOp[] = [];
  for (const op of delta) {
    const last = ops[ops.length - 1];
    if (isPlainRetain(op) && last !== undefined && isPlainRetain(last)) ops[ops.length - 1] = { retain: last.retain + op.retain };
    else ops.push(op);
  }
  while (ops.length > 0 && isPlainRetain(ops[ops.length - 1]!)) ops.pop();
  return ops;
}

/** Whether an op only moves past content, changing nothing. */
export function isPlainRetain(op: DeltaOp): op is Extract<DeltaOp, { readonly retain: number }> {
  return "retain" in op && op.attributes === undefined;
}

function newItem(insert: string | object, attributes: Attributes | undefined): Item {
  if (typeof insert === "string") return { kind: "text", text: insert, attributes: cleanAttributes(attributes), origin: null };
  const boundary = asBoundary(insert);
  if (boundary !== undefined) return { kind: "boundary", boundary };
  if (isEnd(insert)) return { kind: "end" };
  return { kind: "atom", embed: insert, attributes: cleanAttributes(attributes), origin: null };
}
