import type { AppliedOperation } from "./apply-operation.ts";
import { contentLength } from "./inline.ts";
import type { Block, BlockId, Inline } from "./model.ts";
import type { BlockPlace, Operation } from "./operation.ts";

// Moves an operation recorded earlier (part of an undo step) past the operations applied since,
// so it still targets the same content. It follows each position the operation uses through the
// chain. When a removal collapses a position and that removal's own undo (its mirror) comes later
// in the chain, the position is put back exactly where it was. That is what lets undo revert the
// ops of a step one by one, and older steps after newer ones, without drifting.

/** One applied operation in the chain. `mirror` is the id of the link this one reverts (it came from undo or redo). */
export interface ChainLink {
  readonly id: number;
  readonly applied: AppliedOperation;
  readonly mirror?: number;
}

type Recovery =
  // at: where the removal's undo will put the text back, followed through the chain the way that
  // undo's insertion point is (null for an anchor itself, which matches on its own offset).
  | { readonly link: number; readonly kind: "inline"; readonly delta: number; readonly length: number; readonly at: TextPos | null }
  | { readonly link: number; readonly kind: "block" }
  | { readonly link: number; readonly kind: "merge"; readonly blockId: BlockId }
  | { readonly link: number; readonly kind: "place"; readonly after: boolean };

interface TextPos {
  blockId: BlockId;
  offset: number;
  /** Which side of text inserted exactly at the position it stays on. */
  readonly bias: -1 | 1;
  gone: boolean;
  recoveries: Recovery[];
  readonly isAnchor?: boolean;
  /** Removals it was past, whose text goes back before it when undone. Unset for a later edit's position, which is moved past plain inverses only. */
  readonly removedBefore?: Set<number>;
}

interface BlockPos {
  readonly id: BlockId;
  gone: boolean;
  recoveries: Recovery[];
}

interface PlacePos {
  readonly parent: BlockPos | null;
  index: number;
  recoveries: Recovery[];
}

// Recoveries are kept only for links whose mirror can still come later in the chain being
// followed; any other recovery could never be used, and keeping them makes long chains slow.
let mirrored: ReadonlySet<number> | null = null;

function canKeep(link: ChainLink): boolean {
  return mirrored === null || mirrored.has(link.id);
}

// Work left before a replay gives up: each position mapped through a link costs one, plus one
// per recovery it carries. Positions
// that removals collapse together carry recoveries for each other, so a long step that later
// edits touch can cost far more than its length.
let workLeft = Infinity;

// TEMPORARY (#512 diagnosis, removed before review): switches for the fixes under test.
export const rebaseExperiment: { emptyJoin: boolean; neverJoin: boolean; mirrorWaitingSplit: false | "past" | "both" | "precise"; mirrorSplitMoves: boolean } = { emptyJoin: true, neverJoin: true, mirrorWaitingSplit: "precise", mirrorSplitMoves: false };

/** Thrown, and caught by `withReplayLimits`, when a replay runs out of work. */
class WorkExhausted extends Error {}

/**
 * Runs a replay knowing that only links with these ids get a mirror later in its chains, and
 * stops it after `budget` units of work. Returns null when the budget ran out.
 */
export function withReplayLimits<T>(ids: ReadonlySet<number>, budget: number, replay: () => T): T | null {
  const outer = { mirrored, workLeft };
  mirrored = ids;
  workLeft = budget;
  try {
    return replay();
  } catch (error) {
    if (error instanceof WorkExhausted) return null;
    throw error;
  } finally {
    mirrored = outer.mirrored;
    workLeft = outer.workLeft;
  }
}

function textPos(blockId: BlockId, offset: number, bias: -1 | 1): TextPos {
  return { blockId, offset, bias, gone: false, recoveries: [] };
}

/** A position of an operation, a point or an anchor: it remembers the removals it was past. */
function followedPos(blockId: BlockId, offset: number, bias: -1 | 1): TextPos {
  return { ...textPos(blockId, offset, bias), removedBefore: new Set() };
}

function takeRecovery(recoveries: Recovery[], link: ChainLink, kind: Recovery["kind"]): Recovery | undefined {
  if (link.mirror === undefined) return undefined;
  const index = recoveries.findIndex((r) => r.link === link.mirror && r.kind === kind);
  return index < 0 ? undefined : recoveries.splice(index, 1)[0];
}

/**
 * Whether a position waits, right at this point, for removed text to come back. It then stays
 * with the anchor instead of moving past what others insert there, since the text comes back
 * before that.
 */
function isPinned(pos: TextPos, blockId: BlockId, offset: number): boolean {
  return pos.blockId === blockId && pos.offset === offset && pos.recoveries.some((r) => r.kind === "inline" && r.at !== null && !r.at.gone && r.at.blockId === blockId && r.at.offset === offset);
}

function mapText(pos: TextPos, link: ChainLink): void {
  if ((workLeft -= 1 + pos.recoveries.length) < 0) throw new WorkExhausted();
  const op = link.applied.op;
  for (const r of pos.recoveries) if (r.kind === "inline" && r.at) mapText(r.at, link);
  if (pos.gone) {
    if (op.type === "insert_block" && takeRecovery(pos.recoveries, link, "block")) pos.gone = false;
    return;
  }
  switch (op.type) {
    case "insert_inline": {
      const length = contentLength(op.inlines);
      // An undone removal puts its text back at the anchor, before anything inserted there since.
      // A position it collapsed returns into that text, even if later edits carried it elsewhere.
      const index = link.mirror === undefined ? -1 : pos.recoveries.findIndex((r) => r.link === link.mirror && r.kind === "inline" && (r.at ? !r.at.gone && r.at.blockId === op.blockId && r.at.offset === op.offset : pos.blockId === op.blockId && pos.offset === op.offset));
      if (index >= 0) {
        const recovery = pos.recoveries.splice(index, 1)[0] as Extract<Recovery, { kind: "inline" }>;
        // A position at the far edge of the removed text that has since moved past text inserted
        // at that point stays after that text, which now follows the restored text.
        const movedOn = recovery.delta > 0 && recovery.delta >= length && !(pos.blockId === op.blockId && pos.offset === op.offset);
        if (!movedOn) {
          pos.blockId = op.blockId;
          pos.offset = op.offset + Math.min(recovery.delta, length);
          return;
        }
      }
      if (op.blockId !== pos.blockId) return;
      // Text removed from before the point comes back before it, even where later removals brought the point to it.
      const isTextBefore = link.mirror !== undefined && pos.removedBefore?.delete(link.mirror) === true;
      if (isTextBefore && pos.offset === op.offset) {
        pos.offset += length;
        return;
      }
      if (isPinned(pos, op.blockId, op.offset)) return;
      if (pos.offset > op.offset || (pos.offset === op.offset && pos.bias > 0)) pos.offset += length;
      return;
    }
    case "remove_inline":
      if (op.blockId !== pos.blockId || pos.offset < op.offset) return;
      // Positions at either edge of the removed text, or inside it, return exactly when it does.
      if (pos.offset <= op.offset + op.length) {
        if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "inline", delta: pos.offset - op.offset, length: op.length, at: pos.isAnchor ? null : { ...followedPos(op.blockId, op.offset, -1), isAnchor: true } });
        pos.offset = op.offset;
      } else {
        if (canKeep(link)) pos.removedBefore?.add(link.id);
        pos.offset -= op.length;
      }
      return;
    case "split_block": {
      if (op.blockId !== pos.blockId) return;
      const recovery = pos.offset >= op.offset ? takeRecovery(pos.recoveries, link, "merge") : undefined;
      if (recovery?.kind === "merge" && recovery.blockId === op.newBlockId) {
        // It came from the merged block: it goes back there, even from right at the seam.
        pos.blockId = recovery.blockId;
        pos.offset -= op.offset;
      } else if (pos.offset > op.offset || (pos.offset === op.offset && pos.bias > 0 && (link.mirror === undefined || rebaseExperiment.mirrorSplitMoves) && !isPinned(pos, op.blockId, op.offset))) {
        // An undone merge puts back only the positions that came from the merged block.
        pos.blockId = op.newBlockId;
        pos.offset -= op.offset;
      }
      return;
    }
    case "merge_block":
      if (op.blockId !== pos.blockId) return;
      if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "merge", blockId: op.blockId });
      pos.blockId = op.intoBlockId;
      pos.offset += op.joinOffset ?? 0;
      return;
    case "remove_block":
      if (!link.applied.removedIds?.has(pos.blockId)) return;
      pos.gone = true;
      if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "block" });
      return;
    default:
      return;
  }
}

function mapBlock(pos: BlockPos, link: ChainLink): void {
  if (--workLeft < 0) throw new WorkExhausted();
  const op = link.applied.op;
  if (pos.gone) {
    const back = op.type === "insert_block" || (op.type === "split_block" && op.newBlockId === pos.id);
    if (back && takeRecovery(pos.recoveries, link, "block")) pos.gone = false;
    return;
  }
  if ((op.type === "remove_block" && link.applied.removedIds?.has(pos.id)) || (op.type === "merge_block" && op.blockId === pos.id)) {
    pos.gone = true;
    if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "block" });
  }
}

// A place is a gap between siblings. Removing the block after it, or before it, collapses both
// gaps into one; the removal's undo splits them apart again on the side each one was.
function afterRemoval(pos: PlacePos, place: BlockPlace, parentId: BlockId | null, link: ChainLink): void {
  if (place.parentId !== parentId) return;
  if (pos.index === place.index) {
    if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "place", after: false });
  }
  else if (pos.index === place.index + 1) {
    if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "place", after: true });
    pos.index--;
  } else if (pos.index > place.index) pos.index--;
}

function afterInsertion(pos: PlacePos, place: BlockPlace, parentId: BlockId | null, link: ChainLink, canRecover = true): void {
  if (place.parentId !== parentId) return;
  const recovery = canRecover && pos.index === place.index ? takeRecovery(pos.recoveries, link, "place") : undefined;
  if (recovery?.kind === "place") pos.index += recovery.after ? 1 : 0;
  else if (pos.index >= place.index) pos.index++;
}

function mapPlace(pos: PlacePos, link: ChainLink): void {
  if (--workLeft < 0) throw new WorkExhausted();
  const parentId = pos.parent ? pos.parent.id : null;
  const op = link.applied.op;
  switch (op.type) {
    case "insert_block":
      afterInsertion(pos, op, parentId, link);
      return;
    case "remove_block":
    case "merge_block":
      if (op.removed) afterRemoval(pos, op.removed, parentId, link);
      return;
    case "move_block":
      if (op.from) afterRemoval(pos, op.from, parentId, link);
      afterInsertion(pos, op, parentId, link);
      return;
    case "split_block":
      // An undone merge splits the block off next to its target, then moves it home: the move restores places.
      if (link.applied.insertedAt) afterInsertion(pos, link.applied.insertedAt, parentId, link, false);
      return;
    default:
      return;
  }
}

interface Range {
  readonly start: TextPos;
  readonly end: TextPos;
  /** The link whose insertion split this range from the next one; its undo joins them back. */
  readonly splitBy?: number;
}

function copyPos(pos: TextPos, blockId: BlockId, offset: number, bias: -1 | 1): TextPos {
  if (pos.removedBefore && (workLeft -= pos.removedBefore.size) < 0) throw new WorkExhausted();
  return {
    blockId,
    offset,
    bias,
    gone: pos.gone,
    recoveries: pos.recoveries.map((r) => (r.kind === "inline" && r.at ? { ...r, at: copyPos(r.at, r.at.blockId, r.at.offset, -1) } : r)),
    ...(pos.isAnchor ? { isAnchor: true } : {}),
    ...(pos.removedBefore ? { removedBefore: new Set(pos.removedBefore) } : {}),
  };
}

/**
 * A new edge inside a range: it shares the edge's block history, but not the removed text the
 * edge waits for at its own offset. An edge ending the first piece never goes back into a merged
 * block: text from there starts after it, so an undone merge takes it along only from past the seam.
 */
function seamPos(edge: TextPos, blockId: BlockId, offset: number, bias: -1 | 1): TextPos {
  const pos = copyPos(edge, blockId, offset, bias);
  pos.recoveries = pos.recoveries.filter((r) => r.kind !== "inline" && !(bias < 0 && r.kind === "merge"));
  return pos;
}

/** Maps a range. Text inserted, or a split, strictly inside it splits it in two, so the operation never covers new content. */
function mapRange(range: Range, link: ChainLink, joiners: ReadonlySet<number>): Range[] {
  const op = link.applied.op;
  const { start, end } = range;
  // A plain insert brings new text. A redo whose undo joined pieces of this range brings back text
  // that sat between them: it is new to the range too (#255).
  const isNewToRange = link.mirror === undefined || joiners.has(link.mirror);
  // A redo of text the start was already past: text that other removals put back at that point
  // goes before it, and the start with it, so the redone text is new to the range as well.
  const isPastRedone = !isNewToRange && (rebaseExperiment.mirrorWaitingSplit === "past" || rebaseExperiment.mirrorWaitingSplit === "both") && link.mirror !== undefined && op.type === "insert_inline" && isPast(start, link.mirror);
  // Text inserted (or a block split) where the range's start waits for removed text to come back
  // lands after that text once it does, so inside the range: split the range around it.
  const waiting = (isNewToRange || isPastRedone) && (op.type === "insert_inline" || op.type === "split_block") && !start.gone && !end.gone && start.blockId === op.blockId && start.offset === op.offset && (end.blockId !== start.blockId || end.offset > start.offset)
    ? start.recoveries.find((r) => r.kind === "inline" && r.at !== null && r.at.blockId === op.blockId && r.at.offset === op.offset && (isNewToRange || r.link !== link.mirror))
    : rebaseExperiment.mirrorWaitingSplit === "precise" && !isNewToRange ? waitingBeforeRedone(range, link) : undefined;
  if (waiting?.kind === "inline" && waiting.at && rebaseExperiment.mirrorWaitingSplit === "precise" && !isNewToRange && link.mirror !== undefined) {
    // A redo landing where the start waits for other removed text that comes back before it,
    // while the start itself goes past it: the redone text would end up inside the range.
    const restoredEnd = copyPos(start, op.blockId, op.offset, -1);
    forget(restoredEnd, link.mirror);
    restoredEnd.recoveries = restoredEnd.recoveries.map((r) => (r.kind === "inline" && r.at && !r.at.gone && r.at.blockId === op.blockId && r.at.offset === op.offset ? { ...r, delta: r.length } : r));
    const before: Range = { start, end: restoredEnd, splitBy: link.id };
    const afterStart = followedPos(op.blockId, op.offset + (op.type === "insert_inline" ? contentLength(op.inlines) : 0), 1);
    mapText(start, link);
    mapText(end, link);
    return [before, { start: afterStart, end, ...(range.splitBy !== undefined ? { splitBy: range.splitBy } : {}) }];
  }
  if (waiting?.kind === "inline" && waiting.at && (op.type === "insert_inline" || op.type === "split_block")) {
    // The start stays with the other removed text, not past the redone text.
    if (isPastRedone && link.mirror !== undefined) forget(start, link.mirror);
    // The new piece ends where the start's removed text ends once it is back.
    const restoredEnd = copyPos(start, op.blockId, op.offset, -1);
    // Text removed by a link that joined pieces of this range sat between them, never inside the
    // range: the new piece ends before it, or redoing it would bring it back inside (#252).
    restoredEnd.recoveries = restoredEnd.recoveries.map((r) => (r.kind === "inline" && r.at && !r.at.gone && r.at.blockId === op.blockId && r.at.offset === op.offset && !joiners.has(r.link) ? { ...r, delta: r.length } : r));
    const before: Range = { start, end: restoredEnd, splitBy: link.id };
    const afterStart = op.type === "insert_inline" ? followedPos(op.blockId, op.offset + contentLength(op.inlines), 1) : followedPos(op.newBlockId, 0, 1);
    mapText(start, link);
    mapText(end, link);
    return [before, { start: afterStart, end, ...(range.splitBy !== undefined ? { splitBy: range.splitBy } : {}) }];
  }
  // Text removed strictly inside the range comes back inside it when the removal is undone. Split
  // the range at the removed text, so both new edges wait for it and return past it, and what is
  // inserted there meanwhile falls between the pieces. This holds for a removal made by undo or
  // redo too: undoing it brings the text back just the same (#375).
  if (op.type === "remove_inline" && canKeep(link) && !start.gone && !end.gone && start.blockId === op.blockId && end.blockId === op.blockId && op.offset > start.offset && op.offset + op.length < end.offset) {
    const seam = op.offset + op.length;
    const before: Range = { start, end: seamPos(end, op.blockId, seam, -1), splitBy: link.id };
    const after: Range = { start: seamPos(start, op.blockId, seam, 1), end, ...(range.splitBy !== undefined ? { splitBy: range.splitBy } : {}) };
    for (const pos of [start, before.end, after.start, end]) mapText(pos, link);
    return [before, after];
  }
  // Any other mirror puts back content that was inside the range when it was removed, so it never splits it.
  // The new edges sit at the insertion, not at the old edges: they must not inherit removed text
  // an old edge waits for, or undoing that removal pulls the second piece back over the first.
  if (isNewToRange && !start.gone && !end.gone && start.blockId === end.blockId && (op.type === "insert_inline" || op.type === "split_block") && op.blockId === start.blockId && op.offset > start.offset && op.offset < end.offset) {
    const before: Range = { start, end: seamPos(end, start.blockId, op.offset, -1), splitBy: link.id };
    const afterStart = op.type === "insert_inline" ? seamPos(start, start.blockId, op.offset + contentLength(op.inlines), 1) : seamPos(start, op.newBlockId, 0, 1);
    mapText(end, link);
    return [before, { start: afterStart, end, ...(range.splitBy !== undefined ? { splitBy: range.splitBy } : {}) }];
  }
  mapText(start, link);
  mapText(end, link);
  return [range];
}

/**
 * For a redo inserting text where a range starts: the removal the start waits for there whose
 * text comes back before the redone text, when the start itself goes past the redone text.
 */
function waitingBeforeRedone(range: Range, link: ChainLink): Recovery | undefined {
  const op = link.applied.op;
  const { start, end } = range;
  if (op.type !== "insert_inline" || start.gone || end.gone || start.blockId !== op.blockId || start.offset !== op.offset || end.blockId !== start.blockId || end.offset <= start.offset) return undefined;
  const after = (pos: TextPos) => {
    const probe = copyPos(pos, pos.blockId, pos.offset, pos.bias);
    mapText(probe, link);
    return probe;
  };
  const startAfter = after(start);
  if (startAfter.gone || startAfter.blockId !== op.blockId || startAfter.offset < op.offset + contentLength(op.inlines)) return undefined;
  return start.recoveries.find((r) => {
    if (r.kind !== "inline" || r.link === link.mirror || r.at === null || r.at.gone || r.at.blockId !== op.blockId || r.at.offset !== op.offset) return false;
    const anchor = after(r.at);
    return !anchor.gone && anchor.blockId === op.blockId && anchor.offset === op.offset;
  });
}

/** Whether a position was past the text a link removed: that text sat before it. */
function isPast(pos: TextPos, removal: number): boolean {
  return pos.removedBefore?.has(removal) === true || (rebaseExperiment.mirrorWaitingSplit === "both" && pos.recoveries.some((r) => r.kind === "inline" && r.link === removal && r.delta >= r.length));
}

/** Drops what a position remembers of a removal. */
function forget(pos: TextPos, removal: number): void {
  pos.removedBefore?.delete(removal);
  pos.recoveries = pos.recoveries.filter((r) => !(r.kind === "inline" && r.link === removal));
}

/** Joins pieces of a range split by the link `undone`, once `joiner`, its undo, has brought their ends back together. */
function joinRanges(ranges: Range[], undone: number, joiner: number): Range[] {
  if (!ranges.some((range) => range.splitBy === undone)) return ranges;
  const joined: Range[] = [];
  for (const range of ranges) {
    const last = joined[joined.length - 1];
    if (last && last.splitBy === undone && !last.end.gone && !range.start.gone && last.end.blockId === range.start.blockId && last.end.offset === range.start.offset) {
      // An empty second piece ends where the first does: keep the first's end, which still waits
      // for its removed text to come back before it, and add what the second's end waits for.
      const isEmpty = !range.end.gone && range.end.blockId === last.end.blockId && range.end.offset === last.end.offset;
      if (isEmpty && rebaseExperiment.emptyJoin) {
        // An empty second piece stays a piece of its own: its edges wait for their own removed text.
        joined.push(range);
        continue;
      }
      if (isEmpty) {
        for (const r of range.end.recoveries) if (!last.end.recoveries.some((q) => q.link === r.link && q.kind === r.kind)) last.end.recoveries.push(r);
      } else {
        // The joiner's text sat between the pieces, not before the end: an edge later split off
        // the end must not take it in when it comes back (#255).
        range.end.removedBefore?.delete(joiner);
      }
      joined[joined.length - 1] = { start: last.start, end: isEmpty ? last.end : range.end, ...(range.splitBy !== undefined ? { splitBy: range.splitBy } : {}) };
    } else joined.push(range);
  }
  return joined;
}

const ROOT = "\u0000root";
const touchedIds = new WeakMap<AppliedOperation, readonly string[]>();

/**
 * Whether any link in `later` can affect where the ops of `step` apply: it touches one of their
 * blocks or parents, removes one, or reverts one of them. When none can, the step's inverses
 * apply unmapped, in reverse order.
 */
export function isAffectedByLater(step: readonly ChainLink[], later: readonly ChainLink[]): boolean {
  if (later.length === 0 || step.length === 0) return false;
  const ids = new Set<string>();
  for (const link of step) {
    for (const id of touchedBy(link.applied)) ids.add(id);
    for (const id of link.applied.removedIds ?? []) ids.add(id);
  }
  const first = step[0]!.id;
  const last = step[step.length - 1]!.id;
  for (const link of later) {
    if (link.mirror !== undefined && link.mirror >= first && link.mirror <= last) return true;
    if (touchedBy(link.applied).some((id) => ids.has(id))) return true;
    for (const id of link.applied.removedIds ?? []) if (ids.has(id)) return true;
  }
  return false;
}

/** Blocks and parents (ROOT for the top level) an applied operation touches. */
function touchedBy(applied: AppliedOperation): readonly string[] {
  let ids = touchedIds.get(applied);
  if (ids) return ids;
  const op = applied.op;
  switch (op.type) {
    case "insert_block":
      ids = [op.parentId ?? ROOT, op.block.id];
      break;
    case "remove_block":
      ids = [op.blockId, ...(op.removed ? [op.removed.parentId ?? ROOT] : [])];
      break;
    case "move_block":
      ids = [op.blockId, op.parentId ?? ROOT, ...(op.from ? [op.from.parentId ?? ROOT] : [])];
      break;
    case "split_block":
      ids = [op.blockId, op.newBlockId, ...(applied.insertedAt ? [applied.insertedAt.parentId ?? ROOT] : [])];
      break;
    case "merge_block":
      ids = [op.blockId, op.intoBlockId, ...(op.removed ? [op.removed.parentId ?? ROOT] : [])];
      break;
    default:
      ids = [op.blockId];
  }
  touchedIds.set(applied, ids);
  return ids;
}

/** The positions one operation uses, followed through the chain, then turned back into operations. */
class Tracked {
  readonly texts: TextPos[] = [];
  readonly blocks: BlockPos[] = [];
  readonly places: PlacePos[] = [];
  ranges: Range[] = [];
  /** Links that joined pieces of a range back together: they removed text that sat between the pieces. */
  private readonly joiners = new Set<number>();

  readonly op: Operation;

  constructor(op: Operation) {
    this.op = op;
    switch (op.type) {
      case "insert_inline":
      case "split_block":
        this.texts.push(followedPos(op.blockId, op.offset, -1));
        break;
      case "remove_inline":
        this.ranges.push({ start: followedPos(op.blockId, op.offset, 1), end: followedPos(op.blockId, op.offset + op.length, -1) });
        break;
      case "add_mark":
      case "remove_mark":
        this.ranges.push({ start: followedPos(op.blockId, op.from, 1), end: followedPos(op.blockId, op.to, -1) });
        break;
      case "insert_block":
        this.places.push({ parent: op.parentId === null ? null : this.block(op.parentId), index: op.index, recoveries: [] });
        break;
      case "remove_block":
      case "set_block":
        this.block(op.blockId);
        break;
      case "move_block":
        this.block(op.blockId);
        this.places.push({ parent: op.parentId === null ? null : this.block(op.parentId), index: op.index, recoveries: [] });
        break;
      case "merge_block":
        this.block(op.blockId);
        this.texts.push(followedPos(op.intoBlockId, 0, -1));
        break;
    }
  }

  private block(id: BlockId): BlockPos {
    const pos: BlockPos = { id, gone: false, recoveries: [] };
    this.blocks.push(pos);
    return pos;
  }

  /** Adds the ids a link must touch to move any position here, and the links whose mirror can bring one back. */
  watch(ids: Set<string>, mirrors: Set<number>): void {
    const text = (pos: TextPos) => watchText(pos, ids, mirrors);
    this.texts.forEach(text);
    for (const range of this.ranges) {
      text(range.start);
      text(range.end);
    }
    for (const pos of this.blocks) {
      ids.add(pos.id);
      for (const r of pos.recoveries) mirrors.add(r.link);
    }
    for (const place of this.places) {
      if (!place.parent) ids.add(ROOT);
      for (const r of place.recoveries) mirrors.add(r.link);
    }
  }

  map(link: ChainLink): void {
    for (const place of this.places) mapPlace(place, link);
    for (const pos of this.blocks) mapBlock(pos, link);
    for (const pos of this.texts) mapText(pos, link);
    if (this.ranges.length) {
      this.ranges = this.ranges.flatMap((range) => mapRange(range, link, this.joiners));
      if (link.mirror !== undefined && !rebaseExperiment.neverJoin) {
        const count = this.ranges.length;
        this.ranges = joinRanges(this.ranges, link.mirror, link.id);
        if (this.ranges.length < count) this.joiners.add(link.id);
      }
    }
  }

  /** The operations at the mapped positions; none when what they target is gone. */
  result(): Operation[] {
    const op = this.op;
    const blockGone = this.blocks.some((pos) => pos.gone);
    switch (op.type) {
      case "insert_inline": {
        const pos = this.texts[0]!;
        return pos.gone ? [] : [{ type: "insert_inline", blockId: pos.blockId, offset: pos.offset, inlines: op.inlines }];
      }
      case "remove_inline":
      case "add_mark":
      case "remove_mark": {
        const ranges = this.ranges
          .filter((range) => !range.start.gone && !range.end.gone && range.start.blockId === range.end.blockId && range.end.offset > range.start.offset)
          // Pieces in one block run from its end backwards, so removing one never shifts the next.
          .reverse();
        return ranges.map((range): Operation => {
          const blockId = range.start.blockId;
          const from = range.start.offset;
          const to = range.end.offset;
          if (op.type === "remove_inline") return { type: "remove_inline", blockId, offset: from, length: to - from };
          if (op.type === "add_mark") return { type: "add_mark", blockId, from, to, mark: op.mark };
          return { type: "remove_mark", blockId, from, to, markType: op.markType, ...(op.attrs !== undefined ? { attrs: op.attrs } : {}) };
        });
      }
      case "insert_block": {
        const place = this.places[0]!;
        if (place.parent?.gone) return [];
        return [{ type: "insert_block", parentId: place.parent ? place.parent.id : null, index: place.index, block: op.block }];
      }
      case "remove_block":
        return blockGone ? [] : [{ type: "remove_block", blockId: op.blockId }];
      case "set_block":
        return blockGone ? [] : [{ type: "set_block", blockId: op.blockId, ...(op.blockType !== undefined ? { blockType: op.blockType } : {}), ...(op.attrs !== undefined ? { attrs: op.attrs } : {}) }];
      case "move_block": {
        if (blockGone) return [];
        const place = this.places[0]!;
        return [{ type: "move_block", blockId: op.blockId, parentId: place.parent ? place.parent.id : null, index: place.index }];
      }
      case "split_block": {
        const pos = this.texts[0]!;
        if (pos.gone) return [];
        return [{
          type: "split_block",
          blockId: pos.blockId,
          offset: pos.offset,
          newBlockId: op.newBlockId,
          ...(op.newBlockType !== undefined ? { newBlockType: op.newBlockType } : {}),
          ...(op.newBlockAttrs !== undefined ? { newBlockAttrs: op.newBlockAttrs } : {}),
          ...(op.newBlockExtra !== undefined ? { newBlockExtra: op.newBlockExtra } : {}),
        }];
      }
      case "merge_block": {
        const into = this.texts[0]!;
        if (blockGone || into.gone) return [];
        return [{ type: "merge_block", blockId: op.blockId, intoBlockId: into.blockId }];
      }
    }
  }
}

/** Adds what can move a text position, or its anchors: the blocks they are in, and the links whose undo restores them. */
function watchText(pos: TextPos, ids: Set<string>, mirrors: Set<number>): void {
  ids.add(pos.blockId);
  for (const r of pos.recoveries) {
    mirrors.add(r.link);
    if (r.kind === "inline" && r.at) watchText(r.at, ids, mirrors);
  }
}

function removesAny(removed: ReadonlySet<string>, watched: ReadonlySet<string>): boolean {
  const [small, large] = removed.size < watched.size ? [removed, watched] : [watched, removed];
  for (const id of small) if (large.has(id)) return true;
  return false;
}

function follow(items: readonly Tracked[], extra: readonly TextPos[], chain: Iterable<ChainLink>): void {
  let ids: Set<string> | null = null;
  let mirrors: Set<number> | null = null;
  for (const link of chain) {
    if (!ids || !mirrors) {
      ids = new Set();
      mirrors = new Set();
      for (const item of items) item.watch(ids, mirrors);
      for (const pos of extra) watchText(pos, ids, mirrors);
    }
    // Most links (other actors typing elsewhere) touch nothing followed here.
    const watched = ids;
    const touches = touchedBy(link.applied).some((id) => watched.has(id)) || (link.mirror !== undefined && mirrors.has(link.mirror));
    const removed = link.applied.removedIds;
    if (!touches && !(removed && removesAny(removed, watched))) continue;
    for (const item of items) item.map(link);
    for (const pos of extra) mapText(pos, link);
    // Mapping through a link only moves positions into blocks it touches and only adds recoveries
    // for it, so growing the sets keeps them a superset without walking every position again.
    for (const id of touchedBy(link.applied)) ids.add(id);
    mirrors.add(link.id);
  }
}

/**
 * Operations being moved past a chain of applied operations, which can be fed in parts. Several
 * of them can follow one chain together. Filled-in fields are dropped: applying the result fills
 * them in again from the current document.
 */
export class Rebase {
  readonly items: readonly Tracked[];

  constructor(ops: readonly Operation[]) {
    this.items = ops.map((op) => new Tracked(op));
  }

  /** Follows the next part of the chain. */
  through(chain: Iterable<ChainLink>): this {
    follow(this.items, [], chain);
    return this;
  }

  /** The operations at the positions followed so far. */
  result(): Operation[] {
    return this.items.flatMap((item) => item.result());
  }
}

/** A text point moved past a chain the same way, for example the selection undo restores. */
export class PointRebase {
  private readonly pos: TextPos;

  constructor(point: { readonly blockId: BlockId; readonly offset: number }) {
    this.pos = followedPos(point.blockId, point.offset, -1);
  }

  through(chain: Iterable<ChainLink>): this {
    follow([], [this.pos], chain);
    return this;
  }

  /** The point followed so far; null when its block is gone. */
  result(): { blockId: BlockId; offset: number } | null {
    return this.pos.gone ? null : { blockId: this.pos.blockId, offset: this.pos.offset };
  }

  static positions(points: readonly PointRebase[]): TextPos[] {
    return points.map((point) => point.pos);
  }
}

/** Moves several rebases and points past the same part of the chain in one pass. */
export function followTogether(rebases: readonly Rebase[], points: readonly PointRebase[], chain: Iterable<ChainLink>): void {
  follow(rebases.flatMap((rebase) => rebase.items), PointRebase.positions(points), chain);
}

/** Maps operations past a chain of applied operations. */
export function rebaseThrough(ops: readonly Operation[], chain: Iterable<ChainLink>): Operation[] {
  return new Rebase(ops).through(chain).result();
}

// Undo or redo in time linear in the step. Instead of moving each of the step's inverses past
// everything logged since, the later edits in the step's blocks are moved back past the step's
// plain inverses, one op at a time, so each inverse only needs to move past those few edits.
// Only inline edits are moved this way; anything else returns null and the caller maps instead.

/** A later inline edit in one of the step's blocks, at its position in the document the next inverse applies to. */
interface LaterEdit {
  readonly id: number;
  readonly mirror?: number;
  readonly inlines?: readonly Inline[];
  /** Where it inserts (inlines set), or where its removal starts. */
  at: TextPos;
  /** Where its removal ends. */
  readonly end?: TextPos;
}

const blockOps = new Set<Operation["type"]>(["insert_block", "remove_block", "move_block", "split_block", "merge_block"]);

function subtreeIds(block: Block, into: Set<BlockId>): Set<BlockId> {
  const stack = [block];
  for (let next = stack.pop(); next; next = stack.pop()) {
    into.add(next.id);
    if (next.children) stack.push(...next.children);
  }
  return into;
}

/**
 * The later inline edits in the blocks a step touches, kept relative to "the step undone up to
 * the current op". Null when a later change moves, splits, joins, adds or removes one of those
 * blocks, or reverts one of the step's ops: those are left to mapping.
 */
export class LaterTextEdits {
  /**
   * The edits by the block they sit in, each list in log order. An op only meets the edits in
   * the blocks it touches, so it visits those lists and no others.
   */
  private readonly byBlock = new Map<BlockId, LaterEdit[]>();

  private readonly mirrors: ReadonlySet<number>;

  private constructor(edits: LaterEdit[]) {
    for (const edit of edits) this.add(edit);
    this.mirrors = new Set(edits.flatMap((edit) => (edit.mirror === undefined ? [] : [edit.mirror])));
  }

  /** Adds an edit to its block's list, keeping the list in log order. */
  private add(edit: LaterEdit): void {
    const list = this.byBlock.get(edit.at.blockId);
    if (!list) {
      this.byBlock.set(edit.at.blockId, [edit]);
      return;
    }
    let at = list.length;
    // Edits are added in log order, so this only searches when an op moved one into a block it
    // does not count as touched.
    if (at > 0 && list[at - 1]!.id > edit.id) {
      let low = 0;
      while (low < at) {
        const mid = (low + at) >> 1;
        if (list[mid]!.id < edit.id) low = mid + 1;
        else at = mid;
      }
    }
    list.splice(at, 0, edit);
  }

  /** The edits in these blocks, in log order, taken out of the index when `take` is set. */
  private in(blocks: ReadonlySet<BlockId>, take: boolean): LaterEdit[] {
    const found: LaterEdit[] = [];
    for (const id of blocks) {
      const list = this.byBlock.get(id);
      if (!list) continue;
      found.push(...list);
      if (take) this.byBlock.delete(id);
    }
    // Lists of several blocks interleave in the log. Within one list the order is kept, so the
    // sort only has to merge them.
    if (found.length > 0 && blocks.size > 1) found.sort((a, b) => a.id - b.id);
    return found;
  }

  static of(step: readonly ChainLink[], later: readonly ChainLink[]): LaterTextEdits | null {
    if (step.length === 0) return null;
    const ids = new Set<string>();
    for (const link of step) {
      for (const id of touchedBy(link.applied)) ids.add(id);
      for (const id of link.applied.removedIds ?? []) ids.add(id);
    }
    const first = step[0]!.id;
    const last = step[step.length - 1]!.id;
    const edits: LaterEdit[] = [];
    for (const link of later) {
      if (link.mirror !== undefined && link.mirror >= first && link.mirror <= last) return null;
      const op = link.applied.op;
      const touches = touchedBy(link.applied).some((id) => ids.has(id)) || [...(link.applied.removedIds ?? [])].some((id) => ids.has(id));
      if (!touches) continue;
      if (blockOps.has(op.type)) return null;
      const mirror = link.mirror === undefined ? {} : { mirror: link.mirror };
      // Marks and block attrs move no position, so they never change where an inverse applies.
      if (op.type === "insert_inline") edits.push({ id: link.id, ...mirror, inlines: op.inlines, at: textPos(op.blockId, op.offset, 1) });
      else if (op.type === "remove_inline") edits.push({ id: link.id, ...mirror, at: textPos(op.blockId, op.offset, 1), end: textPos(op.blockId, op.offset + op.length, -1) });
    }
    return new LaterTextEdits(edits);
  }

  /** The edits as a chain, at their current positions; with `ops`, only those in blocks the ops touch. */
  links(ops?: readonly Operation[]): ChainLink[] {
    if (!ops) return [...this.byBlock.values()].flat().sort((a, b) => a.id - b.id).map(linkOf);
    return this.in(blocksTouchedBy(ops), false).map(linkOf);
  }

  /**
   * Moves the edits back past one op of the step, given as its plain inverse (applied to the
   * document the edits are relative to now). Text the inverse puts back where an edit inserted
   * goes before that edit's text. False when the edits can't be moved exactly (an edit's removal
   * would split, or an edit brings back text the op works inside): the caller maps instead.
   */
  moveBefore(inverse: readonly Operation[]): boolean {
    for (const op of inverse) if (!this.moveBeforeOp(op)) return false;
    return true;
  }

  private moveBeforeOp(op: Operation): boolean {
    const outer = mirrored;
    try {
      // Each edit applies after the ones before it, so the op follows the edits one by one: the
      // edit moves past the op as it stands at that edit, then the op moves past the edit.
      const removedIds = op.type === "remove_block" && op.removed?.block ? subtreeIds(op.removed.block, new Set()) : undefined;
      const follower = new Tracked(op);
      const join = op.type === "merge_block" ? textPos(op.intoBlockId, op.joinOffset ?? 0, 1) : null;
      // Inline edits in other blocks neither move the op nor are moved by it.
      const blocks = blocksTouchedBy([op]);
      const met = this.in(blocks, true);
      const kept: LaterEdit[] = [];
      // Positions of the op that a later removal reached: where they now sit, the text around them
      // decides the order, so an insert there is left to mapping.
      const collapsed = new WeakSet<TextPos>();
      for (const edit of met) {
        const editLink = linkOf(edit);
        const ops = follower.result().map((current) => (current.type === "merge_block" && join ? { ...current, joinOffset: join.offset } : current));
        // Where the op inserts at the same point as the edit, the op goes after the edit's text
        // only when it waits there for the edit to bring removed text back.
        const point = follower.texts[0];
        const isTie = !!edit.inlines && !!point && !point.gone && point.blockId === edit.at.blockId && point.offset === edit.at.offset;
        // Text inserted where the op waits for another edit to bring removed text back: which side
        // it lands on depends on text that is not there yet, so mapping decides.
        if (edit.inlines && waitsAt(follower, edit.at.blockId, edit.at.offset, edit.mirror)) return false;
        if (edit.inlines && positionsIn(follower).some((pos) => collapsed.has(pos) && !pos.gone && pos.blockId === edit.at.blockId && pos.offset === edit.at.offset)) return false;
        if (edit.end) for (const pos of positionsIn(follower)) if (!pos.gone && pos.blockId === edit.at.blockId && pos.offset >= edit.at.offset && pos.offset <= edit.end.offset) collapsed.add(pos);
        const was = edit.inlines ? positionsOf(follower) : null;
        mirrored = this.mirrors;
        follower.map(editLink);
        // Past an insertion a position stays, moves past the text, or (at its point) picks a side.
        // Anything else is a removal's undo pulling it elsewhere: left to mapping.
        if (was && !movedPlainly(was, positionsOf(follower), edit.at.blockId, edit.at.offset, contentLength(edit.inlines!))) return false;
        mirrored = new Set();
        // The end of the block the op joins into: it never waits for removed text.
        if (join) mapText(join, editLink);
        // An edit that puts back text the op works inside (an undo of a removal that took it) would
        // have to change what the edit inserts: left to mapping.
        if (edit.inlines && reachesInto(follower, edit.at.blockId, edit.at.offset, edit.at.offset + contentLength(edit.inlines))) return false;
        const goesFirst = isTie && point!.blockId === edit.at.blockId && point!.offset > edit.at.offset;
        // A tied undo of a removal that the op does not wait for may still be what brings the next
        // ops' text back: moving it past the op would lose that, so mapping decides.
        if (isTie && !goesFirst && edit.mirror !== undefined) return false;
        if (goesFirst) edit.at = { ...edit.at, bias: -1 };
        for (const current of ops) {
          if (!moveEdit(edit, { id: -1, applied: removedIds ? { op: current, removedIds } : { op: current } })) return false;
        }
        if (goesFirst) edit.at = { ...edit.at, bias: 1 };
        if (!(edit.at.gone && (!edit.end || edit.end.gone))) kept.push(edit);
      }
      // The op moves positions only within the blocks it touches, so the kept edits land in lists
      // that were taken out above and are rebuilt here in log order.
      for (const edit of kept) this.add(edit);
      return true;
    } finally {
      mirrored = outer;
    }
  }
}

function linkOf(edit: LaterEdit): ChainLink {
  const { blockId, offset } = edit.at;
  const op: Operation = edit.inlines
    ? { type: "insert_inline", blockId, offset, inlines: edit.inlines }
    : { type: "remove_inline", blockId, offset, length: edit.end!.offset - offset };
  return edit.mirror === undefined ? { id: edit.id, applied: { op } } : { id: edit.id, applied: { op }, mirror: edit.mirror };
}

/** Moves an edit past one op applied before it. False when its removal would no longer be one range. */
function moveEdit(edit: LaterEdit, link: ChainLink): boolean {
  const op = link.applied.op;
  const { at, end } = edit;
  if (end && !at.gone && (op.type === "insert_inline" || op.type === "split_block") && op.blockId === at.blockId && op.offset > at.offset && op.offset < end.offset) return false;
  mapText(at, link);
  if (end) mapText(end, link);
  if (at.gone && (!end || end.gone)) return true;
  return !end || (!at.gone && !end.gone && at.blockId === end.blockId && end.offset >= at.offset);
}

/** Whether the op's positions fall strictly inside [from, to] of a block, or one of its ranges overlaps it. */
function reachesInto(item: Tracked, blockId: BlockId, from: number, to: number): boolean {
  const inside = (pos: TextPos) => !pos.gone && pos.blockId === blockId && pos.offset > from && pos.offset < to;
  if (item.texts.some(inside)) return true;
  return item.ranges.some(({ start, end }) => inside(start) || inside(end) || (!start.gone && !end.gone && start.blockId === blockId && end.blockId === blockId && start.offset < to && end.offset > from));
}

function positionsIn(item: Tracked): TextPos[] {
  return [...item.texts, ...item.ranges.flatMap((range) => [range.start, range.end])];
}

function positionsOf(item: Tracked): { blockId: BlockId; offset: number; gone: boolean }[] {
  return positionsIn(item).map(({ blockId, offset, gone }) => ({ blockId, offset, gone }));
}

function movedPlainly(before: ReturnType<typeof positionsOf>, after: ReturnType<typeof positionsOf>, blockId: BlockId, at: number, length: number): boolean {
  if (before.length !== after.length) return false;
  return before.every((was, i) => {
    const now = after[i]!;
    if (was.gone || now.gone) return was.gone === now.gone;
    if (now.blockId !== was.blockId) return false;
    if (was.blockId !== blockId || was.offset < at) return now.offset === was.offset;
    if (was.offset > at) return now.offset === was.offset + length;
    return now.offset === at || now.offset === at + length;
  });
}

/** Blocks an op can move a text position in, or out of. */
function blocksTouchedBy(ops: readonly Operation[]): Set<BlockId> {
  const ids = new Set<BlockId>();
  for (const op of ops) {
    if (op.type === "insert_block") subtreeIds(op.block, ids);
    else if (op.type === "remove_block" && op.removed?.block) subtreeIds(op.removed.block, ids);
    if ("blockId" in op) ids.add(op.blockId);
    if (op.type === "split_block") ids.add(op.newBlockId);
    if (op.type === "merge_block") ids.add(op.intoBlockId);
  }
  return ids;
}

/** Whether a position of the op waits at a point for removed text that an edit other than `mirror` brings back. */
function waitsAt(item: Tracked, blockId: BlockId, offset: number, mirror: number | undefined): boolean {
  return positionsIn(item).some((pos) => pos.recoveries.some((r) => {
    if (r.kind !== "inline" || r.link === mirror) return false;
    const anchor = r.at ?? pos;
    return !anchor.gone && anchor.blockId === blockId && anchor.offset === offset;
  }));
}
