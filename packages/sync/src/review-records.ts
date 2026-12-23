// Review marks (comments, suggested insertions and deletions) are stored by character id, not as
// Y.Text formatting. Formatting is a pair of boundary markers, so under concurrent edits it can
// spread to a peer's typing, be deleted with the text around it, or be put back by the marker Yjs
// writes after inserted text (#527). A record names the exact characters an operation applied to,
// by their Yjs item ids, which never change. LAYOUT.md describes the format.
import * as Y from "yjs";
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK } from "@molat/engine";
import { canonicalJson, isMarkKey, markTypeOfKey, textsKey } from "./layout.ts";
import { isHighSurrogate, isLowSurrogate, isPlainObject, reviewMarksKey, reviewRunsPerRecord } from "./peer-json.ts";
import type { Attributes, DeltaOp, Segment } from "./segments.ts";
import { isShownContent, noteHidden } from "./text-delta.ts";

export { reviewMarksKey };

/** Mark types stored as records. Every other mark stays Y.Text formatting. */
export const reviewMarkTypes: ReadonlySet<string> = new Set([COMMENT_MARK, INSERTION_MARK, DELETION_MARK]);

/**
 * Caps on reading records, which come from peers: id runs per record (a writer splits longer
 * lists), records and runs read, and mark values put on the pieces of one shared text (the size
 * of what reading it builds). Past a cap the rest is ignored, the same way on every replica.
 */
export const reviewLimits = { runsPerRecord: reviewRunsPerRecord, records: 200_000, runs: 500_000, work: 20_000 } as const;

/** Whether a formatting key stands for a review mark. */
export function isReviewKey(key: string): boolean {
  return isMarkKey(key) && reviewMarkTypes.has(markTypeOfKey(key));
}

export function reviewMarksOf(ydoc: Y.Doc): Y.Array<unknown> {
  return ydoc.getArray(reviewMarksKey);
}

/** One record as stored: a review mark's formatting key, its value (null removes it) and id runs. */
export interface ReviewRecord {
  readonly key: string;
  readonly value: unknown;
  /** Flat `[client, clock, length, ...]`. */
  readonly runs: readonly number[];
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A record a peer wrote, or undefined when it is not one this package writes. */
export function readRecord(value: unknown): ReviewRecord | undefined {
  if (!isPlainObject(value)) return undefined;
  const { key, runs } = value;
  const stored = Object.hasOwn(value, "value") ? value.value : undefined;
  if (typeof key !== "string" || !isReviewKey(key) || stored === undefined) return undefined;
  if (!Array.isArray(runs) || runs.length % 3 !== 0 || runs.length > 3 * reviewLimits.runsPerRecord) return undefined;
  for (let i = 0; i < runs.length; i += 3) {
    if (!isCount(runs[i]) || !isCount(runs[i + 1]) || !isCount(runs[i + 2]) || runs[i + 2] === 0) return undefined;
  }
  return { key, value: stored, runs: runs as number[] };
}

/** One id range a record applies to. */
export interface Span {
  readonly from: number;
  readonly to: number;
  /** The record's place in the array: a later record wins. */
  readonly order: number;
  readonly key: string;
  readonly value: unknown;
  /** `value` as canonical JSON, once worked out. */
  canonical?: string;
}

/** The records of a Y.Doc: their id runs by client, each list sorted by where it starts. */
export class ReviewIndex {
  private readonly byClient: ReadonlyMap<number, readonly Span[]>;

  private constructor(byClient: ReadonlyMap<number, readonly Span[]>) {
    this.byClient = byClient;
  }

  static readonly none = new ReviewIndex(new Map());

  static build(records: Y.Array<unknown>): ReviewIndex {
    const lists = new Map<number, Span[]>();
    let order = 0;
    let runCount = 0;
    for (const value of records) {
      if (order >= reviewLimits.records) break;
      const record = readRecord(value);
      order++;
      if (record === undefined) continue;
      const { key, value: stored, runs } = record;
      runCount += runs.length / 3;
      if (runCount > reviewLimits.runs) break;
      for (let i = 0; i < runs.length; i += 3) {
        const client = runs[i]!;
        const to = runs[i + 1]! + runs[i + 2]!;
        let list = lists.get(client);
        if (list === undefined) lists.set(client, (list = []));
        list.push({ from: runs[i + 1]!, to, order, key, value: stored });
      }
    }
    for (const spans of lists.values()) spans.sort((a, b) => a.from - b.from || a.order - b.order);
    return new ReviewIndex(lists);
  }

  get isEmpty(): boolean {
    return this.byClient.size === 0;
  }

  /** The spans of `client`, sorted by `from`. */
  spansOf(client: number): readonly Span[] | undefined {
    return this.byClient.get(client);
  }

  /**
   * The attributes of the characters `[clock, clock + length)` written by `client`, given their
   * formatting: each review mark a record names for a character takes the last such record's value.
   */
  pieces(client: number, clock: number, length: number, formatting: Attributes, budget: { work: number }): Piece[] {
    const spans = this.byClient.get(client);
    const [pieces] = spans === undefined ? [] : sweep(spans, [{ from: clock, to: clock + length, formatting }], budget);
    return pieces ?? [{ length, attributes: formatting }];
  }
}

/** A run of characters with the attributes they show. */
export interface Piece {
  length: number;
  readonly attributes: Attributes;
}

/** A binary heap: `isBefore(a, b)` when `a` comes out first. */
class Heap<T> {
  private readonly items: T[] = [];
  private readonly isBefore: (a: T, b: T) => boolean;

  constructor(isBefore: (a: T, b: T) => boolean) {
    this.isBefore = isBefore;
  }

  get size(): number {
    return this.items.length;
  }

  peek(): T | undefined {
    return this.items[0];
  }

  push(item: T): void {
    const items = this.items;
    let at = items.push(item) - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (!this.isBefore(items[at]!, items[parent]!)) break;
      [items[at], items[parent]] = [items[parent]!, items[at]!];
      at = parent;
    }
  }

  pop(): T | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length === 0 || last === undefined) return top;
    items[0] = last;
    let at = 0;
    for (;;) {
      const left = 2 * at + 1;
      const right = left + 1;
      let first = at;
      if (left < items.length && this.isBefore(items[left]!, items[first]!)) first = left;
      if (right < items.length && this.isBefore(items[right]!, items[first]!)) first = right;
      if (first === at) return top;
      [items[at], items[first]] = [items[first]!, items[at]!];
      at = first;
    }
  }
}

function canonicalOf(span: Span): string {
  return (span.canonical ??= span.value === null ? "\u0000removed" : canonicalJson(span.value));
}

/** One client's ids `[from, to)` to read, with the formatting their characters have. */
interface IdRange {
  readonly from: number;
  readonly to: number;
  readonly formatting: Attributes;
}

/**
 * The attributes of one client's `ranges` (sorted by `from`, not overlapping) under its `spans`
 * (sorted by `from`): for each review mark key, the value of the latest record covering the
 * character. One pass over both: each span enters and leaves two heaps once. A piece's attributes
 * are built again only when they would differ from the last ones built, across ranges too: text
 * typed one character at a time is one range and one record per character, all with the same
 * marks, and they share one attributes object, so the budget goes on distinct marks, not on
 * characters. Undefined for a range no span covers.
 */
function sweep(spans: readonly Span[], ranges: readonly IdRange[], budget: { work: number }): (Piece[] | undefined)[] {
  const result: (Piece[] | undefined)[] = new Array(ranges.length);
  const ending = new Heap<Span>((a, b) => a.to < b.to);
  const latest = new Map<string, Heap<Span>>();
  // Each key's value now, as canonical JSON and as stored (null: the mark is removed).
  const winners = new Map<string, string>();
  const shown = new Map<string, unknown>();
  const touched = new Set<string>();
  // The attributes built last, from `builtFormatting` and the winners then (`builtWinners`), and
  // the keys whose winner differs from then: while none does, those attributes are the ones.
  let built: Attributes | null = null;
  let builtFormatting: Attributes | null = null;
  let builtWinners = new Map<string, string>();
  const differs = new Set<string>();
  let next = 0;
  const enter = (span: Span): void => {
    ending.push(span);
    let heap = latest.get(span.key);
    if (heap === undefined) latest.set(span.key, (heap = new Heap<Span>((a, b) => a.order > b.order)));
    heap.push(span);
    touched.add(span.key);
  };
  /** Spans that start at or before `point` enter, those that end there leave; the winners follow. */
  const settle = (point: number): void => {
    while (next < spans.length && spans[next]!.from <= point) {
      const span = spans[next++]!;
      // Spans of ids in other texts, or between the ranges, end before this point.
      if (span.to > point) enter(span);
    }
    while (ending.size > 0 && ending.peek()!.to <= point) touched.add(ending.pop()!.key);
    for (const key of touched) {
      const heap = latest.get(key)!;
      while (heap.size > 0 && heap.peek()!.to <= point) heap.pop();
      const top = heap.peek();
      const now = top === undefined ? undefined : canonicalOf(top);
      if (winners.get(key) === now) continue;
      if (builtWinners.get(key) === now) differs.delete(key);
      else differs.add(key);
      if (top === undefined) {
        winners.delete(key);
        shown.delete(key);
      } else {
        winners.set(key, now!);
        shown.set(key, top.value);
      }
    }
    touched.clear();
  };
  const attributesOf = (formatting: Attributes): Attributes => {
    if (shown.size === 0) return formatting;
    if (built !== null && builtFormatting === formatting && differs.size === 0) return built;
    budget.work -= shown.size + 1;
    const attributes: Record<string, unknown> = { ...formatting };
    // Keys are review mark keys (see readRecord), never a name objects inherit.
    for (const [key, value] of shown) {
      if (value === null) delete attributes[key];
      else attributes[key] = value;
    }
    built = attributes;
    builtFormatting = formatting;
    builtWinners = new Map(winners);
    differs.clear();
    return attributes;
  };
  for (let r = 0; r < ranges.length && budget.work > 0; r++) {
    const { from, to, formatting } = ranges[r]!;
    settle(from);
    if (shown.size === 0 && (next >= spans.length || spans[next]!.from >= to)) continue;
    const pieces: Piece[] = [];
    let point = from;
    while (point < to) {
      if (budget.work <= 0) {
        pieces.push({ length: to - point, attributes: formatting });
        break;
      }
      const stop = Math.min(next < spans.length ? spans[next]!.from : to, ending.size > 0 ? ending.peek()!.to : to, to);
      const attributes = attributesOf(formatting);
      const last = pieces[pieces.length - 1];
      if (last !== undefined && last.attributes === attributes) last.length += stop - point;
      else pieces.push({ length: stop - point, attributes });
      point = stop;
      settle(point);
    }
    result[r] = pieces;
  }
  return result;
}

/** One insert of a Y.Text's content with the attributes its characters show. */
export type ContentInsert = { insert: string | object; attributes: Attributes };

/**
 * A Y.Text's content as `toDelta()` reads it, with review marks taken from the records: each
 * inserted piece carries its formatting, where review mark keys a record names are replaced by
 * the record's value. Items are visited as `toDelta` visits them, so indexes match its delta.
 */
export function readContent(text: Y.Text, index: ReviewIndex): ContentInsert[] {
  // 1. Content items in text order, with their formatting.
  const items: { item: Y.Item; attributes: Attributes }[] = [];
  const formatting = new Map<string, unknown>();
  let current: Attributes | null = {};
  for (let item = text._start; item !== null; item = item.right) {
    if (item.deleted) continue;
    const content = item.content;
    if (content instanceof Y.ContentFormat) {
      if (content.value === null) formatting.delete(content.key);
      else formatting.set(content.key, content.value);
      current = null;
      continue;
    }
    if (!isShownContent(content)) {
      noteHidden(text, item);
      continue;
    }
    items.push({ item, attributes: (current ??= Object.fromEntries(formatting)) });
  }

  // 2. The records on them, one sweep per client over its items and spans in clock order.
  const pieces: (Piece[] | undefined)[] = new Array(items.length);
  if (!index.isEmpty) {
    const byClient = new Map<number, number[]>();
    items.forEach(({ item }, i) => {
      if (index.spansOf(item.id.client) === undefined) return;
      const list = byClient.get(item.id.client);
      if (list === undefined) byClient.set(item.id.client, [i]);
      else list.push(i);
    });
    const budget = { work: reviewLimits.work };
    for (const [client, order] of byClient) {
      // Ids of one client never overlap, so in clock order the items are disjoint ranges.
      order.sort((a, b) => items[a]!.item.id.clock - items[b]!.item.id.clock);
      const ranges = order.map((i) => ({ from: items[i]!.item.id.clock, to: items[i]!.item.id.clock + items[i]!.item.length, formatting: items[i]!.attributes }));
      sweep(index.spansOf(client)!, ranges, budget).forEach((found, k) => {
        if (found !== undefined) pieces[order[k]!] = found;
      });
    }
  }

  // 3. The content in text order.
  const out: ContentInsert[] = [];
  items.forEach(({ item, attributes }, i) => {
    const content = item.content;
    const parts = pieces[i] ?? [{ length: item.length, attributes }];
    if (!(content instanceof Y.ContentString)) {
      out.push({ insert: content.getContent()[0] as object, attributes: parts[0]!.attributes });
      return;
    }
    const { str } = content;
    // A pair cut between two parts reads as two U+FFFD, as a pair cut in the Y.Text does (see
    // SegmentedText). Only records from older clients cut one: the binding now replaces it when it
    // writes such a record.
    const isCut = (at: number): boolean => at > 0 && at < str.length && isHighSurrogate(str.charCodeAt(at - 1)) && isLowSurrogate(str.charCodeAt(at));
    let at = 0;
    for (const part of parts) {
      const end = at + part.length;
      let text = str.slice(at, end);
      if (text.length > 0 && isCut(at)) text = "\uFFFD" + text.slice(1);
      if (text.length > 0 && isCut(end)) text = text.slice(0, -1) + "\uFFFD";
      at = end;
      const last = out[out.length - 1];
      if (last !== undefined && typeof last.insert === "string" && last.attributes === part.attributes) last.insert += text;
      else out.push({ insert: text, attributes: part.attributes });
    }
  });
  return out;
}

/** One place in a shared text: `size` units, with the attributes of its content (null for boundaries and end markers) and its text (null: not text). */
export interface Cell {
  readonly size: number;
  readonly text: string | null;
  readonly attributes: Attributes | null;
}

/** A shared text's places in Y.Text order, as its segments have them. */
export function cellsOf(segments: readonly Segment[]): Cell[] {
  const cells: Cell[] = [];
  for (const segment of segments) {
    if (segment.boundary !== null) cells.push({ size: 1, text: null, attributes: null });
    for (const unit of segment.units) {
      if (unit.kind === "end") cells.push({ size: 1, text: null, attributes: null });
      else if (unit.kind === "text") cells.push({ size: unit.text.length, text: unit.text, attributes: unit.attributes });
      else cells.push({ size: 1, text: null, attributes: unit.attributes });
    }
  }
  return cells;
}

/**
 * Rewrites a Y.Text change event's delta so its attributes are what the characters show now
 * (`after`, from `readContent`), and adds attribute changes for retained content whose review
 * marks changed (a record arriving without text). `before` describes the text as its segments
 * had it before the change. Inserted and deleted content are as the event says. Retained text that
 * reads otherwise now is replaced: Yjs cuts a surrogate pair where a peer's formatting starts or
 * ends between its halves, and its event says nothing when that formatting changes no mark (#227).
 */
export function effectiveDelta(event: readonly DeltaOp[], before: readonly Cell[], after: readonly ContentInsert[]): DeltaOp[] {
  const out: DeltaOp[] = [];
  let oldAt = 0;
  let oldUsed = 0;
  let newAt = 0;
  let newUsed = 0;
  const sizeOf = (insert: string | object): number => (typeof insert === "string" ? insert.length : 1);
  const takeNew = (count: number, emit: (insert: string | object, attributes: Attributes, size: number) => void): void => {
    let remaining = count;
    while (remaining > 0 && newAt < after.length) {
      const { insert, attributes } = after[newAt]!;
      const size = sizeOf(insert) - newUsed;
      const step = Math.min(size, remaining);
      emit(typeof insert === "string" ? insert.slice(newUsed, newUsed + step) : insert, attributes, step);
      remaining -= step;
      newUsed += step;
      if (newUsed === sizeOf(insert)) {
        newAt++;
        newUsed = 0;
      }
    }
  };
  const skipOld = (count: number): void => {
    let remaining = count;
    while (remaining > 0 && oldAt < before.length) {
      const step = Math.min(before[oldAt]!.size - oldUsed, remaining);
      remaining -= step;
      oldUsed += step;
      if (oldUsed === before[oldAt]!.size) {
        oldAt++;
        oldUsed = 0;
      }
    }
  };
  const pushRetain = (count: number, attributes?: Attributes): void => {
    const last = out[out.length - 1];
    if (attributes === undefined && last !== undefined && "retain" in last && last.attributes === undefined) out[out.length - 1] = { retain: last.retain + count };
    else out.push(attributes === undefined ? { retain: count } : { retain: count, attributes });
  };
  const retain = (count: number): void => {
    let remaining = count;
    while (remaining > 0 && oldAt < before.length && newAt < after.length) {
      // Empty places (only a broken peer writes empty text) take no room.
      if (before[oldAt]!.size === 0) {
        oldAt++;
        oldUsed = 0;
        continue;
      }
      if (sizeOf(after[newAt]!.insert) === 0) {
        newAt++;
        newUsed = 0;
        continue;
      }
      const cell = before[oldAt]!;
      const step = Math.min(cell.size - oldUsed, sizeOf(after[newAt]!.insert) - newUsed, remaining);
      const now = after[newAt]!.attributes;
      // Boundaries and end markers carry no attributes in the segments.
      const changes = cell.attributes === null ? undefined : attributeChanges(cell.attributes, now);
      const was = cell.text?.slice(oldUsed, oldUsed + step);
      const { insert } = after[newAt]!;
      const reads = typeof insert === "string" ? insert.slice(newUsed, newUsed + step) : undefined;
      skipOld(step);
      takeNew(step, () => {});
      if (was === undefined || reads === undefined || was === reads) pushRetain(step, changes);
      else {
        for (let i = 0; i < step; ) {
          const isSame = was[i] === reads[i];
          let end = i + 1;
          while (end < step && (was[end] === reads[end]) === isSame) end++;
          if (isSame) pushRetain(end - i, changes);
          else out.push({ delete: end - i }, { insert: reads.slice(i, end), attributes: now });
          i = end;
        }
      }
      remaining -= step;
    }
    if (remaining > 0) pushRetain(remaining);
  };
  for (const op of event) {
    if ("insert" in op) {
      takeNew(sizeOf(op.insert), (insert, attributes) => out.push({ insert, attributes }));
    } else if ("delete" in op) {
      skipOld(op.delete);
      out.push({ delete: op.delete });
    } else {
      retain(op.retain);
    }
  }
  // The rest of the text is retained; records may have changed what it shows.
  const rest = before.slice(oldAt).reduce((sum, cell) => sum + cell.size, 0) - oldUsed;
  if (rest > 0) retain(rest);
  while (out.length > 0) {
    const last = out[out.length - 1]!;
    if ("retain" in last && last.attributes === undefined) out.pop();
    else break;
  }
  return out;
}

/** The changes that turn `from` into `to` (null removes a key), or undefined when they are the same. */
function attributeChanges(from: Attributes, to: Attributes): Attributes | undefined {
  // Keys come from peers: built with fromEntries, so "__proto__" stays an own key.
  const changes: [string, unknown][] = [];
  for (const key of Object.keys(from)) if (!Object.hasOwn(to, key)) changes.push([key, null]);
  for (const key of Object.keys(to)) {
    if (Object.hasOwn(from, key) && canonicalJson(from[key]) === canonicalJson(to[key])) continue;
    changes.push([key, to[key]]);
  }
  return changes.length === 0 ? undefined : Object.fromEntries(changes);
}

/** A shared text's content ranges (Y.Text index and length) with the review mark keys to record on them. */
export interface ReviewWrite {
  readonly at: number;
  readonly length: number;
  /** Review mark key → value, or null to remove. */
  readonly marks: Readonly<Record<string, unknown>>;
}

/**
 * The records that set `writes` on a text, by the ids of the content at those ranges now: one per
 * review mark key and value, with runs split to stay under the per-record cap. `writes` must be in
 * index order and not overlap. `start` is an item at or before the first of them with its index,
 * when one is known: the walk begins there.
 */
export function recordsFor(text: Y.Text, writes: readonly ReviewWrite[], start: { readonly item: Y.Item | null; readonly index: number } = { item: text._start, index: 0 }): ReviewRecord[] {
  if (writes.length === 0) return [];
  const groups = new Map<string, { key: string; value: unknown; runs: number[] }>();
  const add = (marks: Readonly<Record<string, unknown>>, client: number, clock: number, length: number): void => {
    for (const [key, value] of Object.entries(marks)) {
      const id = key + "\u0000" + canonicalJson(value ?? null);
      let group = groups.get(id);
      if (group === undefined) groups.set(id, (group = { key, value: value ?? null, runs: [] }));
      const runs = group.runs;
      const n = runs.length;
      if (n > 0 && runs[n - 3] === client && runs[n - 2]! + runs[n - 1]! === clock) runs[n - 1]! += length;
      else runs.push(client, clock, length);
    }
  };
  let w = 0;
  let { index } = start;
  for (let { item } = start; item !== null && w < writes.length; item = item.right) {
    if (item.deleted) continue;
    const content = item.content;
    if (!isShownContent(content)) continue;
    const start = index;
    const end = index + item.length;
    index = end;
    while (w < writes.length) {
      const write = writes[w]!;
      const from = Math.max(write.at, start);
      const to = Math.min(write.at + write.length, end);
      if (from < to) add(write.marks, item.id.client, item.id.clock + from - start, to - from);
      if (write.at + write.length <= end) w++;
      else break;
    }
  }
  const records: ReviewRecord[] = [];
  for (const { key, value, runs } of groups.values()) {
    for (let i = 0; i < runs.length; i += 3 * reviewLimits.runsPerRecord) records.push({ key, value, runs: runs.slice(i, i + 3 * reviewLimits.runsPerRecord) });
  }
  return records;
}

/**
 * Splits a delta about to be written: the delta for the Y.Text (review mark keys left out) and
 * the review marks to record. Inserts keep an explicit attribute set, so Yjs writes formatting
 * that clears any review formatting stored before records existed.
 */
export function splitReviewMarks(delta: readonly DeltaOp[]): { formatting: DeltaOp[]; writes: ReviewWrite[] } {
  const formatting: DeltaOp[] = [];
  const writes: ReviewWrite[] = [];
  let at = 0;
  for (const op of delta) {
    if ("delete" in op) {
      formatting.push(op);
      continue;
    }
    const size = "insert" in op ? (typeof op.insert === "string" ? op.insert.length : 1) : op.retain;
    // Keys can come from peers (a text's formatting): built with fromEntries, so "__proto__" stays an own key.
    const marks: [string, unknown][] = [];
    const rest: [string, unknown][] = [];
    for (const [key, value] of Object.entries(op.attributes ?? {})) {
      if (!isReviewKey(key)) rest.push([key, value]);
      else if (!("insert" in op) || (value !== null && value !== undefined)) marks.push([key, value ?? null]);
    }
    if ("insert" in op) formatting.push({ insert: op.insert, attributes: Object.fromEntries(rest) });
    else formatting.push(rest.length === 0 ? { retain: op.retain } : { retain: op.retain, attributes: Object.fromEntries(rest) });
    if (marks.length > 0 && size > 0) writes.push({ at, length: size, marks: Object.fromEntries(marks) });
    at += size;
  }
  return { formatting, writes };
}

/** The review mark keys and values among a character's attributes. */
function reviewPart(attributes: Attributes): Map<string, unknown> {
  const marks = new Map<string, unknown>();
  for (const [key, value] of Object.entries(attributes)) if (isReviewKey(key)) marks.set(key, value);
  return marks;
}

/**
 * For a restore that copied `target`'s content into `live` in place (the server's version history:
 * each shared text of `live` now holds its `target` text's content position by position, and the
 * records were copied as they are): text the restore inserted again has new ids, which no record
 * names, so it gets the review marks it has in `target` here. Call it in the restore's transaction.
 */
export function restoreReviewMarks(live: Y.Doc, target: Y.Doc): void {
  const liveTexts = live.share.get(textsKey);
  const targetTexts = target.share.get(textsKey);
  const liveRoot = live.share.get(reviewMarksKey);
  const targetRoot = target.share.get(reviewMarksKey);
  if (!(liveTexts instanceof Y.Map) || !(targetTexts instanceof Y.Map) || (liveRoot !== undefined && !(liveRoot instanceof Y.Array))) return;
  const records = live.getArray<unknown>(reviewMarksKey);
  const liveIndex = ReviewIndex.build(records);
  const targetIndex = targetRoot instanceof Y.Array ? ReviewIndex.build(targetRoot) : ReviewIndex.none;
  const written: ReviewRecord[] = [];
  for (const [key, text] of liveTexts.entries()) {
    const wanted = targetTexts.get(key);
    if (!(text instanceof Y.Text) || !(wanted instanceof Y.Text)) continue;
    const now = readContent(text, liveIndex);
    const was = readContent(wanted, targetIndex);
    const writes: ReviewWrite[] = [];
    let at = 0;
    for (let i = 0, j = 0, iUsed = 0, jUsed = 0; i < now.length && j < was.length; ) {
      const a = now[i]!;
      const b = was[j]!;
      const aSize = typeof a.insert === "string" ? a.insert.length : 1;
      const bSize = typeof b.insert === "string" ? b.insert.length : 1;
      const step = Math.min(aSize - iUsed, bSize - jUsed);
      const have = reviewPart(a.attributes);
      const want = reviewPart(b.attributes);
      const marks: [string, unknown][] = [];
      for (const [mark, value] of want) if (!have.has(mark) || canonicalJson(have.get(mark)) !== canonicalJson(value)) marks.push([mark, value]);
      for (const mark of have.keys()) if (!want.has(mark)) marks.push([mark, null]);
      if (marks.length > 0 && step > 0) writes.push({ at, length: step, marks: Object.fromEntries(marks) });
      at += step;
      iUsed += step;
      jUsed += step;
      if (iUsed >= aSize) {
        i++;
        iUsed = 0;
      }
      if (jUsed >= bSize) {
        j++;
        jUsed = 0;
      }
    }
    written.push(...recordsFor(text, writes));
  }
  if (written.length > 0) records.push(written);
}
