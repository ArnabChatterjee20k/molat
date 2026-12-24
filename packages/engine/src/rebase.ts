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
  /** Whether `mirror` was worked out from what the op brings back: someone else's undo doesn't say it. */
  readonly isInferred?: boolean;
  /** The first link of the change it came in with. */
  readonly change?: number;
  /** Whether it arrived as an edit made elsewhere: their undo of it won't say so. */
  readonly isFromElsewhere?: boolean;
  /** Who made it, for a change made here that is in nobody's undo steps, like the height a picture gets once it loads. */
  readonly unrecordedBy?: string;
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
  /** Set on a place an op puts something at. Only a change that says what it reverts brings one back: around text or a block that merely looks to be back, places aren't certain. */
  isPlace?: true;
  /** Set on a place past the start of text that looks to be back since: it may belong further on in it. */
  isGuess?: true;
  /** Set on an edge made inside a range: by which change. It doesn't know what the range waited for before. */
  cutBy?: number;
  /** The removal whose undo last brought its block back. */
  backFrom?: number;
  /** Set on a caret or an end of a selection. */
  readonly isCaret?: true;
  /** The link that an operation takes back, on the edges of its ranges. */
  readonly madeBy?: number;
  /** Where it was when it came to be, and the link it stands for: it is in the text as that link left it. */
  readonly born?: { readonly link: number; readonly blockId: BlockId; readonly offset: number };
  /** Set on an anchor: the removal whose text its undo puts back here. */
  readonly anchorOf?: number;
  /** Removals it was past, whose text goes back before it when undone. Unset for a later edit's position, which is moved past plain inverses only. */
  removedBefore?: Set<number>;
  /**
   * Set on a range's start: removals inside the range after it, by id, with the anchor their text
   * comes back at. That text goes back after the start, and while an anchor sits at the start,
   * text inserted there by others goes after the start too (#230).
   */
  removedAfter?: Map<number, TextPos>;
  /** The latest merge that brought it into a block, or that the split it stands for undoes; earlier ones follow from it. */
  joins?: Join;
}

/**
 * A merge a position came through: the merge's link and the block it joined into. Text that was
 * removed from that block before the merge belongs before everything the merge brought in, so
 * when undo puts it back at the join point it goes before the position (#594). Each one points to
 * the merge the position came through before it, so recording one never copies the others (#635).
 */
interface Join {
  readonly link: number;
  readonly intoBlockId: BlockId;
  readonly earlier: Join | null;
}

interface BlockPos {
  readonly id: BlockId;
  /** Whether it is only there to say what a place is in. */
  readonly isParent: boolean;
  gone: boolean;
  /** The change whose undo put it back. */
  backFrom?: number;
  recoveries: Recovery[];
}

interface PlacePos {
  readonly parent: BlockPos | null;
  index: number;
  recoveries: Recovery[];
  /** The empty block just put in right here, with those inside it. Which sibling moves into it first tells which side of it the place is on. */
  wrapper?: Set<BlockId> | undefined;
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

// The log the chains come from, to follow removed text and join points from one link to a later one.
let logged: ((id: number) => ChainLink | undefined) | null = null;
// The positions followed through that log, by what they stand for. Kept for one replay.
let probes = new Map<string, LogProbe | null>();
// Whether a join point moved a removal's text before a step's end, by removal and end. Kept for one replay.
let movedAtJoin = new Map<string, boolean>();

/**
 * Most position updates one undo or redo may spend restoring a step that later changes touched
 * (about a tenth of a second). Past it, the step is reported as a conflict instead of freezing
 * the editor.
 */
export const REPLAY_WORK_LIMIT = 4_000_000;

/** Thrown, and caught by `withReplayLimits`, when a replay runs out of work. */
class WorkExhausted extends Error {}

/** Counts work against the replay's budget, and stops the replay when there is none left. */
export function spendWork(units: number): void {
  if ((workLeft -= units) < 0) throw new WorkExhausted();
}

/**
 * Runs a replay knowing that only links with these ids get a mirror later in its chains, and
 * stops it after `budget` units of work. Returns null when the budget ran out. `log` finds a
 * logged link by id, so text an undo restores at a merge's join point goes on the right side.
 */
export function withReplayLimits<T>(ids: ReadonlySet<number>, budget: number, replay: () => T, log: ((id: number) => ChainLink | undefined) | null = null): T | null {
  const outer = { mirrored, workLeft, logged, probes, movedAtJoin, logIndex };
  mirrored = ids;
  const workLimit = attempt?.keepsReturned ? Math.max(0, Math.min(budget, attempt.limit - attempt.spent)) : budget;
  workLeft = workLimit;
  logged = log;
  probes = new Map();
  movedAtJoin = new Map();
  logIndex = null;
  try {
    return replay();
  } catch (error) {
    if (error instanceof WorkExhausted) return null;
    throw error;
  } finally {
    if (attempt) attempt.spent += workLimit - Math.max(0, workLeft);
    mirrored = outer.mirrored;
    workLeft = outer.workLeft;
    logged = outer.logged;
    probes = outer.probes;
    movedAtJoin = outer.movedAtJoin;
    logIndex = outer.logIndex;
  }
}

/** One way of working a step out, with or without the text of its own that following alone loses (`textLeftBehind`). */
interface Attempt {
  readonly keepsReturned: boolean;
  readonly limit: number;
  spent: number;
  /** Whether keeping that text would have made a difference. */
  isTextMissed: boolean;
}

let attempt: Attempt | null = null;

/**
 * Works a step out without the text that following alone loses, and once more with it if that makes
 * a difference and fits in what is left of `limit`. The first way always counts in full, so the
 * second can never be why a step is refused. `isBetter` says whether to take the second.
 */
export function replayBothWays<T>(limit: number, replay: () => T, isBetter: (plain: T, kept: T) => boolean): T {
  const outer = attempt;
  const first: Attempt = { keepsReturned: false, limit, spent: 0, isTextMissed: false };
  try {
    attempt = first;
    const plain = replay();
    if (!first.isTextMissed || first.spent >= limit) return plain;
    attempt = { keepsReturned: true, limit, spent: first.spent, isTextMissed: false };
    const kept = replay();
    return isBetter(plain, kept) ? kept : plain;
  } finally {
    attempt = outer;
  }
}

function textPos(blockId: BlockId, offset: number, bias: -1 | 1): TextPos {
  return { blockId, offset, bias, gone: false, recoveries: [] };
}

/** A position of an operation, a point or an anchor: it remembers the removals it was past. */
function followedPos(blockId: BlockId, offset: number, bias: -1 | 1): TextPos {
  return { ...textPos(blockId, offset, bias), removedBefore: new Set() };
}

/** Where the text that a link removed comes back. */
function anchorOf(link: number, { blockId, offset }: { readonly blockId: BlockId; readonly offset: number }): TextPos {
  return { ...followedPos(blockId, offset, -1), anchorOf: link, born: { link, blockId, offset } };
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
/** Whether a range's start sits where removed text from inside the range comes back: it stays before what is inserted there (#230). */
function waitsAfter(pos: TextPos, blockId: BlockId, offset: number): boolean {
  if (!pos.removedAfter || pos.blockId !== blockId || pos.offset !== offset) return false;
  for (const anchor of pos.removedAfter.values()) if (!anchor.gone && anchor.blockId === blockId && anchor.offset === offset) return true;
  return false;
}

function isPinned(pos: TextPos, blockId: BlockId, offset: number): boolean {
  return pos.blockId === blockId && pos.offset === offset && pos.recoveries.some((r) => r.kind === "inline" && r.at !== null && !r.at.gone && r.at.blockId === blockId && r.at.offset === offset);
}

/** One unit of work per merge looked at, so a position that went through many merges costs what they took to make. */
function spendOn(join: Join): Join {
  if (--workLeft < 0) throw new WorkExhausted();
  return join;
}

/** Whether the text that `mirror` puts back was removed from a block the position was merged into, before that merge. */
function isRemovedBeforeJoin(pos: TextPos, mirror: number): boolean {
  // An anchor stays where its own removal's text comes back.
  if (!pos.joins || !logged || mirror === pos.anchorOf) return false;
  // Newest first: once a merge is older than the removal, so are the rest.
  for (let join: Join | null = pos.joins; join && spendOn(join).link > mirror; join = join.earlier) {
    if (satBeforeJoin(mirror, join)) return true;
  }
  return false;
}

/**
 * Whether the text a removal took sat in the block a merge joined into, right before the merge:
 * its anchor is followed from the removal to the merge. Its undo then puts it back before the
 * join point. Text that moved out of that block first (a split, later undone by this merge) does not.
 */
function satBeforeJoin(removalId: number, join: Join): boolean {
  const key = `removed:${removalId}`;
  let probe = probes.get(key);
  if (probe === undefined) {
    const removal = logged?.(removalId)?.applied.op;
    probe = removal?.type === "remove_inline" ? logProbe({ ...followedPos(removal.blockId, removal.offset, -1), anchorOf: removalId }, removalId, (anchor, merge) => !anchor.gone && anchor.blockId === merge.intoBlockId) : null;
    probes.set(key, probe);
  }
  return probe !== null && answerAt(probe, join.link);
}

/**
 * Whether the text that `mirror` puts back was before a position when that came to be, and had been
 * removed already: its anchor is followed from the removal to there. What was removed since has
 * brought the two together, but the text still goes back before the position (#682).
 */
function wasRemovedBefore({ born, anchorOf, bias, isPlace }: TextPos, mirror: number): boolean {
  if (!born || !logged || mirror >= born.link || mirror === anchorOf) return false;
  // Text removed right where other text starts was before it; right where that ends, after it.
  const isRangeEnd = bias < 0 && !isPlace && anchorOf === undefined;
  const key = `born:${mirror}:${born.link}`;
  let probe = probes.get(key);
  if (probe === undefined) {
    const removal = logged(mirror)?.applied.op;
    probe = removal?.type === "remove_inline" ? logProbe({ ...followedPos(removal.blockId, removal.offset, -1), anchorOf: mirror }, mirror, () => false) : null;
    if (probe && born.link > probe.next) followLog(probe, born.link);
    probes.set(key, probe);
  }
  return probe !== null && probe.next !== Infinity && !probe.pos.gone && probe.pos.blockId === born.blockId && (probe.pos.offset < born.offset || (probe.pos.offset === born.offset && !isRangeEnd));
}

/**
 * Whether a split that undoes a merge meets a position that a later merge brought into the same
 * block at or past the first merge's join point. That position is past the join point too.
 */
function isJoinedAfter(pos: TextPos, link: ChainLink): boolean {
  const op = link.applied.op;
  const undone = link.mirror;
  if (op.type !== "split_block" || undone === undefined || !pos.joins || !logged) return false;
  for (let join: Join | null = pos.joins; join && spendOn(join).link > undone; join = join.earlier) {
    if (joinsAtOrPast(undone, join)) return true;
  }
  return false;
}

/** Whether a merge joined its block at or past the join point of an earlier merge into the same block: the earlier join point is followed to it. */
function joinsAtOrPast(earlierId: number, join: Join): boolean {
  const key = `join:${earlierId}`;
  let probe = probes.get(key);
  if (probe === undefined) {
    const earlier = logged?.(earlierId)?.applied.op;
    probe = earlier?.type === "merge_block" && earlier.joinOffset !== undefined
      ? logProbe(followedPos(earlier.intoBlockId, earlier.joinOffset, -1), earlierId, (seam, merge) => !seam.gone && merge.joinOffset !== undefined && seam.blockId === merge.intoBlockId && seam.offset <= merge.joinOffset)
      : null;
    probes.set(key, probe);
  }
  return probe !== null && answerAt(probe, join.link);
}

type MergeOp = Extract<Operation, { type: "merge_block" }>;

/**
 * A position followed through the log from one link on, asked a question just before each merge
 * it reaches. Asking about a later merge follows it further from where it stopped. It visits only
 * the links that can move it, found through the replay's index of the log (#666).
 */
interface LogProbe {
  readonly pos: TextPos;
  /** The next link to follow; Infinity once part of the log is gone. */
  next: number;
  readonly answers: Map<number, boolean>;
  readonly ask: (pos: TextPos, merge: MergeOp) => boolean;
  /** The blocks and links whose ops can move it, as `follow` watches them. */
  readonly ids: Set<string>;
  readonly mirrors: Set<number>;
  /** The next link of each watched list, smallest first. Kept between calls, so a later call goes on from where the last stopped (#690). */
  readonly heap: ListCursor[];
  /** Whether its watched lists are in the heap yet. */
  isStarted: boolean;
}

function logProbe(pos: TextPos, from: number, ask: LogProbe["ask"]): LogProbe {
  const probe: LogProbe = { pos, next: from + 1, answers: new Map(), ask, ids: new Set(), mirrors: new Set(), heap: [], isStarted: false };
  watchText(pos, probe.ids, probe.mirrors);
  return probe;
}

/** The probe's answer just before a merge, following it there first. False when the log there is gone. */
function answerAt(probe: LogProbe, mergeId: number): boolean {
  if (mergeId >= probe.next) followLog(probe, mergeId + 1);
  return probe.answers.get(mergeId) ?? false;
}

/**
 * The ids of the indexed links with one key, in two runs so that indexing more of the log never
 * copies one: `before` holds the links indexed below where indexing started, newest first, and
 * `after` the rest, oldest first. Undo asks about removals newest first, so the index grows down
 * as often as up (#690).
 */
interface LinkList {
  readonly before: number[];
  readonly after: number[];
  /** Probes that have followed every link in it, told when indexing adds one past them. */
  waiting: LogProbe[];
}

/** A place in a link list: `at` counts down through `before`, then up through `after`. */
interface ListCursor {
  id: number;
  readonly list: LinkList;
  isBefore: boolean;
  at: number;
}

/**
 * The logged links of one replay by the ids they touch or remove and by the link they mirror, so
 * a probe goes straight to the links that can move it. Each logged link is read once per replay,
 * however many probes follow it (#666).
 */
interface LogIndex {
  readonly log: (id: number) => ChainLink | undefined;
  /** The links from `lo` up to `hi` are indexed. */
  lo: number;
  hi: number;
  /** Whether the log stops at `hi`. */
  isEnd: boolean;
  readonly byId: Map<string, LinkList>;
  readonly byMirror: Map<number, LinkList>;
}

let logIndex: LogIndex | null = null;

/** Indexes the links from `from` up to `to`, or down from `to - 1` to `from` with `isDown`, at one unit of work for each link and each block it removed. */
function indexLinks(index: LogIndex, from: number, to: number, isDown: boolean): { end: number; isEnd: boolean } {
  const add = <K>(map: Map<K, LinkList>, key: K, id: number) => {
    const list = listOf(map, key);
    const run = isDown ? list.before : list.after;
    if (run[run.length - 1] === id) return;
    run.push(id);
    if (isDown || list.waiting.length === 0) return;
    // A probe that ran out of this list goes on with the new link.
    const probes = list.waiting;
    list.waiting = [];
    for (const probe of probes) {
      if (--workLeft < 0) throw new WorkExhausted();
      heapPush(probe.heap, { id, list, isBefore: false, at: list.after.length - 1 });
    }
  };
  const ids = isDown ? { first: to - 1, step: -1 } : { first: from, step: 1 };
  for (let id = ids.first; isDown ? id >= from : id < to; id += ids.step) {
    const link = index.log(id);
    if (!link) return { end: id, isEnd: true };
    const removedIds = link.applied.removedIds;
    if ((workLeft -= 1 + (removedIds?.size ?? 0)) < 0) throw new WorkExhausted();
    for (const touched of touchedBy(link.applied)) add(index.byId, touched, id);
    for (const removed of removedIds ?? []) add(index.byId, removed, id);
    if (link.mirror !== undefined) add(index.byMirror, link.mirror, id);
  }
  return { end: isDown ? from : to, isEnd: false };
}

/** The replay's index of the log, covering the links from `from` up to `to` or the log's end. */
function indexedLog(log: LogIndex["log"], from: number, to: number): LogIndex {
  let index = logIndex;
  if (!index || index.log !== log) {
    index = { log, lo: from, hi: from, isEnd: false, byId: new Map(), byMirror: new Map() };
    logIndex = index;
  }
  if (from < index.lo) {
    // The log below `lo` is whole wherever a probe starts: it starts at a logged link.
    indexLinks(index, from, index.lo, true);
    index.lo = from;
  }
  if (to > index.hi && !index.isEnd) {
    const { end, isEnd } = indexLinks(index, index.hi, to, false);
    index.hi = end;
    index.isEnd = isEnd;
  }
  return index;
}

/** The cursor at the first link at or past `id` in a list, or null when there is none yet. */
function cursorAt(list: LinkList, id: number): ListCursor | null {
  // `before` runs newest first: the oldest link at or past `id` is the last such one.
  const { before, after } = list;
  if (before.length > 0 && before[0]! >= id) {
    let low = 0;
    let high = before.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (before[mid]! >= id) low = mid;
      else high = mid - 1;
    }
    return { id: before[low]!, list, isBefore: true, at: low };
  }
  let low = 0;
  let high = after.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (after[mid]! < id) low = mid + 1;
    else high = mid;
  }
  return low < after.length ? { id: after[low]!, list, isBefore: false, at: low } : null;
}

/** Moves a cursor to the list's next link; false when the list has none yet. */
function advance(cursor: ListCursor): boolean {
  const { before, after } = cursor.list;
  if (cursor.isBefore) {
    if (cursor.at > 0) {
      cursor.at--;
      cursor.id = before[cursor.at]!;
      return true;
    }
    cursor.isBefore = false;
    cursor.at = -1;
  }
  if (cursor.at + 1 < after.length) {
    cursor.at++;
    cursor.id = after[cursor.at]!;
    return true;
  }
  return false;
}

function listOf<K>(map: Map<K, LinkList>, key: K): LinkList {
  let list = map.get(key);
  if (!list) {
    list = { before: [], after: [], waiting: [] };
    map.set(key, list);
  }
  return list;
}

/** Puts a watched list's next link in the probe's heap, or has the index tell the probe when there is one. One unit of work. */
function watchList<K>(probe: LogProbe, map: Map<K, LinkList>, key: K): void {
  if (--workLeft < 0) throw new WorkExhausted();
  const list = listOf(map, key);
  const cursor = cursorAt(list, probe.next);
  if (cursor) heapPush(probe.heap, cursor);
  else list.waiting.push(probe);
}

/**
 * Follows a probe through the logged links up to `to`, visiting only those that touch what it
 * watches, as `follow` would map them. Each link visited, and each list it starts watching, costs
 * one unit of work. Every recovery counts, and the position's own merges are not asked about. A
 * merge it does not visit joins no block it is in, so the answer there is false.
 */
function followLog(probe: LogProbe, to: number): void {
  const log = logged;
  if (!log || probe.next === Infinity) {
    probe.next = Infinity;
    return;
  }
  const index = indexedLog(log, probe.next, to);
  if (!probe.isStarted) {
    probe.isStarted = true;
    for (const id of probe.ids) watchList(probe, index.byId, id);
    for (const mirror of probe.mirrors) watchList(probe, index.byMirror, mirror);
  }
  const stop = Math.min(to, index.hi);
  const heap = probe.heap;
  const between = function* () {
    while (heap.length > 0 && heap[0]!.id < stop) {
      if (--workLeft < 0) throw new WorkExhausted();
      const cursor = heapPop(heap);
      const id = cursor.id;
      // Several watched lists can hold the same link.
      const isNew = id >= probe.next;
      if (advance(cursor)) heapPush(heap, cursor);
      else cursor.list.waiting.push(probe);
      if (!isNew) continue;
      const link = log(id)!;
      // The position has followed every link before this one that could move it.
      if (link.applied.op.type === "merge_block") probe.answers.set(id, probe.ask(probe.pos, link.applied.op));
      probe.next = id + 1;
      yield link;
      // As in `follow`: what the link touches, and the link itself as a mirror, are watched from here on.
      for (const touched of touchedBy(link.applied)) {
        if (probe.ids.has(touched)) continue;
        probe.ids.add(touched);
        watchList(probe, index.byId, touched);
      }
      if (!probe.mirrors.has(id)) {
        probe.mirrors.add(id);
        watchList(probe, index.byMirror, id);
      }
    }
  };
  const outer = { mirrored, logged };
  mirrored = null;
  logged = null;
  try {
    follow([], [probe.pos], between());
  } finally {
    mirrored = outer.mirrored;
    logged = outer.logged;
  }
  probe.next = to > index.hi && index.isEnd ? Infinity : Math.max(probe.next, stop);
}

type HeapEntry = { id: number };

function heapPush<T extends HeapEntry>(heap: T[], entry: T): void {
  heap.push(entry);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent]!.id <= heap[i]!.id) break;
    [heap[parent], heap[i]] = [heap[i]!, heap[parent]!];
    i = parent;
  }
}

function heapPop<T extends HeapEntry>(heap: T[]): T {
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let least = i;
      if (left < heap.length && heap[left]!.id < heap[least]!.id) least = left;
      if (right < heap.length && heap[right]!.id < heap[least]!.id) least = right;
      if (least === i) break;
      [heap[least], heap[i]] = [heap[i]!, heap[least]!];
      i = least;
    }
  }
  return top;
}

/**
 * Whether a merge's join point moved the text a removal took, between the removal and `to`: a
 * split that undoes an earlier merge took it with the text past that merge's join point, because a
 * later merge brought it into the block there (#610). Followed once with the join rules and once
 * without, each link costing one unit of work. False when part of that log is gone.
 */
function isMovedAtJoin(removalId: number, to: number): boolean {
  const key = `moved:${removalId}:${to}`;
  const known = movedAtJoin.get(key);
  if (known !== undefined) return known;
  const removal = logged?.(removalId)?.applied.op;
  let isMoved = false;
  if (removal?.type === "remove_inline") {
    const anchor = (): TextPos => ({ ...followedPos(removal.blockId, removal.offset, -1), anchorOf: removalId });
    const withJoins = anchor();
    const plain = anchor();
    isMoved = followAnchor(withJoins, removalId, to, true) && followAnchor(plain, removalId, to, false) && (withJoins.gone !== plain.gone || withJoins.blockId !== plain.blockId || withJoins.offset !== plain.offset);
  }
  movedAtJoin.set(key, isMoved);
  return isMoved;
}

/** Follows an anchor through the logged links strictly between two ids, with or without the join rules. False when part of that log is gone. */
function followAnchor(pos: TextPos, from: number, to: number, withJoins: boolean): boolean {
  const log = logged;
  if (!log) return false;
  let isWhole = true;
  const between = function* () {
    for (let id = from + 1; id < to; id++) {
      const link = log(id);
      if (!link) {
        isWhole = false;
        return;
      }
      if (--workLeft < 0) throw new WorkExhausted();
      yield link;
    }
  };
  const outer = { mirrored, logged };
  mirrored = null;
  if (!withJoins) logged = null;
  try {
    follow([], [pos], between());
  } finally {
    mirrored = outer.mirrored;
    logged = outer.logged;
  }
  return isWhole;
}

/** A link with only the mirror that it came with. */
export function stated(link: ChainLink): ChainLink {
  return link.isInferred ? { id: link.id, applied: link.applied, ...(link.change === undefined ? {} : { change: link.change }), ...(link.isFromElsewhere ? { isFromElsewhere: true } : {}), ...(link.unrecordedBy === undefined ? {} : { unrecordedBy: link.unrecordedBy }) } : link;
}

function mapText(pos: TextPos, link: ChainLink, isAfterText = false): void {
  if (link.isInferred && pos.isPlace && link.applied.op.type !== "split_block") {
    if (pos.recoveries.some((r) => r.link === link.mirror && r.kind === "inline" && r.delta > 0)) pos.isGuess = true;
    link = stated(link);
  }
  if ((workLeft -= 1 + pos.recoveries.length) < 0) throw new WorkExhausted();
  const op = link.applied.op;
  for (const r of pos.recoveries) if (r.kind === "inline" && r.at) mapText(r.at, link);
  if (pos.removedAfter) {
    if ((workLeft -= pos.removedAfter.size) < 0) throw new WorkExhausted();
    for (const anchor of pos.removedAfter.values()) mapText(anchor, link);
  }
  if (pos.gone) {
    if (op.type === "insert_block" && takeRecovery(pos.recoveries, link, "block")) {
      pos.gone = false;
      if (link.mirror !== undefined) pos.backFrom = link.mirror;
    }
    return;
  }
  switch (op.type) {
    case "insert_inline": {
      // Put back by the undo that brought the block back: the position counts it already.
      if (link.mirror !== undefined && pos.backFrom === link.mirror && pos.blockId === op.blockId) return;
      const length = contentLength(op.inlines);
      // An undone removal puts its text back at the anchor, before anything inserted there since.
      // A position it collapsed returns into that text, even if later edits carried it elsewhere.
      const index = link.mirror === undefined ? -1 : pos.recoveries.findIndex((r) => r.link === link.mirror && r.kind === "inline" && (r.at ? !r.at.gone && r.at.blockId === op.blockId && r.at.offset === op.offset : pos.blockId === op.blockId && pos.offset === op.offset));
      if (index >= 0) {
        const recovery = pos.recoveries.splice(index, 1)[0] as Extract<Recovery, { kind: "inline" }>;
        // A position at the far edge of the removed text that has since moved past text inserted
        // at that point stays after that text, which now follows the restored text.
        const movedOn = recovery.delta > 0 && recovery.delta >= length && !(pos.blockId === op.blockId && pos.offset === op.offset);
        // One right before the removed text stays before what has come back in between (#682).
        if (recovery.delta === 0 && pos.blockId === op.blockId && pos.offset < op.offset) return;
        if (!movedOn) {
          pos.blockId = op.blockId;
          pos.offset = op.offset + Math.min(recovery.delta, length);
          return;
        }
      }
      if (op.blockId !== pos.blockId) return;
      // A caret goes back into its text wherever that comes back: an undone and redone step that was
      // left out can have been what tells where its anchor belongs (#1100).
      const missed = pos.isCaret && link.mirror !== undefined ? pos.recoveries.findIndex((r) => r.link === link.mirror && r.kind === "inline" && r.delta > 0 && r.length === length) : -1;
      if (missed >= 0) {
        const recovery = pos.recoveries.splice(missed, 1)[0] as Extract<Recovery, { kind: "inline" }>;
        pos.offset = op.offset + recovery.delta;
        return;
      }
      // Text removed from inside a range comes back inside it, after the range's start (#230).
      if (link.mirror !== undefined && pos.removedAfter?.delete(link.mirror) === true && pos.offset === op.offset) return;
      if (waitsAfter(pos, op.blockId, op.offset)) return;
      // Text removed from before the point comes back before it, even where later removals brought
      // the point to it. So does text removed from a block before the point was merged into it.
      const isTextBefore = link.mirror !== undefined && (pos.removedBefore?.delete(link.mirror) === true || (pos.offset === op.offset && (isRemovedBeforeJoin(pos, link.mirror) || (!isAfterText && wasRemovedBefore(pos, link.mirror)))));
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
        if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "inline", delta: pos.offset - op.offset, length: op.length, at: pos.anchorOf !== undefined ? null : anchorOf(link.id, op) });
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
        // Back in the block it was merged from, it is no longer past that block's join point.
        while (pos.joins && spendOn(pos.joins).link >= recovery.link) pos.joins = pos.joins.earlier ?? undefined;
      } else if (pos.offset > op.offset || (pos.offset === op.offset && ((pos.bias > 0 && !isPinned(pos, op.blockId, op.offset)) || isJoinedAfter(pos, link)))) {
        // A redone split (an undone merge) puts back the positions that came from the merged block
        // above; one at the seam that came from elsewhere goes with the text after it, as for any split (#512),
        // and so does one that a later merge brought in at or past the seam (#594).
        pos.blockId = op.newBlockId;
        pos.offset -= op.offset;
      }
      return;
    }
    case "merge_block":
      if (op.blockId !== pos.blockId) return;
      if (canKeep(link)) pos.recoveries.push({ link: link.id, kind: "merge", blockId: op.blockId });
      pos.joins = { link: link.id, intoBlockId: op.intoBlockId, earlier: pos.joins ?? null };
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
    if (back && !(pos.isParent && link.isInferred && op.type === "insert_block") && takeRecovery(pos.recoveries, link, "block")) {
      pos.gone = false;
      if (link.mirror !== undefined) pos.backFrom = link.mirror;
    }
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

/** The ids of a block that holds other blocks but no line yet; undefined for any other block. Each block visited costs one unit of work. */
function emptyWrapper(root: Block): Set<BlockId> | undefined {
  const ids = new Set<BlockId>();
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (!next.children) return undefined;
    if (--workLeft < 0) throw new WorkExhausted();
    ids.add(next.id);
    for (const child of next.children) stack.push(child);
  }
  return ids;
}

/**
 * Follows a sibling being wrapped at a place. The wrapper goes in where its block is, so when a
 * line right before that block was removed, both are at the same gap: a block that comes from after
 * the place takes the wrapper with it, and the place stays before them (#941).
 */
function followWrapper(pos: PlacePos, link: ChainLink, parentId: BlockId | null, seen: (place: BlockPlace) => BlockPlace): void {
  const op = link.applied.op;
  const wrapper = pos.wrapper;
  if (op.type === "insert_block") {
    if (op.parentId !== null && wrapper?.has(op.parentId)) for (const id of emptyWrapper(op.block) ?? []) wrapper.add(id);
    else if (op.parentId === parentId) pos.wrapper = seen(op).index === pos.index && !pos.recoveries.some((r) => r.link === link.mirror) ? emptyWrapper(op.block) : undefined;
    return;
  }
  if (!wrapper) return;
  if (op.type === "move_block" && op.from?.parentId === parentId && op.parentId !== null && wrapper.has(op.parentId)) {
    if (seen(op.from).index >= pos.index) pos.index--;
    pos.wrapper = undefined;
  } else if (touchedBy(link.applied).includes(parentId ?? ROOT)) pos.wrapper = undefined;
}

function afterInsertion(pos: PlacePos, place: BlockPlace, parentId: BlockId | null, link: ChainLink, canRecover = true): void {
  if (place.parentId !== parentId) return;
  const recovery = canRecover && pos.index === place.index ? takeRecovery(pos.recoveries, link, "place") : undefined;
  if (recovery?.kind === "place") pos.index += recovery.after ? 1 : 0;
  else if (pos.index >= place.index) pos.index++;
}

/** Whether a block went into a place's parent with the undo that brought the parent back: the place counts it already. */
function isCountedIn(pos: PlacePos, parentId: BlockId | null, link: ChainLink): boolean {
  return pos.parent !== null && pos.parent.id === parentId && link.mirror !== undefined && pos.parent.backFrom === link.mirror;
}

function mapPlace(pos: PlacePos, link: ChainLink): void {
  if (--workLeft < 0) throw new WorkExhausted();
  const parentId = pos.parent ? pos.parent.id : null;
  const op = link.applied.op;
  followWrapper(pos, link, parentId, (place) => place);
  switch (op.type) {
    case "insert_block":
      if (!isCountedIn(pos, op.parentId, link)) afterInsertion(pos, op, parentId, link);
      return;
    case "remove_block":
    case "merge_block":
      if (op.removed) afterRemoval(pos, op.removed, parentId, link);
      return;
    case "move_block":
      if (op.from) afterRemoval(pos, op.from, parentId, link);
      if (isCountedIn(pos, op.parentId, link)) return;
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

/** Where a moved block sits among its parent's children; `isGone` while it is out of the document. */
interface MovedPlace {
  parentId: BlockId | null;
  index: number;
  isGone: boolean;
}

/** The place of a block inside an inserted subtree, or null when it is not in it. Each block visited costs one unit of work. */
function placeInside(root: Block, rootPlace: BlockPlace, id: BlockId): BlockPlace | null {
  const stack: { block: Block; place: BlockPlace }[] = [{ block: root, place: rootPlace }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (--workLeft < 0) throw new WorkExhausted();
    const { block, place } = next;
    if (block.id === id) return place;
    block.children?.forEach((child, index) => stack.push({ block: child, place: { parentId: block.id, index } }));
  }
  return null;
}

/**
 * Maps the place a block moves to. The index counts the parent's children with the moved block
 * taken out, so the place never moves past the block itself: ops on the block itself (moving,
 * removing or putting it back) leave it alone (they only change where the block sits), and every
 * other op's place is first counted without the block. An op on a block that contains the moved
 * one is an op on a sibling like any other: it maps the place, and also takes the moved block out
 * or puts it back (#588). Mapped as a gap among all the children instead, a no-op
 * move of the block (as undoing a merge records) pushed the place past it, and the index ran off
 * the end (#568).
 */
function mapMoveTarget(pos: PlacePos, moved: MovedPlace, blockId: BlockId, link: ChainLink): void {
  if (--workLeft < 0) throw new WorkExhausted();
  const parentId = pos.parent ? pos.parent.id : null;
  const op = link.applied.op;
  const sitsIn = (place: BlockPlace) => !moved.isGone && place.parentId === moved.parentId;
  const without = (place: BlockPlace): BlockPlace => (sitsIn(place) && place.index > moved.index ? { parentId: place.parentId, index: place.index - 1 } : place);
  const inserted = (place: BlockPlace) => {
    if (sitsIn(place) && place.index <= moved.index) moved.index++;
  };
  const removed = (place: BlockPlace) => {
    if (sitsIn(place) && place.index < moved.index) moved.index--;
  };
  const putBack = (place: BlockPlace) => {
    moved.parentId = place.parentId;
    moved.index = place.index;
    moved.isGone = false;
  };
  if (!("blockId" in op) || op.blockId !== blockId) followWrapper(pos, link, parentId, without);
  switch (op.type) {
    case "insert_block": {
      // Only a removed block can come back, so the subtree is searched only while it is out.
      const place = moved.isGone ? placeInside(op.block, op, blockId) : null;
      if (op.block.id === blockId && place) return putBack(place);
      if (!isCountedIn(pos, op.parentId, link)) afterInsertion(pos, without(op), parentId, link);
      inserted(op);
      if (place) putBack(place);
      return;
    }
    case "remove_block":
    case "merge_block":
      if (op.blockId === blockId) {
        moved.isGone = true;
        return;
      }
      if (op.removed) {
        afterRemoval(pos, without(op.removed), parentId, link);
        removed(op.removed);
      }
      // A block that contains the moved one: it goes too.
      if (link.applied.removedIds?.has(blockId)) moved.isGone = true;
      return;
    case "move_block":
      if (op.blockId === blockId) return putBack(op);
      if (op.from) {
        afterRemoval(pos, without(op.from), parentId, link);
        removed(op.from);
      }
      if (!isCountedIn(pos, op.parentId, link)) afterInsertion(pos, without(op), parentId, link);
      inserted(op);
      return;
    case "split_block":
      if (op.newBlockId === blockId && link.applied.insertedAt) return putBack(link.applied.insertedAt);
      if (link.applied.insertedAt) {
        afterInsertion(pos, without(link.applied.insertedAt), parentId, link, false);
        inserted(link.applied.insertedAt);
      }
      return;
    default:
      return;
  }
}

/**
 * A range, or one piece of it. Pieces stay apart once split, even when an undo brings their edges
 * back together: each edge keeps the removed text it waits for, which a joined range would lose (#512).
 */
interface Range {
  readonly start: TextPos;
  readonly end: TextPos;
}

function copyPos(pos: TextPos, blockId: BlockId, offset: number, bias: -1 | 1): TextPos {
  if (pos.removedBefore && (workLeft -= pos.removedBefore.size) < 0) throw new WorkExhausted();
  return {
    blockId,
    offset,
    bias,
    gone: pos.gone,
    recoveries: pos.recoveries.map((r) => (r.kind === "inline" && r.at ? { ...r, at: copyPos(r.at, r.at.blockId, r.at.offset, -1) } : r)),
    ...(pos.anchorOf !== undefined ? { anchorOf: pos.anchorOf } : {}),
    ...(pos.isPlace ? { isPlace: pos.isPlace } : {}),
    ...(pos.madeBy !== undefined ? { madeBy: pos.madeBy } : {}),
    ...(pos.cutBy !== undefined ? { cutBy: pos.cutBy } : {}),
    // Only for the same position again: a new edge was not there then.
    ...(pos.born && blockId === pos.blockId && offset === pos.offset && bias === pos.bias ? { born: pos.born } : {}),
    ...(pos.isGuess ? { isGuess: pos.isGuess } : {}),
    ...(pos.removedBefore ? { removedBefore: new Set(pos.removedBefore) } : {}),
    ...(pos.joins ? { joins: pos.joins } : {}),
  };
}

/**
 * A new edge inside a range: it shares the edge's block history, but not the removed text the
 * edge waits for at its own offset. An edge ending the first piece never goes back into a merged
 * block: text from there starts after it, so an undone merge takes it along only from past the seam.
 */
function seamPos(edge: TextPos, blockId: BlockId, offset: number, bias: -1 | 1, link: ChainLink): TextPos {
  const pos = copyPos(edge, blockId, offset, bias);
  pos.cutBy = link.id;
  // What the range's start waits for comes back before a piece that starts further on (#682).
  if (bias > 0) for (const r of edge.recoveries) if (r.kind === "inline") (pos.removedBefore ??= new Set()).add(r.link);
  pos.recoveries = pos.recoveries.filter((r) => r.kind !== "inline" && !(bias < 0 && r.kind === "merge"));
  return pos;
}

/** Maps a range. Text inserted, or a split, strictly inside it splits it in two, so the operation never covers new content. */
/**
 * Moves the removals a range's start waits on to the start of a new piece, where `isPast` says
 * their text comes back past the split; the rest is before that piece. With `link`, the moved anchors are mapped through it,
 * for a new start that is already past it.
 */
function handOver(from: TextPos, to: TextPos, isPast: (anchor: TextPos) => boolean, link?: ChainLink): void {
  if (!from.removedAfter) return;
  if ((workLeft -= from.removedAfter.size) < 0) throw new WorkExhausted();
  for (const [id, anchor] of from.removedAfter) {
    if (!isPast(anchor)) {
      (to.removedBefore ??= new Set()).add(id);
      continue;
    }
    from.removedAfter.delete(id);
    if (link) mapText(anchor, link);
    (to.removedAfter ??= new Map()).set(id, anchor);
  }
}

/**
 * The text that following a range through an undone removal alone can lose. That is what comes back
 * away from where the range waits for it: a step that someone undid and redid is left out of the
 * chain, and it can have been what tells that their text goes in between (#1100). And it is what the
 * range held already when one of its edges goes back into its text.
 */
function textLeftBehind({ start, end }: Range, link: ChainLink): Range[] {
  const op = link.applied.op;
  if (link.mirror === undefined || op.type !== "insert_inline" || start.gone || end.gone) return [];
  const length = contentLength(op.inlines);
  const waits = (r: Recovery): r is Extract<Recovery, { kind: "inline" }> => r.kind === "inline" && r.link === link.mirror && r.length === length;
  const first = start.recoveries.find(waits);
  const last = end.recoveries.find(waits);
  if (!first && !last) return [];
  const at = (last ?? first)?.at;
  const held = textHeld(start, end, op.blockId, op.offset, length, link);
  if (!at || (!at.gone && at.blockId === op.blockId && at.offset === op.offset)) return held;
  // An edge made since by a split doesn't say how much of the removed text was the range's.
  if ((!first && isCutSince(start, link.mirror)) || (!last && isCutSince(end, link.mirror))) return held;
  const from = first?.delta ?? 0;
  const to = last?.delta ?? length;
  return from < to ? [...held, { start: seamPos(start, op.blockId, op.offset + from, 1, link), end: seamPos(end, op.blockId, op.offset + to, -1, link) }] : held;
}

function isCutSince({ cutBy }: TextPos, id: number): boolean {
  return cutBy !== undefined && cutBy > id;
}

/** The text a range holds, where it is once `length` more is put in at a place. */
function textHeld(start: TextPos, end: TextPos, blockId: BlockId, offset: number, length: number, link: ChainLink): Range[] {
  if (start.blockId !== blockId || end.blockId !== blockId || start.offset >= end.offset) return [];
  const pieces = offset <= start.offset ? [[start.offset + length, end.offset + length]] : offset >= end.offset ? [[start.offset, end.offset]] : [[start.offset, offset], [offset + length, end.offset + length]];
  return pieces.map(([from, to]) => ({ start: seamPos(start, blockId, from!, 1, link), end: seamPos(end, blockId, to!, -1, link) }));
}

function isEmptyRange({ start, end }: Range): boolean {
  return start.gone || end.gone || (start.blockId === end.blockId && start.offset >= end.offset);
}

/** Whether undoing this removal brings back text of the range, not only text that was right next to it. */
function waitsFor({ start, end }: Range, removal: number | undefined): boolean {
  const waits = (r: Recovery): r is Extract<Recovery, { kind: "inline" }> => r.kind === "inline" && r.link === removal;
  const first = start.recoveries.find(waits);
  const last = end.recoveries.find(waits);
  return (first !== undefined || last !== undefined) && (first?.delta ?? 0) < (last?.delta ?? first!.length);
}

/** Brings the edges of a range together where its own text comes back, when other text came between them. */
function closeRange({ start, end }: Range): void {
  spendWork(start.recoveries.length + end.recoveries.length);
  // From where to where in each removed text the range was. Without text of its own there, that says nothing.
  const waited = new Map<number, { from: number; to: number; at: TextPos }>();
  for (const [edge, isStart] of [[start, true], [end, false]] as const) for (const r of edge.recoveries) {
    if (r.kind !== "inline" || !r.at) continue;
    const { from, to } = waited.get(r.link) ?? { from: 0, to: r.length };
    waited.set(r.link, { from: isStart ? r.delta : from, to: isStart ? to : r.delta, at: r.at });
  }
  let offset = start.offset;
  for (const { from, to, at } of waited.values()) {
    if (from < to && !at.gone && at.blockId === start.blockId && at.offset >= start.offset && at.offset <= end.offset) offset = at.offset;
  }
  start.offset = end.offset = offset;
}

/** Whether two ranges share text. */
function overlaps(a: Range, b: Range): boolean {
  if (a.start.gone || a.end.gone || a.start.blockId !== b.start.blockId || a.end.blockId !== b.end.blockId) return false;
  return a.start.offset < b.end.offset && b.start.offset < a.end.offset;
}

function mapRange(range: Range, link: ChainLink): Range[] {
  const op = link.applied.op;
  const { start, end } = range;
  // Text inserted (or a block split) where the range's start waits for removed text to come back
  // lands after that text once it does, so inside the range: split the range around it. A redo
  // does the same when it lands there and the start goes past its text (#512).
  const waiting = link.mirror === undefined
    ? (op.type === "insert_inline" || op.type === "split_block") && !start.gone && !end.gone && start.blockId === op.blockId && start.offset === op.offset && (end.blockId !== start.blockId || end.offset > start.offset)
      ? start.recoveries.find((r) => r.kind === "inline" && r.at !== null && r.at.blockId === op.blockId && r.at.offset === op.offset)
      : undefined
    : waitingBeforeRedone(range, link);
  if (waiting && (op.type === "insert_inline" || op.type === "split_block")) {
    // The new piece ends where the start's removed text ends once it is back.
    const restoredEnd = copyPos(start, op.blockId, op.offset, -1);
    if (link.mirror !== undefined) forget(restoredEnd, link.mirror);
    restoredEnd.recoveries = restoredEnd.recoveries.map((r) => (r.kind === "inline" && r.at && !r.at.gone && r.at.blockId === op.blockId && r.at.offset === op.offset ? { ...r, delta: r.length } : r));
    const afterStart = op.type === "insert_inline" ? followedPos(op.blockId, op.offset + contentLength(op.inlines), 1) : followedPos(op.newBlockId, 0, 1);
    // Text removed from the range after the start comes back in the second piece.
    afterStart.cutBy = link.id;
    handOver(start, afterStart, () => true, link);
    mapText(start, link);
    mapText(end, link);
    // Text that comes back right where the new piece starts was past the redone text: the piece waits for it (#682).
    for (const r of start.recoveries) {
      if (r.kind === "inline" && r.at && !r.at.gone && r.at.blockId === afterStart.blockId && r.at.offset === afterStart.offset) afterStart.recoveries.push({ ...r, at: copyPos(r.at, r.at.blockId, r.at.offset, r.at.bias) });
    }
    return [{ start, end: restoredEnd }, { start: afterStart, end }];
  }
  // Text removed strictly inside the range comes back inside it when the removal is undone. Split
  // the range at the removed text, so both new edges wait for it and return past it, and what is
  // inserted there meanwhile falls between the pieces. This holds for a removal made by undo or
  // redo too: undoing it brings the text back just the same (#375).
  if (op.type === "remove_inline" && canKeep(link) && !start.gone && !end.gone && start.blockId === op.blockId && end.blockId === op.blockId && op.offset > start.offset && op.offset + op.length < end.offset) {
    const seam = op.offset + op.length;
    const before: Range = { start, end: seamPos(end, op.blockId, seam, -1, link) };
    const after: Range = { start: seamPos(start, op.blockId, seam, 1, link), end };
    // Text removed earlier from past the seam comes back in the second piece. The start of the
    // first piece stays before this removal's text when it comes back, wherever later removals
    // bring the start (#230).
    handOver(start, after.start, (anchor) => anchor.blockId !== op.blockId || anchor.offset >= seam);
    (start.removedAfter ??= new Map()).set(link.id, anchorOf(link.id, op));
    for (const pos of [start, before.end, after.start, end]) mapText(pos, link);
    return [before, after];
  }
  // The end of a range comes back after its start, too, whatever is removed before it (#682).
  if (op.type === "remove_inline" && canKeep(link) && !start.gone && !end.gone && start.blockId === op.blockId && end.blockId === op.blockId && op.offset > start.offset && op.offset < end.offset) {
    (start.removedAfter ??= new Map()).set(link.id, anchorOf(link.id, op));
  }
  // A mirror puts back content that was inside the range when it was removed, so it never splits it,
  // unless that was before the range's own text came: undoing it then parts that text (#941).
  // The new edges sit at the insertion, not at the old edges: they must not inherit removed text
  // an old edge waits for, or undoing that removal pulls the second piece back over the first.
  const madeBy = end.madeBy ?? start.madeBy;
  if ((link.mirror === undefined || (madeBy !== undefined && link.mirror < madeBy)) && !start.gone && !end.gone && start.blockId === end.blockId && (op.type === "insert_inline" || op.type === "split_block") && op.blockId === start.blockId && op.offset > start.offset && op.offset < end.offset) {
    const before: Range = { start, end: seamPos(end, start.blockId, op.offset, -1, link) };
    const afterStart = op.type === "insert_inline" ? seamPos(start, start.blockId, op.offset + contentLength(op.inlines), 1, link) : seamPos(start, op.newBlockId, 0, 1, link);
    // Text removed from past the insertion comes back in the second piece (#230).
    handOver(start, afterStart, (anchor) => anchor.blockId !== op.blockId || anchor.offset > op.offset, link);
    mapText(end, link);
    return [before, { start: afterStart, end }];
  }
  // What goes in right at the end of a range that still holds text is after that text.
  const holdsText = !start.gone && !end.gone && start.blockId === end.blockId && start.offset < end.offset;
  const isEmpty = !start.gone && !end.gone && start.blockId === end.blockId && start.offset === end.offset;
  mapText(start, link);
  mapText(end, link, holdsText);
  // What goes in where nothing is left of the range is not in it: its start must not end up past its end (#863).
  if (isEmpty && !start.gone && !end.gone && (start.blockId === end.blockId ? start.offset > end.offset : op.type === "split_block" && start.blockId === op.newBlockId && end.blockId === op.blockId)) {
    start.blockId = end.blockId;
    start.offset = end.offset;
  }
  return [range];
}

/**
 * For a redo inserting text where a range starts: the removal the start waits for there whose
 * text comes back before the redone text, while the start itself goes past the redone text. Once
 * that removal is undone the start is back before the redone text, which would then be inside.
 */
function waitingBeforeRedone(range: Range, link: ChainLink): Recovery | undefined {
  const op = link.applied.op;
  const { start, end } = range;
  if (op.type !== "insert_inline" || start.gone || end.gone || start.blockId !== op.blockId || start.offset !== op.offset || end.blockId !== start.blockId || end.offset <= start.offset) return undefined;
  const followed = (pos: TextPos) => {
    const probe = copyPos(pos, pos.blockId, pos.offset, pos.bias);
    mapText(probe, link);
    return probe;
  };
  const startAfter = followed(start);
  if (startAfter.gone || startAfter.blockId !== op.blockId || startAfter.offset < op.offset + contentLength(op.inlines)) return undefined;
  return start.recoveries.find((r) => {
    if (r.kind !== "inline" || r.link === link.mirror || r.at === null || r.at.gone || r.at.blockId !== op.blockId || r.at.offset !== op.offset) return false;
    const anchor = followed(r.at);
    return !anchor.gone && anchor.blockId === op.blockId && anchor.offset === op.offset;
  });
}

/** Drops what a position remembers of a removal. */
function forget(pos: TextPos, removal: number): void {
  pos.removedBefore?.delete(removal);
  pos.recoveries = pos.recoveries.filter((r) => !(r.kind === "inline" && r.link === removal));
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
  const ids = blocksOfStep(step);
  const first = step[0]!.id;
  const last = step[step.length - 1]!.id;
  for (const link of later) {
    if (link.mirror !== undefined && link.mirror >= first && link.mirror <= last) return true;
    if (touchedBy(link.applied).some((id) => ids.has(id))) return true;
    for (const id of link.applied.removedIds ?? []) if (ids.has(id)) return true;
  }
  return false;
}

/** The blocks and parents that the ops of a step touch, with the blocks inside those it inserted: undoing that takes them too. And the lines and blocks it copied, which can be in one it struck. */
function blocksOfStep(step: readonly ChainLink[]): Set<string> {
  const ids = new Set<string>();
  for (const { applied } of step) {
    for (const id of touchedBy(applied)) ids.add(id);
    for (const id of applied.removedIds ?? []) ids.add(id);
    if (applied.op.type === "insert_block") subtreeIds(applied.op.block, ids);
    for (const { from } of applied.copies ?? []) ids.add(from.blockId);
    for (const from of applied.copiedBlocks?.values() ?? []) ids.add(from);
  }
  return ids;
}

const addsContent = new Set<Operation["type"]>(["insert_inline", "insert_block", "move_block", "split_block", "merge_block"]);

/**
 * The step's insertions of blocks that a later change, or a later op of the step, may have put
 * something else in. Undoing one must not take that along, so what is left in it has to be looked
 * at first (#741).
 */
export function insertionsAddedTo(step: readonly ChainLink[], later: readonly ChainLink[]): Set<number> {
  const insertionOf = new Map<string, number>();
  for (const { id, applied } of step) if (applied.op.type === "insert_block") for (const blockId of subtreeIds(applied.op.block, new Set())) insertionOf.set(blockId, id);
  const found = new Set<number>();
  if (insertionOf.size === 0) return found;
  for (const links of [step, later]) {
    for (const { applied } of links) {
      if (!addsContent.has(applied.op.type)) continue;
      for (const id of touchedBy(applied)) {
        const insertion = insertionOf.get(id);
        if (insertion !== undefined) found.add(insertion);
      }
    }
  }
  return found;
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

/**
 * A range's pieces, each block's from its end backwards, so removing one never shifts the next.
 * They start in document order, but a split and a merge can put them in one block in another
 * order (#697). Each piece costs one unit of work.
 */
function endBackwards(pieces: readonly Range[]): Range[] {
  const reversed = [...pieces].reverse();
  if (reversed.length < 2) return reversed;
  if ((workLeft -= reversed.length) < 0) throw new WorkExhausted();
  const blockOrder = new Map<BlockId, number>();
  for (const { start } of reversed) if (!blockOrder.has(start.blockId)) blockOrder.set(start.blockId, blockOrder.size);
  return reversed.sort((a, b) => blockOrder.get(a.start.blockId)! - blockOrder.get(b.start.blockId)! || b.start.offset - a.start.offset);
}

/** The positions one operation uses, followed through the chain, then turned back into operations. */
class Tracked {
  readonly texts: TextPos[] = [];
  readonly blocks: BlockPos[] = [];
  readonly places: PlacePos[] = [];
  ranges: Range[] = [];
  /** For a move whose `from` is filled in: where the moved block sits now, so its target is mapped without it. */
  private readonly moved: MovedPlace | null;
  /** For a merge: the merges its join point had come through before each split that took it along. */
  private readonly joinsBeforeSplit = new Map<number, Join | undefined>();

  readonly op: Operation;

  /** `reverts` is the link this op undoes, when it is an inverse: a split undoing a merge sits at its join point. */
  constructor(op: Operation, reverts?: ChainLink) {
    const followed = (blockId: BlockId, offset: number, bias: -1 | 1): TextPos => (reverts ? { ...followedPos(blockId, offset, bias), madeBy: reverts.id, born: { link: reverts.id, blockId, offset } } : followedPos(blockId, offset, bias));
    this.op = op;
    this.moved = op.type === "move_block" && op.from ? { parentId: op.from.parentId, index: op.from.index, isGone: false } : null;
    switch (op.type) {
      case "insert_inline":
        this.texts.push({ ...followed(op.blockId, op.offset, -1), isPlace: true });
        break;
      case "split_block": {
        const pos = followed(op.blockId, op.offset, -1);
        // It splits at the merge's join point, so it goes past text put back there that the into-block lost before the merge.
        if (reverts?.applied.op.type === "merge_block" && reverts.applied.op.intoBlockId === op.blockId) pos.joins = { link: reverts.id, intoBlockId: op.blockId, earlier: null };
        this.texts.push({ ...pos, isPlace: true });
        break;
      }
      case "remove_inline":
        this.ranges.push({ start: followed(op.blockId, op.offset, 1), end: followed(op.blockId, op.offset + op.length, -1) });
        break;
      case "add_mark":
      case "remove_mark":
        this.ranges.push({ start: followed(op.blockId, op.from, 1), end: followed(op.blockId, op.to, -1) });
        break;
      case "insert_block":
        this.places.push({ parent: op.parentId === null ? null : this.block(op.parentId, true), index: op.index, recoveries: [] });
        break;
      case "remove_block":
      case "set_block":
        this.block(op.blockId);
        break;
      case "move_block":
        this.block(op.blockId);
        this.places.push({ parent: op.parentId === null ? null : this.block(op.parentId, true), index: op.index, recoveries: [] });
        break;
      case "merge_block":
        this.block(op.blockId);
        this.block(op.intoBlockId);
        // Where the two blocks met. A split before it takes it along, so they join there again (#741).
        this.texts.push(followed(op.intoBlockId, op.joinOffset ?? 0, 1));
        break;
    }
  }

  private block(id: BlockId, isParent = false): BlockPos {
    const pos: BlockPos = { id, isParent, gone: false, recoveries: [] };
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
    // Ops among the moved block's siblings shift where it sits.
    if (this.moved) ids.add(this.moved.parentId ?? ROOT);
  }

  map(link: ChainLink): void {
    const moved = this.moved;
    for (const place of this.places) {
      if (moved && this.op.type === "move_block") mapMoveTarget(place, moved, this.op.blockId, link);
      else mapPlace(place, link);
    }
    for (const pos of this.blocks) mapBlock(pos, link);
    if (this.op.type === "merge_block") this.mapJoin(this.op, link);
    else for (const pos of this.texts) mapText(pos, link);
    if (this.ranges.length) {
      const keepsReturned = attempt?.keepsReturned === true;
      if (link.mirror === undefined || link.applied.op.type !== "insert_inline" || !attempt || (!keepsReturned && attempt.isTextMissed)) this.ranges = this.ranges.flatMap((range) => mapRange(range, link));
      else this.mapReturn(link, attempt);
    }
  }

  /** Maps the ranges through text that comes back, and keeps what they would lose with it, or notes that they do. */
  private mapReturn(link: ChainLink, attempt: Attempt): void {
    const spend = (units: number) => {
      if (attempt.keepsReturned) spendWork(units);
      else attempt.spent += units;
    };
    const back = this.ranges.flatMap((range) => {
      spend(1 + range.start.recoveries.length + range.end.recoveries.length);
      return textLeftBehind(range, link);
    });
    this.ranges = this.ranges.flatMap((range) => {
      const staysEmpty = isEmptyRange(range) && !waitsFor(range, link.mirror);
      const pieces = mapRange(range, link);
      if (staysEmpty) for (const piece of pieces) if (!isEmptyRange(piece)) {
        if (attempt.keepsReturned) closeRange(piece);
        else attempt.isTextMissed = true;
      }
      return pieces;
    });
    for (const part of back) {
      if (!attempt.keepsReturned && (attempt.isTextMissed || attempt.spent >= attempt.limit)) return;
      spend(this.ranges.length);
      if (this.ranges.some((range) => overlaps(range, part))) continue;
      if (attempt.keepsReturned) this.ranges.push(part);
      else attempt.isTextMissed = true;
    }
  }

  /**
   * Maps the point where a merge joins its block. A split there takes the point along, so that
   * text after the split stays before the joined block (#741). A split that undoes a merge only
   * takes it back to where that merge brought it from, and never into the joined block itself.
   */
  private mapJoin(merge: Extract<Operation, { type: "merge_block" }>, link: ChainLink): void {
    const op = link.applied.op;
    let point = this.texts[0]!;
    if (op.type === "split_block") {
      if (op.newBlockId === merge.blockId) return;
      const { blockId, joins } = point;
      point = this.texts[0] = { ...point, bias: link.mirror === undefined ? 1 : -1 };
      mapText(point, link);
      if (point.blockId !== blockId) this.joinsBeforeSplit.set(link.id, joins);
      return;
    }
    mapText(point, link);
    // Undoing a split that took the point along is not one more merge it came through.
    if (op.type === "merge_block" && link.mirror !== undefined && this.joinsBeforeSplit.has(link.mirror) && point.joins?.link === link.id) point.joins = this.joinsBeforeSplit.get(link.mirror);
  }

  /** Whether text goes back to a place that is only believed to be right. */
  get isGuess(): boolean {
    return this.op.type === "insert_inline" && this.texts.some((pos) => pos.isGuess);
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
        const ranges = endBackwards(this.ranges.filter((range) => !range.start.gone && !range.end.gone && range.start.blockId === range.end.blockId && range.end.offset > range.start.offset));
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
        return blockGone ? [] : [{ type: "set_block", blockId: op.blockId, ...(op.blockType !== undefined ? { blockType: op.blockType } : {}), ...(op.attrs !== undefined ? { attrs: op.attrs } : {}), ...(op.suggestion !== undefined ? { suggestion: op.suggestion } : {}) }];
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
        // Where they met can be on a line that is gone while the first block is still there.
        const intoBlockId = into.gone && !this.blocks[1]!.gone ? op.intoBlockId : into.blockId;
        if (this.blocks[0]!.gone || (into.gone && this.blocks[1]!.gone) || intoBlockId === op.blockId) return [];
        return [{ type: "merge_block", blockId: op.blockId, intoBlockId }];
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

/** Whether two sets have something in common. */
function meets<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  for (const id of small) if (large.has(id)) return true;
  return false;
}

/** How many links of a long chain are passed over at once when none of them matters. */
const PART_LENGTH = 128;

/**
 * A chain that many operations follow one after another, such as the rest of the step they are in.
 * It knows which blocks each part of it touches, so an operation passes over the parts that have
 * nothing to do with it instead of looking at every link. Links may be added to the end later.
 */
export class LongChain {
  private readonly links: readonly ChainLink[];
  private readonly start: number;
  private readonly parts: { readonly ids: ReadonlySet<string>; readonly mirrors: ReadonlySet<number> }[];

  constructor(links: readonly ChainLink[], start = 0, parts: LongChain["parts"] = []) {
    this.links = links;
    this.start = start;
    this.parts = parts;
  }

  /** The chain from its link `start` on. */
  from(start: number): LongChain {
    return new LongChain(this.links, start, this.parts);
  }

  /** The links in order, but not the parts of the chain that touch none of these blocks and revert none of these links. The sets may grow on the way. */
  *around(ids: ReadonlySet<string>, mirrors: ReadonlySet<number>): Generator<ChainLink> {
    for (let i = this.start; i < this.links.length; ) {
      const end = i - (i % PART_LENGTH) + PART_LENGTH;
      const part = end <= this.links.length ? this.part(end / PART_LENGTH - 1) : null;
      if (part && !meets(part.ids, ids) && !meets(part.mirrors, mirrors)) i = end;
      else for (; i < end && i < this.links.length; i++) yield this.links[i]!;
    }
  }

  private part(index: number): LongChain["parts"][number] {
    let part = this.parts[index];
    if (!part) {
      const links = this.links.slice(index * PART_LENGTH, (index + 1) * PART_LENGTH);
      part = this.parts[index] = {
        ids: new Set(links.flatMap(({ applied }) => [...touchedBy(applied), ...(applied.removedIds ?? [])])),
        mirrors: new Set(links.flatMap(({ mirror }) => (mirror === undefined ? [] : [mirror]))),
      };
    }
    return part;
  }
}

/** The blocks a text or a block can be in, or be, after an operation: those it touches, without the ones that only hold them. */
function blocksChangedBy(op: Operation): BlockId[] {
  if (op.type === "insert_block") return [op.block.id];
  return [op.blockId, ...(op.type === "split_block" ? [op.newBlockId] : op.type === "merge_block" ? [op.intoBlockId] : [])];
}

/** What moves each of several items that follow one chain, so that a link only moves the items it has to do with. */
class ItemsNear {
  /** The items by the ids a link must touch to move them. */
  private readonly byId = new Map<string, Set<number>>();
  /** The items by the links whose undo can move them. */
  private readonly byMirror = new Map<number, Set<number>>();

  constructor(items: readonly Tracked[]) {
    items.forEach((item, index) => {
      const ids = new Set<string>();
      const mirrors = new Set<number>();
      item.watch(ids, mirrors);
      this.add(index, ids, mirrors);
    });
  }

  /** Notes that these ids and the undo of these links move an item from now on, too. */
  add(index: number, ids: Iterable<string>, mirrors: Iterable<number>): void {
    for (const id of ids) addTo(this.byId, id, index);
    for (const mirror of mirrors) addTo(this.byMirror, mirror, index);
  }

  /** The items that a link may move, in order. */
  movedBy({ applied, mirror }: ChainLink): number[] {
    const found = new Set<number>(mirror === undefined ? [] : this.byMirror.get(mirror));
    const from = (id: string) => this.byId.get(id)?.forEach((index) => found.add(index));
    touchedBy(applied).forEach(from);
    applied.removedIds?.forEach(from);
    return [...found].sort((a, b) => a - b);
  }
}

function addTo<K>(map: Map<K, Set<number>>, key: K, index: number): void {
  const known = map.get(key);
  if (known) known.add(index);
  else map.set(key, new Set([index]));
}

function follow(items: readonly Tracked[], extra: readonly TextPos[], chain: Iterable<ChainLink> | LongChain): void {
  if (Array.isArray(chain) && chain.length === 0) return;
  const ids = new Set<string>();
  const mirrors = new Set<number>();
  for (const item of items) item.watch(ids, mirrors);
  for (const pos of extra) watchText(pos, ids, mirrors);
  const near = items.length > 1 ? new ItemsNear(items) : null;
  for (const link of chain instanceof LongChain ? chain.around(ids, mirrors) : chain) {
    // Most links (other actors typing elsewhere) touch nothing followed here.
    const touches = touchedBy(link.applied).some((id) => ids.has(id)) || (link.mirror !== undefined && mirrors.has(link.mirror));
    const removed = link.applied.removedIds;
    if (!touches && !(removed && meets(removed, ids))) continue;
    if (near) {
      for (const index of near.movedBy(link)) {
        items[index]!.map(link);
        near.add(index, items[index]!.places.length > 0 ? touchedBy(link.applied) : blocksChangedBy(link.applied.op), canKeep(link) ? [link.id] : []);
      }
    } else for (const item of items) item.map(link);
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

  /** `reverts` is the link these ops undo, when they are its inverse. */
  constructor(ops: readonly Operation[], reverts?: ChainLink) {
    this.items = ops.map((op) => new Tracked(op, reverts));
  }

  /** Follows the next part of the chain. */
  through(chain: Iterable<ChainLink> | LongChain): this {
    follow(this.items, [], chain);
    return this;
  }

  /** Whether text goes back to a place that is only believed to be right. */
  get isGuess(): boolean {
    return this.items.some((item) => item.isGuess);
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
    this.pos = { ...followedPos(point.blockId, point.offset, -1), isCaret: true };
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

/** Operations that add, remove or place blocks. */
export const blockOps: ReadonlySet<Operation["type"]> = new Set<Operation["type"]>(["insert_block", "remove_block", "move_block", "split_block", "merge_block"]);

export function subtreeIds(block: Block, into: Set<BlockId>): Set<BlockId> {
  const stack = [block];
  for (let next = stack.pop(); next; next = stack.pop()) {
    into.add(next.id);
    for (const child of next.children ?? []) stack.push(child);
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

  /** The step being undone or redone. */
  private readonly step: readonly ChainLink[];

  /**
   * The latest merge in the step that a later split in the step, undoing an earlier merge, can
   * meet; -1 when there is none. Only text removed before it can be moved at a join point (#647).
   */
  private readonly lastMergeBeforeJoinSplit: number;

  /** For each link of the step: the oldest removal whose text the step put back after it. */
  private readonly oldestPutBack: readonly number[];

  private constructor(edits: LaterEdit[], step: readonly ChainLink[]) {
    this.step = step;
    let lastMerge = -1;
    let found = -1;
    for (const link of step) {
      const type = link.applied.op.type;
      if (type === "merge_block") lastMerge = link.id;
      else if (type === "split_block" && link.mirror !== undefined && link.mirror < lastMerge) found = lastMerge;
    }
    this.lastMergeBeforeJoinSplit = found;
    const oldest = new Array<number>(step.length);
    let next = Infinity;
    for (let i = step.length - 1; i >= 0; i--) {
      oldest[i] = next;
      const { mirror, applied } = step[i]!;
      if (applied.op.type === "insert_inline" && mirror !== undefined && mirror < next) next = mirror;
    }
    this.oldestPutBack = oldest;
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
    const ids = blocksOfStep(step);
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
    return new LaterTextEdits(edits, step);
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
  moveBefore(inverse: readonly Operation[], reverts?: ChainLink): boolean {
    for (const op of inverse) if (!this.moveBeforeOp(op, reverts)) return false;
    return true;
  }

  /**
   * Whether the step, after one of these merges, did something at its join point that the undo
   * has already reverted: put back text from before the join point, or undid an earlier merge
   * the join point is at or past.
   */
  private actsAtJoin(joins: Join): boolean {
    return this.step.some((link) => {
      const undone = link.mirror;
      if (undone === undefined) return false;
      const type = link.applied.op.type;
      for (let join: Join | null = joins; join && spendOn(join).link > undone; join = join.earlier) {
        if (link.id > join.link && ((type === "insert_inline" && satBeforeJoin(undone, join)) || (type === "split_block" && joinsAtOrPast(undone, join)))) return true;
      }
      return false;
    });
  }

  private moveBeforeOp(op: Operation, reverts: ChainLink | undefined): boolean {
    const outer = mirrored;
    try {
      // Each edit applies after the ones before it, so the op follows the edits one by one: the
      // edit moves past the op as it stands at that edit, then the op moves past the edit.
      const removedIds = op.type === "remove_block" && op.removed?.block ? subtreeIds(op.removed.block, new Set()) : undefined;
      const follower = new Tracked(op, reverts);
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
        // Text inserted where a split undoes a merge, when the step acted at the join point: which
        // side it is on depends on what the step did there, which the undo has already reverted,
        // so mapping decides (#594).
        if (isTie && point!.joins && this.actsAtJoin(point!.joins)) return false;
        // Text put back where a later edit inserted, after the step moved it at a join point: a merge
        // brought it into a block past an earlier merge's join point, so a split undoing that merge
        // took it along (#610). The seam rule (#594) is only for text removed from the block merged
        // into, so mapping decides (#647).
        if (isTie && op.type === "insert_inline" && reverts?.applied.op.type === "remove_inline" && reverts.id < this.lastMergeBeforeJoinSplit && isMovedAtJoin(reverts.id, this.step[this.step.length - 1]!.id + 1)) return false;
        // Text the step put back here can have been before what this op took out, and removed even
        // earlier. Then an edit before that text is before this place too, so mapping decides (#682).
        if (isTie && reverts && (this.oldestPutBack[reverts.id - this.step[0]!.id] ?? Infinity) < reverts.id) return false;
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
