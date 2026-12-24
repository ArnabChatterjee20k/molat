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
  | { readonly kind: "end"; readonly block?: BlockId; readonly holds?: Hold };

/** On an end marker: the text of another block is shown here (see line-places.ts). */
export interface Hold {
  readonly block: BlockId;
  /** Tells this marker apart from others that hold the same block: its entry names the one that counts. */
  readonly token: string;
  /** Where that text is: its shared text and boundary. For when someone removes the block, and with it the entry that says so. */
  readonly place?: { readonly text: string; readonly token: string };
}

export interface Segment {
  /** Null only for the first segment: text before any boundary, which no block shows. */
  readonly boundary: Boundary | null;
  readonly units: readonly Unit[];
  /** Content length in Molat offsets: text in UTF-16 units, 1 per atom. End markers do not count. */
  readonly length: number;
  /** Length in the Y.Text: boundary, content and end markers. */
  readonly size: number;
  /** The blocks its end markers name, in order (see `joinEmbed`). */
  readonly named: readonly BlockId[];
  /** Those of them with text after their marker. */
  readonly joined: readonly BlockId[];
  /** Whether it has text before the first of those markers. */
  readonly startsWithText: boolean;
  /** What its end markers hold, in order: nearly always none. */
  readonly holds: readonly Hold[];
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
  /** The segment before the change of each boundary token whose segment the change replaced, added or removed (undefined: none). */
  readonly before: ReadonlyMap<string, Segment | undefined>;
  /** Ordinal of the first segment the change can have replaced: the segments before it are as they were. */
  readonly from: number;
  /** Ordinal just past the segments the change put in place of those it replaced. */
  readonly to: number;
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

/** An end marker where the text of a joined block starts: it says whose text it was (see joined-text.ts). */
export function joinEmbed(block: BlockId): { readonly end: true; readonly block: BlockId } {
  return { end: true, block };
}

/** An end marker where the text of a block joined from elsewhere is shown (see line-places.ts). */
export function holdEmbed({ block, token, place }: Hold): { readonly end: true; readonly holds: BlockId; readonly at: string; readonly text?: string; readonly start?: string } {
  return { end: true, holds: block, at: token, ...(place === undefined ? {} : { text: place.text, start: place.token }) };
}

export function boundaryEmbed(boundary: Boundary): BoundaryEmbed {
  return { block: boundary.block, boundary: boundary.token };
}

function asBoundary(embed: object): Boundary | undefined {
  // A peer can store null as an embed.
  const { block, boundary } = (embed ?? {}) as Partial<BoundaryEmbed>;
  return typeof block === "string" && typeof boundary === "string" ? { block, token: boundary } : undefined;
}

function isEnd(embed: object): boolean {
  return (embed as { end?: unknown } | null)?.end === true;
}

/** Whether an insert is a boundary or an end marker: segments keep no attributes for them. */
export function isMarker(insert: string | object): boolean {
  return typeof insert === "object" && insert !== null && (asBoundary(insert) !== undefined || isEnd(insert));
}

type Item =
  | { readonly kind: "boundary"; readonly boundary: Boundary }
  | { readonly kind: "end"; readonly block?: BlockId; readonly holds?: Hold }
  | Piece;

const noHolds: readonly Hold[] = [];

const emptyLead: Segment = { boundary: null, units: [], length: 0, size: 0, named: [], joined: [], startsWithText: false, holds: noHolds };

function sizeOf(item: Item | Unit): number {
  return item.kind === "text" ? item.text.length : 1;
}

export function withAttributes(attributes: Attributes, changes: Attributes | undefined): Attributes {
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
  const named: BlockId[] = [];
  // How many of them have text after them.
  let followed = 0;
  let startsWithText = false;
  let holds: Hold[] | undefined;
  for (const item of items) {
    if (item.kind === "boundary") continue;
    if (item.kind === "end") {
      units.push(item);
      if (item.block !== undefined) named.push(item.block);
      if (item.holds !== undefined) (holds ??= []).push(item.holds);
      continue;
    }
    if (named.length === 0) startsWithText = true;
    followed = named.length;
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
  return { boundary, units, length, size: (boundary === null ? 0 : 1) + length + markers, named, joined: named.slice(0, followed), startsWithText, holds: holds ?? noHolds };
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

/** A segment being put together from whole stretches of others. It ends up as `buildSegment` makes it from their items. */
class SegmentBuilder {
  private units: Unit[] = [];
  private readonly named: BlockId[] = [];
  private length = 0;
  private markers = 0;
  /** How many of `named` have text after them. */
  private followed = 0;
  private startsWithText = false;
  private holds: Hold[] | undefined;
  private readonly boundary: Boundary | null;

  constructor(boundary: Boundary | null) {
    this.boundary = boundary;
  }

  private count(unit: Unit): void {
    if (unit.kind === "end") {
      this.markers++;
      if (unit.block !== undefined) this.named.push(unit.block);
      if (unit.holds !== undefined) (this.holds ??= []).push(unit.holds);
      return;
    }
    if (this.named.length === 0) this.startsWithText = true;
    this.followed = this.named.length;
    this.length += sizeOf(unit);
  }

  add(unit: Unit): void {
    this.count(unit);
    const last = this.units[this.units.length - 1];
    if (unit.kind === "text" && last?.kind === "text" && sameAttributes(last.attributes, unit.attributes)) {
      this.units[this.units.length - 1] = { kind: "text", text: last.text + unit.text, attributes: last.attributes };
    } else this.units.push(unit);
  }

  /** Adds the units of a segment from `start` on. Only the first can join what is there. */
  addFrom(all: readonly Unit[], start: number): void {
    if (start === all.length) return;
    this.add(all[start]!);
    if (start + 1 === all.length) return;
    this.units = this.units.concat(all.slice(start + 1));
    for (let i = start + 1; i < all.length; i++) this.count(all[i]!);
  }

  finish(): Segment {
    const { boundary, units, length, named } = this;
    return { boundary, units, length, size: (boundary === null ? 0 : 1) + length + this.markers, named, joined: named.slice(0, this.followed), startsWithText: this.startsWithText, holds: this.holds ?? noHolds };
  }
}

/** Segments per chunk a `SegmentedText` aims for. */
const chunkTarget = 64;

/** A run of consecutive segments of a `SegmentedText`. */
interface Chunk {
  readonly segments: Segment[];
  /** Sum of the segments' sizes. */
  size: number;
  /** Ordinal of the first segment, and Y.Text index where the chunk starts (see `SegmentedText.refresh`). */
  first: number;
  start: number;
}

export class SegmentedText {
  // The segments in Y.Text order, in chunks of about `chunkTarget`. A change rewrites only the
  // chunks it touches, and finding a segment's ordinal or Y.Text index walks the chunks and one
  // chunk's segments, so many edits of one long shared text stay near-linear (#195).
  private chunks: Chunk[] = [{ segments: [emptyLead], size: 0, first: 0, start: 0 }];
  private chunkOf = new Map<Segment, Chunk>([[emptyLead, this.chunks[0]!]]);
  private count = 1;
  /** Whether the chunks' `first` and `start` are out of date. */
  private stale = false;
  /** `all()`, until the next change. */
  private flat: Segment[] | null = null;
  private byToken = new Map<string, Segment>();
  /** How many segments have each boundary token (more than one only from a broken or hostile peer). */
  private tokenCounts = new Map<string, number>();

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

  /** All segments in Y.Text order. Linear the first time after a change. */
  all(): readonly Segment[] {
    return (this.flat ??= this.chunks.flatMap((chunk) => chunk.segments));
  }

  /** How many segments there are, the first one (no boundary) included. */
  get segmentCount(): number {
    return this.count;
  }

  /** The segment at an ordinal (see `ordinal`). */
  at(ordinal: number): Segment | undefined {
    if (!(ordinal >= 0 && ordinal < this.count)) return undefined;
    const chunk = this.chunks[this.chunkIndexAt(ordinal)]!;
    return chunk.segments[ordinal - chunk.first];
  }

  /** Index of a segment in Y.Text order (-1 when it is not in the text); compares where two segments sit. */
  ordinal(segment: Segment): number {
    const chunk = this.chunkOf.get(segment);
    if (chunk === undefined) return -1;
    this.refresh();
    return chunk.first + chunk.segments.indexOf(segment);
  }

  /** Length of the whole Y.Text. */
  get size(): number {
    this.refresh();
    const last = this.chunks[this.chunks.length - 1]!;
    return last.start + last.size;
  }

  /** Y.Text index where a segment starts (at its boundary). */
  startOf(segment: Segment): number {
    const chunk = this.chunkOf.get(segment);
    if (chunk !== undefined) {
      this.refresh();
      let at = chunk.start;
      for (const each of chunk.segments) {
        if (each === segment) return at;
        at += each.size;
      }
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

  /**
   * Y.Text index where a boundary for `block` goes to take the text from a content offset on: after the end
   * markers there, but before the names of the blocks whose text it takes. If one of them is `block` (an undone
   * join), right before that. There is a name on each side of a joined block's old boundary (see joined-text.ts),
   * so the new one comes before the old, and text someone types right after the old one at the same time after it.
   * The name of `owner`, the block that has the segment, stays with it: it can be what makes the segment its own.
   * A marker that shows another block's text (`isShown`) is before that text, so the new boundary comes before it too.
   */
  indexBefore(segment: Segment, offset: number, block: BlockId, owner: BlockId, isShown: (hold: Hold) => boolean = () => false): number {
    let at = this.indexIn(segment, offset);
    let before = 0;
    let firstName: number | undefined;
    for (const unit of segment.units) {
      if (before > offset) break;
      if (unit.kind !== "end") before += sizeOf(unit);
      else if (before === offset) {
        if (unit.block === block) return at;
        if (unit.holds !== undefined && isShown(unit.holds)) return firstName ?? at;
        firstName = unit.block === undefined || unit.block === owner ? undefined : (firstName ?? at);
        at++;
      }
    }
    return firstName ?? at;
  }

  /** Whether an end marker of a segment before a Y.Text index names `block`. */
  isNamedBefore(segment: Segment, index: number, block: BlockId): boolean {
    let at = this.startOf(segment) + (segment.boundary === null ? 0 : 1);
    for (const unit of segment.units) {
      if (at >= index) return false;
      if (unit.kind === "end" && unit.block === block) return true;
      at += unit.kind === "end" ? 1 : sizeOf(unit);
    }
    return false;
  }

  /** Which segment a Y.Text index (a place between items) falls in, and the content offset there. An index right before a boundary belongs to the segment before it. */
  pointAt(index: number): { segment: Segment; offset: number } | undefined {
    const chunk = this.chunks[this.chunkIndexEndingAtOrAfter(index)];
    if (chunk === undefined) return undefined;
    let start = chunk.start;
    for (const segment of chunk.segments) {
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

  /**
   * Skips the segments a leading plain retain of `ops` passes over whole, which stay as they are. The walk starts at the
   * last of them (kept unless content after a deleted boundary joins it), so its cost follows the change, not the text
   * before it. Returns that one's ordinal.
   */
  private passOver(ops: DeltaOp[]): number {
    const leading = ops[0];
    if (leading === undefined || !isPlainRetain(leading) || this.at(0)!.size > 0) return 0;
    const base = this.ordinalEndingAfter(leading.retain) - 1;
    if (base < 1) return 0;
    ops[0] = { retain: leading.retain - this.startOf(this.at(base)!) };
    return base;
  }

  /**
   * `apply` for the editor's own edit, where nobody asks what became of each unit. A line that many others were joined
   * into has a marker for each, so an edit there takes over the units it leaves alone as they are.
   */
  edit(delta: readonly DeltaOp[]): Pick<TextChange, "from" | "to" | "consumed"> & { readonly built: readonly Segment[] } {
    const ops = joinedRetains(delta);
    const applied = (): ReturnType<SegmentedText["edit"]> => {
      const { from, to, consumed, rebuilt } = this.apply(delta);
      return { from, to, consumed, built: [...rebuilt.keys()] };
    };
    if (ops.some((op) => "retain" in op && op.attributes !== undefined)) return applied();
    const base = this.passOver(ops);
    const out: Segment[] = [];
    const built = new Set<Segment>();
    const consumed = new Set<Segment>();
    let next = base > 0 ? base : this.at(0)!.boundary === null && this.at(0)!.size === 0 ? 1 : 0;
    /** What is left of the segment being taken apart: from `unit` on (-1: its boundary), without the first `cut` characters of that. */
    let rest: Segment | undefined;
    let unit = 0;
    let cut = 0;
    let builder: SegmentBuilder | null = null;

    const take = (): void => {
      rest = this.at(next++);
      if (rest === undefined) throw new RangeError("sync: a text change goes past the end of the shared text");
      consumed.add(rest);
      unit = rest.boundary === null ? 0 : -1;
      cut = 0;
    };
    const close = (): void => {
      if (builder === null) return;
      const segment = builder.finish();
      out.push(segment);
      built.add(segment);
      builder = null;
    };
    const open = (boundary: Boundary): void => {
      close();
      builder = new SegmentBuilder(boundary);
    };
    /** Where content goes: right after a deleted boundary, it joins the segment before that. */
    const current = (): SegmentBuilder => {
      if (builder !== null) return builder;
      const last = out.pop();
      builder = new SegmentBuilder(last?.boundary ?? null);
      if (last !== undefined) {
        if (!built.delete(last)) consumed.add(last);
        builder.addFrom(last.units, 0);
      }
      return builder;
    };
    /** Goes past `size` of what is left, keeping it or not. False where that cuts a character in two. */
    const pass = (size: number, isKept: boolean): boolean => {
      let remaining = size;
      while (remaining > 0) {
        if (rest === undefined || unit === rest.units.length) {
          const segment = this.at(next);
          if (segment !== undefined && segment.boundary !== null && isKept && segment.size <= remaining) {
            // Untouched segment: keep it as it is.
            close();
            out.push(segment);
            next++;
            remaining -= segment.size;
          } else take();
          continue;
        }
        if (unit === -1) {
          if (isKept) open(rest.boundary!);
          unit = 0;
          remaining--;
          continue;
        }
        const each = rest.units[unit]!;
        const left = sizeOf(each) - cut;
        const step = Math.min(left, remaining);
        if (each.kind === "text" && step < left && isHighSurrogate(each.text.charCodeAt(cut + step - 1)) && isLowSurrogate(each.text.charCodeAt(cut + step))) return false;
        if (isKept) current().add(each.kind === "text" && step < each.text.length ? { ...each, text: each.text.slice(cut, cut + step) } : each);
        remaining -= step;
        cut += step;
        if (step < left) continue;
        unit++;
        cut = 0;
      }
      return true;
    };
    const keepRest = (): void => {
      if (rest === undefined || unit === rest.units.length) return;
      const each = rest.units[unit]!;
      if (each.kind === "text" && cut > 0) {
        current().add({ ...each, text: each.text.slice(cut) });
        unit++;
      }
      current().addFrom(rest.units, unit);
    };

    for (const op of ops) {
      if ("insert" in op) {
        const item = newItem(op.insert, op.attributes);
        if (item.kind === "boundary") open(item.boundary);
        else current().add(item.kind === "text" ? { kind: "text", text: item.text, attributes: item.attributes } : item.kind === "atom" ? { kind: "atom", embed: item.embed, attributes: item.attributes } : item);
        continue;
      }
      // Nothing has changed yet, and `apply` knows what becomes of the two halves of a character.
      if (!("retain" in op ? pass(op.retain, true) : pass(op.delete, false))) return applied();
    }
    keepRest();
    // The rest is unchanged, except that the first segment left joins an open one when it has no boundary.
    if (next < this.count && this.at(next)!.boundary === null) {
      take();
      keepRest();
    }
    close();
    this.replace(base, next, out, consumed, built);
    return { from: base, to: base + out.length, consumed, built: [...built] };
  }

  /** Applies a Y.Text delta (a change event's, or one about to be applied to the Y.Text). */
  apply(delta: readonly DeltaOp[]): TextChange {
    const ops = joinedRetains(delta);
    const base = this.passOver(ops);
    const out: Segment[] = [];
    const built = new Map<Segment, Item[]>();
    const consumed = new Set<Segment>();
    // An empty first segment has no position of its own; inserts at index 0 go before it.
    let next = base > 0 ? base : this.at(0)!.boundary === null && this.at(0)!.size === 0 ? 1 : 0;
    /** What is left of the segment being taken apart, last item first. */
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
      const segment = this.at(next++);
      if (segment === undefined) throw new RangeError("sync: a text change goes past the end of the shared text");
      consumed.add(segment);
      queue = itemsOf(segment).reverse();
    };

    for (const op of ops) {
      if ("insert" in op) {
        emit(newItem(op.insert, op.attributes));
        continue;
      }
      const isDelete = "delete" in op;
      const changes = "retain" in op ? op.attributes : undefined;
      let remaining = isDelete ? op.delete : op.retain;
      while (remaining > 0) {
        if (queue.length === 0) {
          const segment = this.at(next);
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
        let item = queue.pop()!;
        if (sizeOf(item) > remaining) {
          const [head, ...rest] = splitItem(item, remaining);
          item = head!;
          queue.push(...rest.reverse());
        }
        remaining -= sizeOf(item);
        if (isDelete) continue;
        if (changes !== undefined && (item.kind === "text" || item.kind === "atom")) {
          item = { ...item, attributes: withAttributes(item.attributes, changes) };
        }
        emit(item);
      }
    }
    for (const item of queue.reverse()) emit(item);
    queue = [];
    // The rest is unchanged, except that the first segment left joins an open builder when it has no boundary.
    if (next < this.count && this.at(next)!.boundary === null) take();
    for (const item of queue.reverse()) emit(item);
    close();
    const before = this.replace(base, next, out, consumed, built);
    const rebuilt = new Map<Segment, readonly Piece[]>();
    for (const [segment, items] of built) rebuilt.set(segment, items.filter((item): item is Piece => item.kind === "text" || item.kind === "atom"));
    return { rebuilt, consumed, before, from: base, to: base + out.length };
  }

  /** Puts `out` in place of the segments from `base` up to `next`, and brings the tokens up to date. Returns the segment each changed token had. */
  private replace(base: number, next: number, out: Segment[], consumed: ReadonlySet<Segment>, built: { has(segment: Segment): boolean }): Map<string, Segment | undefined> {
    if (base === 0) {
      // The text's first segment has no boundary.
      const first = out.length > 0 ? out[0] : this.at(next);
      if (first?.boundary !== null) out.unshift(emptyLead);
    }
    this.splice(base, next - base, out);

    // A token seen twice (only a hostile or broken peer writes that) belongs to its first
    // segment in text order, whatever order the boundaries arrived in, as `from` reads it.
    // Net changes only: V8 slows down on a Map whose same key is deleted and set again over and over.
    const steps = new Map<string, number>();
    const fresh = new Map<string, Segment>();
    for (const segment of consumed) if (segment.boundary !== null) steps.set(segment.boundary.token, (steps.get(segment.boundary.token) ?? 0) - 1);
    for (const segment of out) {
      if (segment.boundary === null || !built.has(segment)) continue;
      steps.set(segment.boundary.token, (steps.get(segment.boundary.token) ?? 0) + 1);
      if (!fresh.has(segment.boundary.token)) fresh.set(segment.boundary.token, segment);
    }
    const before = new Map<string, Segment | undefined>();
    let isAmbiguous = false;
    for (const [token, step] of steps) {
      const current = this.byToken.get(token);
      before.set(token, current);
      const count = (this.tokenCounts.get(token) ?? 0) + step;
      if (step !== 0) {
        if (count > 0) this.tokenCounts.set(token, count);
        else this.tokenCounts.delete(token);
      }
      if (count <= 0) this.byToken.delete(token);
      else if (count > 1) isAmbiguous = true;
      else if (current === undefined || consumed.has(current)) {
        const segment = fresh.get(token);
        if (segment !== undefined) this.byToken.set(token, segment);
        else isAmbiguous = true;
      }
    }
    if (isAmbiguous) {
      this.byToken = new Map();
      for (const segment of this.all()) if (segment.boundary !== null && !this.byToken.has(segment.boundary.token)) this.byToken.set(segment.boundary.token, segment);
    }
    return before;
  }

  /** Brings the chunks' `first` and `start` up to date. Linear in the number of chunks. */
  private refresh(): void {
    if (!this.stale) return;
    let first = 0;
    let start = 0;
    for (const chunk of this.chunks) {
      chunk.first = first;
      chunk.start = start;
      first += chunk.segments.length;
      start += chunk.size;
    }
    this.stale = false;
  }

  /** Index of the chunk that holds an ordinal (0 <= ordinal < count). */
  private chunkIndexAt(ordinal: number): number {
    this.refresh();
    let low = 0;
    let high = this.chunks.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.chunks[mid]!.first <= ordinal) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  /** Index of the first chunk that ends at or after a Y.Text index (the chunk count when none does). */
  private chunkIndexEndingAtOrAfter(index: number): number {
    this.refresh();
    let low = 0;
    let high = this.chunks.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const chunk = this.chunks[mid]!;
      if (chunk.start + chunk.size < index) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** Ordinal of the first segment that ends after a Y.Text index (the segment count when none does). */
  private ordinalEndingAfter(index: number): number {
    const found = this.chunkIndexEndingAtOrAfter(index + 1);
    const chunk = this.chunks[found];
    if (chunk === undefined) return this.count;
    let end = chunk.start;
    for (let i = 0; i < chunk.segments.length; i++) {
      end += chunk.segments[i]!.size;
      if (end > index) return chunk.first + i;
    }
    return chunk.first + chunk.segments.length;
  }

  /** Replaces `removed` segments from ordinal `from` with `inserted`, rewriting only the chunks that hold them. */
  private splice(from: number, removed: number, inserted: readonly Segment[]): void {
    let firstChunk = this.chunkIndexAt(Math.max(0, Math.min(from, this.count - 1)));
    let lastChunk = removed > 0 ? this.chunkIndexAt(from + removed - 1) : firstChunk;
    this.count += inserted.length - removed;
    this.stale = true;
    this.flat = null;
    const only = this.chunks[firstChunk]!;
    const length = only.segments.length - removed + inserted.length;
    if (firstChunk === lastChunk && length <= 2 * chunkTarget && (length >= chunkTarget / 2 || this.chunks.length === 1)) {
      // Within one chunk that stays a fit size: change it in place.
      const gone = only.segments.splice(from - only.first, removed, ...inserted);
      const kept = new Set(inserted);
      for (const segment of gone) {
        if (!kept.has(segment)) this.chunkOf.delete(segment);
        only.size -= segment.size;
      }
      for (const segment of inserted) {
        this.chunkOf.set(segment, only);
        only.size += segment.size;
      }
      return;
    }
    const region = this.chunks.slice(firstChunk, lastChunk + 1).flatMap((chunk) => chunk.segments);
    const offset = from - this.chunks[firstChunk]!.first;
    const kept = new Set(inserted);
    for (let i = offset; i < offset + removed; i++) if (!kept.has(region[i]!)) this.chunkOf.delete(region[i]!);
    let segments = region.slice(0, offset).concat(inserted, region.slice(offset + removed));
    // A small run joins a neighbouring chunk, so there are about count / chunkTarget chunks.
    if (segments.length < chunkTarget / 2) {
      if (lastChunk + 1 < this.chunks.length) segments = segments.concat(this.chunks[++lastChunk]!.segments);
      else if (firstChunk > 0) segments = this.chunks[--firstChunk]!.segments.concat(segments);
    }
    const pieces = segments.length <= 2 * chunkTarget ? 1 : Math.ceil(segments.length / chunkTarget);
    const isWhole = firstChunk === 0 && lastChunk === this.chunks.length - 1;
    const chunks: Chunk[] = [];
    for (let piece = 0; piece < pieces; piece++) {
      const run = segments.slice(Math.floor((piece * segments.length) / pieces), Math.floor(((piece + 1) * segments.length) / pieces));
      // No empty chunks, but always one chunk.
      if (run.length === 0 && !isWhole) continue;
      let size = 0;
      for (const segment of run) size += segment.size;
      const chunk: Chunk = { segments: run, size, first: 0, start: 0 };
      for (const segment of run) this.chunkOf.set(segment, chunk);
      chunks.push(chunk);
    }
    this.chunks = this.chunks.slice(0, firstChunk).concat(chunks, this.chunks.slice(lastChunk + 1));
  }
}

/**
 * `delta` with plain retains next to each other joined, and a trailing one left out (it changes
 * nothing). Every place a retain then ends is one the change cuts in the Y.Text too (see `splitItem`).
 */
export function joinedRetains(delta: readonly DeltaOp[]): DeltaOp[] {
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
  if (isEnd(insert)) {
    const { block, holds, at, text, start } = insert as { block?: unknown; holds?: unknown; at?: unknown; text?: unknown; start?: unknown };
    const place = typeof text === "string" && typeof start === "string" ? { place: { text, token: start } } : {};
    return {
      kind: "end",
      ...(typeof block === "string" ? { block } : {}),
      ...(typeof holds === "string" && typeof at === "string" ? { holds: { block: holds, token: at, ...place } } : {}),
    };
  }
  return { kind: "atom", embed: insert, attributes: cleanAttributes(attributes), origin: null };
}
