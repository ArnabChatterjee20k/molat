import type { AppliedOperation } from "./apply-operation.ts";
import { invertOperation } from "./apply-operation.ts";
import { contentLength } from "./inline.ts";
import { jsonEqual } from "./json.ts";
import type { Block, BlockId, JsonValue } from "./model.ts";
import type { BlockPlace, Operation } from "./operation.ts";
import type { ChainLink } from "./rebase.ts";
import { subtreeIds } from "./rebase.ts";

// Undoing a step and redoing it puts everything back as it was. Before an older step is mapped
// through what came after it, such pairs are taken out: someone who undoes and redoes a page of
// typing then has nothing left to map, however long that took (#833).
//
// Without edits by others between the two, that is exact. With `isAroundOthers`, those edits are
// rewritten to what they would have been without the pair. That can lose which of two places came
// first, so it is for when there is too much to map otherwise. A pair they can't be rewritten
// around stays.

/** Most edits looked at to take pairs out. Past it, the pairs that are left stay. */
const PAIR_WORK_LIMIT = 300_000;

/** The links without those that a later one takes back exactly, and without the ones that do so. */
export function withoutCancelled(links: readonly ChainLink[], isAroundOthers: boolean): readonly ChainLink[] {
  if (!links.some((link) => link.mirror !== undefined)) return links;
  const kept = new KeptLinks(isAroundOthers);
  // What a link that takes back one that is gone takes back instead: redoing an undo that is gone is the step again.
  const standsFor = new Map<number, number | undefined>();
  for (let i = 0; i < links.length; i++) {
    const link = links[i]!;
    // Someone else's undo says nothing of what it takes back, and often only part of it can be worked out.
    if (link.mirror === undefined || (link.isInferred && !isAroundOthers)) {
      kept.add(link);
      continue;
    }
    // Taking back a join is a split and a move: they come together.
    const back = [link];
    while (links[i + 1]?.mirror === link.mirror) back.push(links[++i]!);
    const done = kept.takeOut(link.mirror, back);
    if (done) {
      back.forEach((r, n) => standsFor.set(r.id, n === 0 ? done.mirror : undefined));
      continue;
    }
    for (const other of back) {
      if (other.mirror === undefined || !standsFor.has(other.mirror)) {
        kept.add(other);
        continue;
      }
      const mirror = standsFor.get(other.mirror);
      const { mirror: _gone, isInferred, ...rest } = other;
      const op = other.applied.op;
      // The move that came with a split changes nothing when taken back.
      if (mirror === undefined && staysPut(op)) {
        standsFor.set(other.id, undefined);
        continue;
      }
      // Of two moves home for the same join, only one takes places back with it (#941).
      if (mirror !== undefined && op.type === "move_block") {
        const last = kept.dropLast((link) => link.mirror === mirror && link.applied.op.type === "move_block" && link.applied.op.blockId === op.blockId && staysPut(link.applied.op));
        if (last) standsFor.set(last.id, undefined);
      }
      kept.add(mirror === undefined ? rest : { ...rest, mirror, ...(isInferred ? { isInferred } : {}) });
    }
  }
  return kept.links();
}

function staysPut(op: Operation): boolean {
  return op.type === "move_block" && op.from !== undefined && op.from.parentId === op.parentId && op.from.index === op.index;
}

/** The links kept so far. With `isAroundOthers` they are found by the blocks they touch, so that a pair looks only at edits near it. */
class KeptLinks {
  private readonly isAroundOthers: boolean;
  private readonly byId = new Map<number, ChainLink>();
  /** The ids of the links that touch each block, or the children of each parent, oldest first. Links that are gone go when next looked at. */
  private readonly touching = new Map<string, number[]>();
  private readonly order: number[] = [];
  private work = 0;

  constructor(isAroundOthers: boolean) {
    this.isAroundOthers = isAroundOthers;
  }

  links(): ChainLink[] {
    return this.order.flatMap((id) => this.byId.get(id) ?? []);
  }

  add(link: ChainLink): void {
    this.order.push(link.id);
    this.byId.set(link.id, link);
    if (this.isAroundOthers) for (const key of touchedBy(link.applied)) this.touch(key, link.id);
  }

  private touch(key: string, id: number): void {
    const ids = this.touching.get(key);
    if (ids) ids.push(id);
    else this.touching.set(key, [id]);
  }

  private last(): number | undefined {
    while (this.order.length > 0 && !this.byId.has(this.order[this.order.length - 1]!)) this.order.pop();
    return this.order[this.order.length - 1];
  }

  /** Takes the latest link out and returns it, if it is one of these. */
  dropLast(isDropped: (link: ChainLink) => boolean): ChainLink | null {
    const id = this.last();
    const link = id === undefined ? undefined : this.byId.get(id);
    if (!link || !isDropped(link)) return null;
    this.byId.delete(link.id);
    this.order.pop();
    return link;
  }

  /** Takes a link and those that take it back out, and returns it; null when it has to stay. */
  takeOut(id: number, back: readonly ChainLink[]): ChainLink | null {
    const done = this.byId.get(id);
    if (!done) return null;
    const isLast = this.last() === id;
    if (!isLast && (!this.isAroundOthers || this.work >= PAIR_WORK_LIMIT)) return null;
    const between = isLast ? [] : this.near(done);
    const rewritten = withoutPair(done, back, between);
    if (!rewritten) return null;
    this.byId.delete(id);
    if (isLast) this.order.pop();
    rewritten.forEach((link, i) => {
      const was = between[i]!;
      if (link === was) return;
      this.byId.set(link.id, link);
      // An edit of the line that was joined is one of the line it is in now.
      const known = new Set(touchedBy(was.applied));
      for (const key of touchedBy(link.applied)) if (!known.has(key)) this.insertTouch(key, link.id);
    });
    return done;
  }

  private insertTouch(key: string, id: number): void {
    const ids = this.touching.get(key) ?? [];
    let at = ids.length;
    while (at > 0 && ids[at - 1]! > id) at--;
    ids.splice(at, 0, id);
    this.touching.set(key, ids);
    this.work += 1 + ids.length - at;
  }

  /** The links after one that touch what it did, or a line that text there was split off to or joined to since. */
  private near(done: ChainLink): ChainLink[] {
    const keys = touchedBy(done.applied);
    const seen = new Set(keys);
    const found = new Set<number>();
    for (let next = keys.pop(); next !== undefined; next = keys.pop()) {
      const ids = this.touching.get(next);
      if (!ids) continue;
      let from = ids.length;
      while (from > 0 && ids[from - 1]! > done.id) from--;
      const live = ids.slice(from).filter((id) => this.byId.has(id));
      this.work += 1 + ids.length - from;
      ids.splice(from, ids.length - from, ...live);
      for (const id of live) {
        found.add(id);
        const { op } = this.byId.get(id)!.applied;
        for (const block of op.type === "split_block" ? [op.blockId, op.newBlockId] : op.type === "merge_block" ? [op.blockId, op.intoBlockId] : []) {
          if (seen.has(block)) continue;
          seen.add(block);
          keys.push(block);
        }
      }
    }
    this.work += found.size;
    return [...found].sort((a, b) => a - b).map((id) => this.byId.get(id)!);
  }
}

const childrenOf = (parentId: BlockId | null): string => `\u0000children:${parentId ?? ""}`;

/** The blocks an edit touches, with those inside one it puts in or takes out, and the parents whose children it changes. */
function touchedBy(applied: AppliedOperation): string[] {
  const { op } = applied;
  const ids = op.type === "insert_block" ? subtreeIds(op.block, new Set<string>()) : new Set<string>([op.blockId, ...(applied.removedIds ?? [])]);
  if (op.type === "split_block") ids.add(op.newBlockId);
  if (op.type === "merge_block") ids.add(op.intoBlockId);
  for (const place of childEdits(applied) ?? []) {
    ids.add(childrenOf(place.parentId));
    // Taking the parent away matters to its children, and the other way round.
    if (place.parentId !== null) ids.add(place.parentId);
  }
  return [...ids];
}

/** The edits between a change and the ones that take it back, as they would have been without both. Null when they don't cancel out. */
function withoutPair(done: ChainLink, back: readonly ChainLink[], between: readonly ChainLink[]): ChainLink[] | null {
  const { op } = done.applied;
  const planned = invertOperation(op);
  if (!planned.ok || planned.value.length !== back.length) return null;
  if (!planned.value.every((inverse, i) => isSameEdit(inverse, back[i]!.applied.op))) return null;
  const first = back[0]!.applied.op;
  let others: AppliedOperation[] | null = between.map((link) => link.applied);
  switch (op.type) {
    case "insert_inline":
      if (first.type !== "remove_inline") return null;
      others = withoutExtraText(others, { blockId: op.blockId, offset: op.offset }, first, first.length);
      break;
    case "remove_inline":
      if (first.type !== "insert_inline") return null;
      others = withMissingText(others, { blockId: op.blockId, offset: op.offset }, first, op.length);
      break;
    case "split_block":
      if (first.type !== "merge_block" || !first.removed || !done.applied.insertedAt) return null;
      others = asOneLine(others, op, first);
      others &&= withoutExtraChild(others, done.applied.insertedAt, first.removed);
      break;
    case "merge_block": {
      const home = back[1]?.applied.op;
      if (first.type !== "split_block" || home?.type !== "move_block" || !op.removed) return null;
      others = asTwoLines(others, op, first);
      others &&= withMissingChild(others, op.removed, home);
      break;
    }
    case "insert_block":
      if (first.type !== "remove_block" || !first.removed || touchesAny(others, idsIn(op.block))) return null;
      others = withoutExtraChild(others, op, first.removed);
      break;
    case "remove_block":
      if (first.type !== "insert_block" || !op.removed || touchesAny(others, idsIn(op.removed.block))) return null;
      others = withMissingChild(others, op.removed, first);
      break;
    case "move_block":
      if (first.type !== "move_block" || !op.from || !first.from) return null;
      if (others.some((other) => placesOrRemoves(other, op.blockId))) return null;
      others = withoutExtraChild(others, op, first.from);
      others &&= withMissingChild(others, op.from, first);
      break;
    default:
      // Marks and types move no positions, so they are left in when anything else happened there.
      if (touchesAny(others, new Set([op.blockId]))) return null;
  }
  return others && between.map((link, i) => (others[i] === link.applied ? link : { ...link, applied: others[i]! }));
}

/** What applying fills in, and where the edit was: edits by others between the two can have moved that. */
const placeKeys = new Set(["offset", "joinOffset", "index", "previous", "removed"]);

/** Whether an undo did what it had to, wherever that was by then. */
function isSameEdit(planned: Operation, op: Operation): boolean {
  if (planned.type !== op.type) return false;
  // Typing is most of what is undone.
  if (planned.type === "remove_inline" && op.type === "remove_inline") return planned.length === op.length;
  if (planned.type === "insert_inline" && op.type === "insert_inline") return planned.inlines === op.inlines || jsonEqual(planned.inlines as unknown as JsonValue, op.inlines as unknown as JsonValue);
  for (const [key, value] of Object.entries(planned)) {
    if (placeKeys.has(key) || (key === "from" && planned.type === "move_block")) continue;
    // Splitting or joining a line takes the text in it to another block.
    if ((key === "blockId" && planned.type === "split_block") || key === "intoBlockId") continue;
    const other = (op as unknown as Record<string, unknown>)[key];
    if (value !== other && !jsonEqual(value as JsonValue | undefined, other as JsonValue | undefined)) return false;
  }
  return true;
}

const knownIds = new WeakMap<Block, ReadonlySet<BlockId>>();

/** The ids of a block and those inside it. Kept, as every pair around a big block asks for them. */
function idsIn(block: Block): ReadonlySet<BlockId> {
  let ids = knownIds.get(block);
  if (!ids) knownIds.set(block, (ids = subtreeIds(block, new Set<BlockId>())));
  return ids;
}

function overlap(a: ReadonlySet<BlockId>, b: ReadonlySet<BlockId>): boolean {
  const [few, many] = a.size < b.size ? [a, b] : [b, a];
  for (const id of few) if (many.has(id)) return true;
  return false;
}

function touchesAny(others: readonly AppliedOperation[], ids: ReadonlySet<BlockId>): boolean {
  return others.some(({ op, removedIds, insertedAt }) => {
    if (op.type === "insert_block") {
      if (op.parentId !== null && ids.has(op.parentId)) return true;
      return overlap(idsIn(op.block), ids);
    }
    if (ids.has(op.blockId)) return true;
    if (removedIds && overlap(removedIds, ids)) return true;
    const parents = [insertedAt, op.type === "move_block" ? op : undefined, op.type === "move_block" ? op.from : undefined, op.type === "remove_block" || op.type === "merge_block" ? op.removed : undefined];
    if (parents.some((place) => place && place.parentId !== null && ids.has(place.parentId))) return true;
    return (op.type === "split_block" && ids.has(op.newBlockId)) || (op.type === "merge_block" && ids.has(op.intoBlockId));
  });
}

/** Whether an edit moves a block, removes it or puts it in. */
function placesOrRemoves({ op, removedIds }: AppliedOperation, id: BlockId): boolean {
  if (op.type === "insert_block") return op.block.id === id || idsIn(op.block).has(id);
  return (op.type === "move_block" && op.blockId === id) || (op.type === "split_block" && op.newBlockId === id) || removedIds?.has(id) === true;
}

/** Whether an edit removes a whole block with `id` in it, or puts one in. */
function removesOrInserts({ op, removedIds }: AppliedOperation, id: BlockId | null): boolean {
  if (id === null) return false;
  return op.type === "insert_block" ? idsIn(op.block).has(id) : op.type === "remove_block" && removedIds?.has(id) === true;
}

// Places among a parent's children.

interface ChildEdit {
  readonly isInsertion: boolean;
  readonly parentId: BlockId | null;
  readonly index: number;
}

/** What an edit does to lists of children, in order. Null when that isn't known. */
function childEdits({ op, insertedAt }: AppliedOperation): ChildEdit[] | null {
  const edit = (isInsertion: boolean, place: BlockPlace | undefined) => (place ? [{ isInsertion, parentId: place.parentId, index: place.index }] : null);
  switch (op.type) {
    case "insert_block":
      return edit(true, op);
    case "split_block":
      return edit(true, insertedAt);
    case "remove_block":
    case "merge_block":
      return edit(false, op.removed);
    case "move_block":
      return op.from ? [...edit(false, op.from)!, ...edit(true, op)!] : null;
    default:
      return [];
  }
}

/** An edit with other indexes among the children it changes. */
function withIndexes(applied: AppliedOperation, indexes: readonly number[]): AppliedOperation {
  const { op, insertedAt } = applied;
  const index = indexes[0]!;
  if (op.type === "insert_block") return { ...applied, op: { ...op, index } };
  if (op.type === "split_block") return { ...applied, insertedAt: { ...insertedAt!, index } };
  if (op.type === "remove_block") return { ...applied, op: { ...op, removed: { ...op.removed!, index } } };
  if (op.type === "merge_block") return { ...applied, op: { ...op, removed: { ...op.removed!, index } } };
  if (op.type === "move_block") return { ...applied, op: { ...op, from: { ...op.from!, index }, index: indexes[1]! } };
  return applied;
}

/** The children edits of `others`, unless one takes the parent itself away or its place isn't known. */
function childEditsOf(others: readonly AppliedOperation[], parentId: BlockId | null): ChildEdit[][] | null {
  const all: ChildEdit[][] = [];
  for (const other of others) {
    const edits = childEdits(other);
    if (!edits || removesOrInserts(other, parentId)) return null;
    all.push(edits);
  }
  return all;
}

/** The edits without a child that was there meanwhile, from `start` on and at `end` when it went. */
function withoutExtraChild(others: AppliedOperation[], start: BlockPlace, end: BlockPlace): AppliedOperation[] | null {
  if (start.parentId !== end.parentId) return null;
  const all = childEditsOf(others, start.parentId);
  if (!all) return null;
  let at = start.index;
  const rewritten = others.map((other, i) => {
    let isChanged = false;
    const indexes = all[i]!.map(({ isInsertion, parentId, index }) => {
      if (parentId !== start.parentId) return index;
      if (index < at || (isInsertion && index === at)) {
        at += isInsertion ? 1 : -1;
        return index;
      }
      isChanged = true;
      return index - 1;
    });
    return isChanged ? withIndexes(other, indexes) : other;
  });
  return at === end.index ? rewritten : null;
}

/** The edits with a child that was missing meanwhile, from `start` on, and came back at `end`. */
function withMissingChild(others: AppliedOperation[], start: BlockPlace, end: BlockPlace): AppliedOperation[] | null {
  if (start.parentId !== end.parentId) return null;
  const all = childEditsOf(others, start.parentId);
  if (!all) return null;
  // Forwards, a child put in right at the gap can be on either side of it. Backwards, one taken out can.
  const gaps = all.map(() => [] as (number | null)[]);
  let gap: number | null = start.index;
  all.forEach((edits, i) => {
    for (const { isInsertion, parentId, index } of edits) {
      gaps[i]!.push(gap);
      if (parentId !== start.parentId || gap === null) continue;
      if (index === gap && isInsertion) gap = null;
      else if (index < gap) gap += isInsertion ? 1 : -1;
    }
  });
  let at = end.index;
  const rewritten = [...others];
  for (let i = others.length - 1; i >= 0; i--) {
    const indexes: number[] = [];
    let isChanged = false;
    for (let n = all[i]!.length - 1; n >= 0; n--) {
      const { isInsertion, parentId, index } = all[i]![n]!;
      indexes[n] = index;
      if (parentId !== start.parentId) continue;
      let isPast = index >= at;
      if (!isInsertion && index === at) {
        const before = gaps[i]![n]!;
        if (before === null) return null;
        isPast = before <= index;
      }
      if (isPast) {
        indexes[n] = index + 1;
        isChanged = true;
      } else at += isInsertion ? -1 : 1;
    }
    if (isChanged) rewritten[i] = withIndexes(others[i]!, indexes);
  }
  return at === start.index ? rewritten : null;
}

// Places in text.

interface TextPlace {
  readonly blockId: BlockId;
  readonly offset: number;
}

/** The edits without text that was there meanwhile, from `start` on and at `end` when it went. */
function withoutExtraText(others: AppliedOperation[], start: TextPlace, end: TextPlace, length: number): AppliedOperation[] | null {
  let { blockId, offset } = start;
  const rewritten: AppliedOperation[] = [];
  for (const other of others) {
    const { op } = other;
    if (removesOrInserts(other, blockId)) return null;
    let next: Operation = op;
    switch (op.type) {
      case "insert_inline":
      case "split_block":
        if (op.blockId !== blockId) break;
        if (op.offset > offset && op.offset < offset + length) return null;
        if (op.offset >= offset + length) next = { ...op, offset: op.offset - length };
        else if (op.type === "insert_inline") offset += contentLength(op.inlines);
        else {
          blockId = op.newBlockId;
          offset -= op.offset;
        }
        break;
      case "remove_inline":
        if (op.blockId !== blockId) break;
        if (op.offset >= offset + length) next = { ...op, offset: op.offset - length };
        else if (op.offset + op.length <= offset) offset -= op.length;
        else return null;
        break;
      case "add_mark":
      case "remove_mark": {
        if (op.blockId !== blockId) break;
        const outside = (at: number) => (at <= offset ? at : Math.max(offset, at - length));
        next = { ...op, from: outside(op.from), to: outside(op.to) };
        break;
      }
      case "merge_block":
        if (op.joinOffset === undefined) return null;
        if (op.intoBlockId === blockId) next = { ...op, joinOffset: op.joinOffset - length };
        else if (op.blockId === blockId) {
          blockId = op.intoBlockId;
          offset += op.joinOffset;
        }
        break;
    }
    rewritten.push(next === op ? other : { ...other, op: next });
  }
  return blockId === end.blockId && offset === end.offset ? rewritten : null;
}

/**
 * Where a gap in the text, or the seam of two joined lines, was right before each edit. Null once
 * text was put in right there, which can be on either side of it.
 */
function gapsBefore(others: readonly AppliedOperation[], start: TextPlace): (TextPlace | null)[] {
  let gap: TextPlace | null = start;
  return others.map(({ op }) => {
    const before = gap;
    if (!gap) return before;
    const { blockId, offset } = gap;
    if (op.type === "insert_inline" && op.blockId === blockId) {
      if (op.offset === offset) gap = null;
      else if (op.offset < offset) gap = { blockId, offset: offset + contentLength(op.inlines) };
    } else if (op.type === "remove_inline" && op.blockId === blockId) {
      if (op.offset < offset) gap = { blockId, offset: Math.max(op.offset, offset - op.length) };
    } else if (op.type === "split_block" && op.blockId === blockId) {
      if (op.offset === offset) gap = null;
      else if (op.offset < offset) gap = { blockId: op.newBlockId, offset: offset - op.offset };
    } else if (op.type === "merge_block" && op.blockId === blockId) gap = { blockId: op.intoBlockId, offset: offset + (op.joinOffset ?? 0) };
    return before;
  });
}

/**
 * Follows a gap, or a seam, back from where it was in the end to where it began. `rewrite` gives
 * an edit as it would have been, told whether it was past the gap. Null when that isn't certain.
 */
function followBack(others: readonly AppliedOperation[], start: TextPlace, end: TextPlace, rewrite: (op: Operation, isPast: boolean, gap: TextPlace) => Operation | null): AppliedOperation[] | null {
  const gaps = gapsBefore(others, start);
  let { blockId, offset } = end;
  const rewritten = [...others];
  for (let i = others.length - 1; i >= 0; i--) {
    const { op } = others[i]!;
    if (removesOrInserts(others[i]!, blockId)) return null;
    let isPast = false;
    switch (op.type) {
      case "insert_inline": {
        if (op.blockId !== blockId) continue;
        const length = contentLength(op.inlines);
        isPast = offset <= op.offset;
        if (isPast) break;
        if (offset < op.offset + length) return null;
        offset -= length;
        break;
      }
      case "remove_inline": {
        if (op.blockId !== blockId) continue;
        isPast = offset < op.offset;
        if (offset === op.offset) {
          const before = gaps[i];
          if (!before || (before.offset > op.offset && before.offset < op.offset + op.length)) return null;
          isPast = before.offset <= op.offset;
        }
        if (!isPast) offset += op.length;
        break;
      }
      case "split_block":
        if (op.newBlockId === blockId) {
          blockId = op.blockId;
          offset += op.offset;
        } else if (op.blockId === blockId) isPast = true;
        else continue;
        break;
      case "merge_block": {
        if (op.intoBlockId !== blockId) continue;
        const join = op.joinOffset;
        if (join === undefined) return null;
        const before = gaps[i];
        if (offset === join && !before) return null;
        isPast = offset < join || (offset === join && before!.blockId === op.intoBlockId);
        if (!isPast) {
          blockId = op.blockId;
          offset -= join;
        }
        break;
      }
      case "add_mark":
      case "remove_mark":
        if (op.blockId !== blockId) continue;
        if (op.from < offset && op.to > offset) return null;
        isPast = op.from >= offset;
        break;
      default:
        continue;
    }
    const next = rewrite(op, isPast, { blockId, offset });
    if (!next) return null;
    if (next !== op) rewritten[i] = { ...others[i]!, op: next };
  }
  return blockId === start.blockId && offset === start.offset ? rewritten : null;
}

/** The edits with text that was missing meanwhile, from `start` on, and came back at `end`. */
function withMissingText(others: AppliedOperation[], start: TextPlace, end: TextPlace, length: number): AppliedOperation[] | null {
  return followBack(others, start, end, (op, isPast) => {
    if (!isPast) return op;
    if (op.type === "merge_block") return { ...op, joinOffset: op.joinOffset! + length };
    if (op.type === "add_mark" || op.type === "remove_mark") return { ...op, from: op.from + length, to: op.to + length };
    return op.type === "insert_inline" || op.type === "remove_inline" || op.type === "split_block" ? { ...op, offset: op.offset + length } : op;
  });
}

/** The edits with two lines that were joined meanwhile, from `joined` until `parted`. */
function asTwoLines(others: AppliedOperation[], joined: Extract<Operation, { type: "merge_block" }>, parted: Extract<Operation, { type: "split_block" }>): AppliedOperation[] | null {
  if (joined.joinOffset === undefined || others.some((other) => placesOrRemoves(other, joined.blockId))) return null;
  return followBack(others, { blockId: joined.intoBlockId, offset: joined.joinOffset }, parted, (op, isPast, seam) => {
    if (!isPast) return op;
    // What was past the seam is in the second line.
    if (op.type === "merge_block") return { ...op, intoBlockId: joined.blockId, joinOffset: op.joinOffset! - seam.offset };
    if (op.type === "add_mark" || op.type === "remove_mark") return { ...op, blockId: joined.blockId, from: op.from - seam.offset, to: op.to - seam.offset };
    return op.type === "insert_inline" || op.type === "remove_inline" || op.type === "split_block" ? { ...op, blockId: joined.blockId, offset: op.offset - seam.offset } : op;
  });
}

/** The edits with one line that was split in two meanwhile, from `parted` until `joined`. */
function asOneLine(others: AppliedOperation[], parted: Extract<Operation, { type: "split_block" }>, joined: Extract<Operation, { type: "merge_block" }>): AppliedOperation[] | null {
  if (joined.joinOffset === undefined) return null;
  const second = parted.newBlockId;
  let first = joined.intoBlockId;
  // How long the first line was.
  let length = joined.joinOffset;
  const rewritten = [...others];
  for (let i = others.length - 1; i >= 0; i--) {
    const other = others[i]!;
    const { op } = other;
    if (removesOrInserts(other, first) || placesOrRemoves(other, second)) return null;
    let next: Operation = op;
    switch (op.type) {
      case "insert_inline":
      case "remove_inline": {
        const change = op.type === "insert_inline" ? contentLength(op.inlines) : -op.length;
        if (op.blockId === first) length -= change;
        else if (op.blockId === second) next = { ...op, blockId: first, offset: op.offset + length };
        break;
      }
      case "add_mark":
      case "remove_mark":
        if (op.blockId === second) next = { ...op, blockId: first, from: op.from + length, to: op.to + length };
        break;
      case "split_block":
        // The rest of the first line is what the second was joined to.
        if (op.newBlockId === first) {
          first = op.blockId;
          length += op.offset;
        } else if (op.blockId === first) return null;
        else if (op.blockId === second) next = { ...op, blockId: first, offset: op.offset + length };
        break;
      case "merge_block":
        if (op.joinOffset === undefined || op.blockId === first || op.intoBlockId === first) return null;
        if (op.intoBlockId === second) next = { ...op, intoBlockId: first, joinOffset: op.joinOffset + length };
        break;
      case "set_block":
        if (op.blockId === second) return null;
        break;
    }
    if (next !== op) rewritten[i] = { ...other, op: next };
  }
  return first === parted.blockId && length === parted.offset ? rewritten : null;
}
