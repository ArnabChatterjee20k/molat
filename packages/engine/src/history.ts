import type { AppliedOperation } from "./apply-operation.ts";
import type { ChainLink } from "./rebase.ts";
import { contentLength } from "./inline.ts";
import { isTextRun } from "./model.ts";
import type { Actor, BlockId, Selection } from "./model.ts";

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
}

export interface ActorHistory {
  readonly undo: readonly HistoryStep[];
  readonly redo: readonly HistoryStep[];
}

/** The shared log. `entries[i]` has id `base + i`. Appending mutates it; a state that is not the newest copies it first. */
interface OperationLog {
  readonly entries: ChainLink[];
  readonly base: number;
  /** The entry that joined each block to another, for blocks that are still joined. */
  readonly joins: Map<BlockId, number>;
}

/** Undo and redo stacks for every actor, so undoing one actor's changes leaves the others' alone. */
export interface History {
  readonly actors: ReadonlyMap<string, ActorHistory>;
  readonly log: OperationLog;
  /** Number of log entries this state has seen. */
  readonly length: number;
}

export function createHistory(): History {
  return { actors: new Map(), log: { entries: [], base: 0, joins: new Map() }, length: 0 };
}

export function actorKey(actor: Actor): string {
  return `${actor.kind}:${actor.id}`;
}

export function historyOf(history: History, actor: Actor): ActorHistory {
  return history.actors.get(actorKey(actor)) ?? { undo: [], redo: [] };
}

/** The log entry with an id. */
export function logEntry(history: History, id: number): ChainLink {
  return history.log.entries[id - history.log.base]!;
}

/** Log entries with ids in [from, to), in order. */
export function logRange(history: History, from: number, to: number = history.length): readonly ChainLink[] {
  return history.log.entries.slice(from - history.log.base, to - history.log.base);
}

function append(history: History, applied: readonly AppliedOperation[], mirrors: readonly (number | undefined)[] | undefined): OperationLog {
  let log = history.log;
  // Another state built on the same log already appended past this one: branch off a copy.
  if (log.base + log.entries.length !== history.length) log = logOf(log.entries.slice(0, history.length - log.base), log.base);
  applied.forEach((op, i) => {
    // Someone else's undo arrives without saying what it reverts, but only undoing a join brings
    // the joined block back by its id. Then positions that followed its text go back with it (#741).
    const mirror = mirrors?.[i] ?? (op.op.type === "split_block" ? log.joins.get(op.op.newBlockId) : undefined);
    noteJoin(log.joins, op, history.length + i);
    log.entries.push(mirror === undefined ? { id: history.length + i, applied: op } : { id: history.length + i, applied: op, mirror });
  });
  return log;
}

function logOf(entries: ChainLink[], base: number): OperationLog {
  const joins = new Map<BlockId, number>();
  for (const { id, applied } of entries) noteJoin(joins, applied, id);
  return { entries, base, joins };
}

function noteJoin(joins: Map<BlockId, number>, { op }: AppliedOperation, id: number): void {
  if (op.type === "merge_block") joins.set(op.blockId, id);
  else if (op.type === "split_block") joins.delete(op.newBlockId);
  else if (op.type === "insert_block" && joins.size > 0) joins.delete(op.block.id);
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
 */
export function recordHistory(history: History, actor: Actor, mode: HistoryMode, applied: readonly AppliedOperation[], selectionBefore: Selection, time: number, mirrors?: readonly (number | undefined)[], joinsPreviousStep = false): History {
  // Undo and redo always pop their step, even when it applied nothing, so a step can never get stuck on top.
  if (applied.length === 0 && (mode === "record" || mode === "skip")) return history;
  const start = history.length;
  const length = start + applied.length;
  const log = applied.length > 0 ? append(history, applied, mirrors) : history.log;
  if (mode === "skip") return { ...trim(log, history.actors, length), length };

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
    undo = undo.slice(0, -1);
    if (applied.length > 0) redo = [...redo, step];
  } else {
    redo = redo.slice(0, -1);
    if (applied.length > 0) undo = [...undo, step];
  }
  const actors = new Map(history.actors);
  actors.set(key, { undo, redo });
  return { ...trim(log, actors, length), length };
}

/** The history with an actor's top undo (or redo) step dropped, e.g. after it no longer applies. */
export function dropTop(history: History, actor: Actor, stack: "undo" | "redo"): History {
  const key = actorKey(actor);
  const own = history.actors.get(key);
  if (!own) return history;
  const actors = new Map(history.actors);
  actors.set(key, stack === "undo" ? { undo: own.undo.slice(0, -1), redo: own.redo } : { undo: own.undo, redo: own.redo.slice(0, -1) });
  return { ...history, actors };
}
