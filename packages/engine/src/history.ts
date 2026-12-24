import type { AppliedOperation } from "./apply-operation.ts";
import { invertOperation } from "./apply-operation.ts";
import { copiesAgain } from "./copied-text.ts";
import { Rebase } from "./rebase.ts";
import type { ChainLink } from "./rebase.ts";
import { contentLength, contentText } from "./inline.ts";
import type { Operation } from "./operation.ts";
import { isTextRun } from "./model.ts";
import { noChanges } from "./undone-elsewhere.ts";
import type { ChangesElsewhere } from "./undone-elsewhere.ts";
import type { Actor, BlockId, Inline, Selection } from "./model.ts";

// Undo history. Every applied operation goes into one append-only log, shared by all actors.
// A history step is a range of that log. Undo inverts the step's operations and maps them past
// everything applied after the step (other actors' edits, and this actor's own later steps and
// their undos), so the work happens when someone undoes, never per keystroke.

/** Typing within this many milliseconds, at the end of the previous insert, joins the same undo step. */
export const TYPING_GROUP_DELAY = 500;
/** Undo steps kept per actor. */
export const HISTORY_DEPTH = 200;
/** Operations one typing step can hold before typing starts a new step. */
const TYPING_GROUP_LIMIT = 100;

type Typing = { readonly kind: "insert" | "delete"; readonly blockId: BlockId; readonly offset: number };

/** One undo (or redo) step: the log range [start, end) it reverts, and the selection before it. */
export interface HistoryStep {
  readonly start: number;
  readonly end: number;
  readonly selection: Selection;
  /** When the step last grew, in ms. */
  readonly time: number;
  /** Set while the step is a run of typing (or deleting) that the next keystroke can join. */
  readonly typing?: Typing;
  /** The history's length when taking it back was refused only for being too much work: it waits for the other steps, and for something to change. */
  readonly setAsideAt?: number;
}

export interface ActorHistory {
  readonly undo: readonly HistoryStep[];
  readonly redo: readonly HistoryStep[];
}

/** The shared log. `entries[i]` has id `base + i`. Appending mutates it; a state that is not the newest copies it first. */
interface OperationLog {
  readonly entries: ChainLink[];
  readonly base: number;
  /** The entry that joined each block to another or removed it, for blocks that are still gone. */
  readonly gone: Map<BlockId, number>;
  /** The latest entries that removed each text, by what it says, for text not known to be back. */
  readonly removed: Map<string, readonly number[]>;
}

/** Undo and redo stacks for every actor, so undoing one actor's changes leaves the others' alone. */
export interface History {
  readonly actors: ReadonlyMap<string, ActorHistory>;
  readonly log: OperationLog;
  /** Number of log entries this state has seen. */
  readonly length: number;
  /** The latest changes from elsewhere, for telling when one takes others back. */
  readonly elsewhere: ChangesElsewhere;
}

export function createHistory(): History {
  return { actors: new Map(), log: { entries: [], base: 0, gone: new Map(), removed: new Map() }, length: 0, elsewhere: noChanges };
}

export function actorKey(actor: Actor): string {
  return `${actor.kind}:${actor.id}`;
}

export function historyOf(history: History, actor: Actor): ActorHistory {
  return history.actors.get(actorKey(actor)) ?? { undo: [], redo: [] };
}

/**
 * The step an actor's undo or redo takes next: the newest that isn't set aside. When all are, the
 * newest refused before the latest change, as it may work now. None if they would all be refused again.
 */
export function nextStep(history: History, actor: Actor, stack: "undo" | "redo"): HistoryStep | undefined {
  const steps = historyOf(history, actor)[stack];
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i]!.setAsideAt === undefined) return steps[i];
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i]!.setAsideAt! < history.length) return steps[i];
  return undefined;
}

/** The log entry with an id. */
export function logEntry(history: History, id: number): ChainLink {
  return history.log.entries[id - history.log.base]!;
}

/** Log entries with ids in [from, to), in order. */
export function logRange(history: History, from: number, to: number = history.length): readonly ChainLink[] {
  return history.log.entries.slice(from - history.log.base, to - history.log.base);
}

function append(history: History, applied: readonly AppliedOperation[], mirrors: readonly (number | undefined)[] | undefined, isFromElsewhere: boolean, made: Pick<ChainLink, "isFromElsewhere" | "unrecordedBy">, copies?: ReadonlyMap<number, AppliedOperation["copies"]>): OperationLog {
  let log = history.log;
  // Another state built on the same log already appended past this one: branch off a copy.
  if (log.base + log.entries.length !== history.length) log = logOf(log.entries.slice(0, history.length - log.base), log.base);
  applied.forEach((op, i) => {
    const known = mirrors?.[i];
    const mirror = known ?? revertedBy(log, op.op, applied[i + 1]?.op, history.length, isFromElsewhere);
    noteRemoval(log, op, history.length + i, mirror);
    log.entries.push({ id: history.length + i, applied: withCopies(op, copies?.get(i), known === undefined ? undefined : log.entries[known - log.base]?.applied.copiedBlocks), change: history.length, ...(mirror === undefined ? {} : { mirror }), ...(mirror !== known ? { isInferred: true } : {}), ...made });
  });
  return log;
}

/** The op with what it says about copies. `copiedBlocks` are those of the op it takes back: the blocks keep their ids. */
function withCopies(applied: AppliedOperation, copies: AppliedOperation["copies"], copiedBlocks: AppliedOperation["copiedBlocks"]): AppliedOperation {
  return copies || copiedBlocks ? { ...applied, ...(copies ? { copies } : {}), ...(copiedBlocks ? { copiedBlocks } : {}) } : applied;
}

function logOf(entries: ChainLink[], base: number): OperationLog {
  const log: OperationLog = { entries, base, gone: new Map(), removed: new Map() };
  for (const { id, applied, mirror } of entries) noteRemoval(log, applied, id, mirror);
  return log;
}

/** How many entries back text that comes back is looked for, all its removals together. */
const RETURN_LIMIT = 1000;
/** How many removals of the same text are told apart. */
const SAME_TEXT_LIMIT = 8;

/**
 * The entry that an op without a mirror takes back, if any. Someone else's undo arrives without
 * saying what it reverts, but only undoing a join or a removal brings a block back by its id, and
 * the same text put back where it was removed is that text again. Then positions that were in it
 * go back with it (#741). Text is only looked for in edits from elsewhere: an undo made here
 * says what it reverts. The change starts at `start`, and `next` is what it does after `op`.
 */
function revertedBy(log: OperationLog, op: Operation, next: Operation | undefined, start: number, isFromElsewhere: boolean): number | undefined {
  if (op.type === "split_block" || op.type === "insert_block") {
    const gone = log.gone.get(op.type === "split_block" ? op.newBlockId : op.block.id);
    const type = gone === undefined ? undefined : log.entries[gone - log.base]?.applied.op.type;
    return type === (op.type === "split_block" ? "merge_block" : "remove_block") ? gone : undefined;
  }
  if (!isFromElsewhere || op.type !== "insert_inline" || log.removed.size === 0) return undefined;
  const split = splitJustBefore(log, op.blockId, start);
  let left = RETURN_LIMIT;
  for (const entry of [...(log.removed.get(textKey(op.inlines)) ?? [])].reverse()) {
    // Text moved within one change is not back.
    if (entry >= start) continue;
    if (entry < log.base || (left -= start - entry) < 0) return undefined;
    const link = log.entries[entry - log.base]!;
    const inverse = invertOperation(link.applied.op);
    if (!inverse.ok) continue;
    const [back] = new Rebase(inverse.value, link).through(log.entries.slice(entry - log.base + 1)).result();
    if (back?.type !== "insert_inline") continue;
    // Taking back a join first moves the joined line away again, with the place next to it.
    const offset = back.blockId === op.blockId ? back.offset : split?.newBlockId === back.blockId ? split.offset : null;
    if (offset !== null && isSamePlace(op, offset, next)) return entry;
  }
  return undefined;
}

/** How many ops back a split is looked for: the line it makes may still be moved to its container. */
const SPLIT_LIMIT = 8;

/** The latest split of a block among the last few ops of the change that starts at `start`. */
function splitJustBefore({ entries, base }: OperationLog, blockId: BlockId, start: number): Extract<Operation, { type: "split_block" }> | undefined {
  for (let i = entries.length - 1; i >= Math.max(0, start - base, entries.length - SPLIT_LIMIT); i--) {
    const { op } = entries[i]!.applied;
    if (op.type === "split_block" && op.blockId === blockId) return op;
  }
  return undefined;
}

/**
 * Whether text put in goes where `offset` was: right there, or next to it with only text between
 * that the change takes out next. Undoing a replacement puts the old text beside the new one first.
 */
function isSamePlace(op: Extract<Operation, { type: "insert_inline" }>, offset: number, next: Operation | undefined): boolean {
  if (offset === op.offset) return true;
  if (next?.type !== "remove_inline" || next.blockId !== op.blockId) return false;
  const from = offset > op.offset ? op.offset + contentLength(op.inlines) : offset;
  return next.offset === from && next.length >= Math.abs(offset - op.offset);
}

function noteRemoval({ gone, removed }: OperationLog, { op }: AppliedOperation, id: number, mirror: number | undefined): void {
  if (op.type === "merge_block" || op.type === "remove_block") gone.set(op.blockId, id);
  else if (op.type === "split_block") gone.delete(op.newBlockId);
  else if (op.type === "insert_block") gone.delete(op.block.id);
  else if (op.type === "remove_inline" && op.removed) {
    const key = textKey(op.removed);
    removed.set(key, [...(removed.get(key) ?? []).slice(1 - SAME_TEXT_LIMIT), id]);
  } else if (op.type === "insert_inline" && mirror !== undefined) {
    const key = textKey(op.inlines);
    const left = removed.get(key)?.filter((removal) => removal !== mirror);
    if (left?.length) removed.set(key, left);
    else if (left) removed.delete(key);
  }
}

/** Tells pieces of text apart by what they say, whatever their marks. */
function textKey(inlines: readonly Inline[]): string {
  return inlines.every(isTextRun) ? contentText(inlines) : JSON.stringify(inlines.map((inline) => (isTextRun(inline) ? inline.text : { ...inline, marks: undefined })));
}

/**
 * Most log entries that may follow a step. Steps that ended further back are dropped from every
 * actor, so an idle actor's old steps can't keep the log growing in a long-lived room. A step
 * however large stays until LOG_LIMIT entries have been logged after it.
 */
export const LOG_LIMIT = 100_000;

/** Drops steps older than LOG_LIMIT, then log entries no step can reach any more, once there are many of them. */
function trim(log: OperationLog, actors: ReadonlyMap<string, ActorHistory>, length: number): { log: OperationLog; actors: ReadonlyMap<string, ActorHistory> } {
  // Both stacks only ever gain steps that start at the end of the log, so their first step is their oldest.
  const horizon = length - LOG_LIMIT;
  if ([...actors.values()].some((stacks) => (stacks.undo[0]?.end ?? length) < horizon || (stacks.redo[0]?.end ?? length) < horizon)) {
    const kept = new Map<string, ActorHistory>();
    for (const [key, stacks] of actors) kept.set(key, { undo: stacks.undo.filter((step) => step.end >= horizon), redo: stacks.redo.filter((step) => step.end >= horizon) });
    actors = kept;
  }
  let oldest = length;
  for (const stacks of actors.values()) {
    if (stacks.undo[0]) oldest = Math.min(oldest, stacks.undo[0].start);
    if (stacks.redo[0]) oldest = Math.min(oldest, stacks.redo[0].start);
  }
  const unused = oldest - log.base;
  if (unused < 1024 || unused < log.entries.length / 2) return { log, actors };
  return { log: logOf(log.entries.slice(unused), oldest), actors };
}

function typingOf(applied: readonly AppliedOperation[]): Typing | undefined {
  if (applied.length !== 1) return undefined;
  const op = applied[0]!.op;
  if (op.type === "insert_inline" && op.inlines.length > 0 && op.inlines.every((inline) => isTextRun(inline) && !inline.text.includes("\n"))) {
    return { kind: "insert", blockId: op.blockId, offset: op.offset + contentLength(op.inlines) };
  }
  if (op.type === "remove_inline" && op.length > 0 && op.removed?.every(isTextRun)) return { kind: "delete", blockId: op.blockId, offset: op.offset };
  return undefined;
}

/** The typing state when a keystroke continues the step on top: same kind and block, right where the last one ended, nothing logged in between. */
function continuesTyping(top: HistoryStep, applied: readonly AppliedOperation[], start: number, time: number): Typing | undefined {
  const typing = typingOf(applied);
  const previous = top.typing;
  if (!typing || !previous || top.end !== start || typing.kind !== previous.kind || typing.blockId !== previous.blockId) return undefined;
  if (time - top.time > TYPING_GROUP_DELAY || top.end - top.start >= TYPING_GROUP_LIMIT) return undefined;
  const op = applied[0]!.op;
  if (op.type === "insert_inline") return op.offset === previous.offset ? typing : undefined;
  // Backspace ends where the last removal started; Delete starts at the same offset.
  if (op.type === "remove_inline") return op.offset + op.length === previous.offset || op.offset === previous.offset ? typing : undefined;
  return undefined;
}

export type HistoryMode = "record" | "skip" | "undo" | "redo";

/**
 * The history after a transaction: logs its applied operations and records (or extends) the
 * actor's undo step. "skip" only logs them (remote changes); "undo" and "redo" move the step across.
 * `mirrors[i]` is the id of the log entry that `applied[i]` reverts, for undo and redo.
 * `isRemote` tells skipped changes from elsewhere from those made here.
 */
export function recordHistory(history: History, actor: Actor, mode: HistoryMode, applied: readonly AppliedOperation[], selectionBefore: Selection, time: number, mirrors?: readonly (number | undefined)[], joinsPreviousStep = false, isRemote = false): History {
  // Undo and redo always pop their step, even when it applied nothing, so a step can never get stuck on top.
  if (applied.length === 0 && (mode === "record" || mode === "skip")) return history;
  const start = history.length;
  const length = start + applied.length;
  const replayed = mode === "undo" || mode === "redo" ? nextStep(history, actor, mode) : undefined;
  const copies = replayed && mirrors ? copiesAgain(logRange(history, replayed.start, replayed.end), logRange(history, replayed.end), applied, mirrors) : undefined;
  const log = applied.length > 0 ? append(history, applied, mirrors, mode === "skip", mode !== "skip" ? {} : isRemote ? { isFromElsewhere: true } : { unrecordedBy: actorKey(actor) }, copies) : history.log;
  if (mode === "skip") return { ...history, ...trim(log, history.actors, length), length };

  const key = actorKey(actor);
  const own = history.actors.get(key) ?? { undo: [], redo: [] };
  const step: HistoryStep = { start, end: length, selection: selectionBefore, time };
  let undo = own.undo;
  let redo = own.redo;
  if (mode === "record") {
    const top = undo[undo.length - 1];
    const typing = top ? continuesTyping(top, applied, start, time) : undefined;
    if (top && joinsPreviousStep && top.end === start) {
      const { typing: _typing, ...joined } = top;
      undo = [...undo.slice(0, -1), { ...joined, end: length, time }];
    } else if (top && typing) undo = [...undo.slice(0, -1), { ...top, end: length, time, typing }];
    else {
      const newTyping = typingOf(applied);
      undo = [...undo.slice(undo.length >= HISTORY_DEPTH ? 1 : 0), newTyping ? { ...step, typing: newTyping } : step];
    }
    redo = [];
  } else if (mode === "undo") {
    const next = nextStep(history, actor, "undo");
    undo = undo.filter((each) => each !== next);
    if (applied.length > 0) redo = [...redo, step];
  } else {
    const next = nextStep(history, actor, "redo");
    redo = redo.filter((each) => each !== next);
    if (applied.length > 0) undo = [...undo, step];
  }
  const actors = new Map(history.actors);
  actors.set(key, { undo, redo });
  return { ...history, ...trim(log, actors, length), length };
}

/** The history with the step an actor's undo (or redo) takes next changed, or taken out. */
function withNext(history: History, actor: Actor, stack: "undo" | "redo", change: (step: HistoryStep) => readonly HistoryStep[]): History {
  const next = nextStep(history, actor, stack);
  if (!next) return history;
  const own = historyOf(history, actor);
  const actors = new Map(history.actors);
  actors.set(actorKey(actor), { ...own, [stack]: own[stack].flatMap((step) => (step === next ? change(step) : [step])) });
  return { ...history, actors };
}

/** The history without the step an actor's undo (or redo) takes next, e.g. after it no longer applies. */
export function dropNext(history: History, actor: Actor, stack: "undo" | "redo"): History {
  return withNext(history, actor, stack, () => []);
}

/** The history with the step an actor's undo (or redo) takes next set aside, so that the steps before it come first. */
export function setNextAside(history: History, actor: Actor, stack: "undo" | "redo"): History {
  return withNext(history, actor, stack, (step) => [{ ...step, setAsideAt: history.length }]);
}

/**
 * The history with what `from` did since it was `since` long as one undo step of `to`, with `from`'s own unrecorded
 * edits in between (a part it took out again); null when there is none, or when anyone else edited after its first
 * step. As with any new edit, `to` has nothing to redo after it.
 */
export function adoptSteps(history: History, from: Actor, to: Actor, since: number): History | null {
  const theirs = historyOf(history, from);
  const key = actorKey(from);
  let count = theirs.undo.length;
  let start = history.length;
  while (count > 0 && theirs.undo[count - 1]!.start >= since) {
    const step = theirs.undo[count - 1]!;
    if (logRange(history, step.end, start).some(({ unrecordedBy }) => unrecordedBy !== key)) return null;
    start = step.start;
    count--;
  }
  const first = theirs.undo[count];
  // With a full list, older steps of the same run may be gone already: half of it is no step to take back.
  if (!first || (count === 0 && theirs.undo.length >= HISTORY_DEPTH)) return null;
  const own = historyOf(history, to);
  const step: HistoryStep = { start, end: history.length, selection: first.selection, time: theirs.undo.at(-1)!.time };
  const actors = new Map(history.actors);
  actors.set(key, { ...theirs, undo: theirs.undo.slice(0, count) });
  actors.set(actorKey(to), { undo: [...own.undo.slice(own.undo.length >= HISTORY_DEPTH ? 1 : 0), step], redo: [] });
  return { ...history, actors };
}
