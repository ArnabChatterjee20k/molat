import type { AppliedOperation } from "./apply-operation.ts";
import { contentLength, normalizeContent } from "./inline.ts";
import { isTextRun } from "./model.ts";
import type { Actor, BlockId, Selection } from "./model.ts";
import type { Operation } from "./operation.ts";
import { rebaseOperations } from "./rebase.ts";

/** Typing within this many milliseconds, at the end of the previous insert, joins the same undo step. */
export const TYPING_GROUP_DELAY = 500;
/** Undo steps kept per actor. */
export const HISTORY_DEPTH = 200;

/** One undo (or redo) step: the operations that revert it, and the selection to restore. */
export interface HistoryEntry {
  readonly ops: readonly Operation[];
  readonly selection: Selection;
  /** When the step last grew, in ms. */
  readonly time: number;
  /** Set while the step is a run of typing (or deleting) that later keystrokes can join. */
  readonly typing?: { readonly kind: "insert" | "delete"; readonly blockId: BlockId; readonly offset: number };
}

export interface ActorHistory {
  readonly undo: readonly HistoryEntry[];
  readonly redo: readonly HistoryEntry[];
}

/** Undo and redo stacks for every actor, so undoing one actor's changes leaves the others' alone. */
export interface History {
  readonly actors: ReadonlyMap<string, ActorHistory>;
}

export const emptyHistory: History = { actors: new Map() };

export function actorKey(actor: Actor): string {
  return `${actor.kind}:${actor.id}`;
}

export function historyOf(history: History, actor: Actor): ActorHistory {
  return history.actors.get(actorKey(actor)) ?? { undo: [], redo: [] };
}

type Typing = NonNullable<HistoryEntry["typing"]>;

function typingOf(ops: readonly Operation[]): Typing | undefined {
  if (ops.length !== 1) return undefined;
  const op = ops[0]!;
  if (op.type === "insert_inline" && op.inlines.length > 0 && op.inlines.every((inline) => isTextRun(inline) && !inline.text.includes("\n"))) {
    return { kind: "insert", blockId: op.blockId, offset: op.offset + contentLength(op.inlines) };
  }
  if (op.type === "remove_inline" && op.length > 0 && op.removed?.every(isTextRun)) return { kind: "delete", blockId: op.blockId, offset: op.offset };
  return undefined;
}

/** Joins a keystroke into the previous typing step. Returns null when they do not join. */
function joinTyping(top: HistoryEntry, ops: readonly Operation[], inverse: readonly Operation[], time: number): HistoryEntry | null {
  const typing = typingOf(ops);
  const previous = top.typing;
  if (!typing || !previous || typing.kind !== previous.kind || typing.blockId !== previous.blockId || time - top.time > TYPING_GROUP_DELAY) return null;
  const op = ops[0]!;
  const undoNew = inverse[0]!;
  const undoOld = top.ops[0]!;
  if (top.ops.length !== 1) return null;
  if (op.type === "insert_inline" && undoNew.type === "remove_inline" && undoOld.type === "remove_inline") {
    if (op.offset !== previous.offset) return null;
    const ops = [{ type: "remove_inline" as const, blockId: op.blockId, offset: undoOld.offset, length: undoOld.length + undoNew.length, removed: normalizeContent([...(undoOld.removed ?? []), ...(undoNew.removed ?? [])]) }];
    return { ops, selection: top.selection, time, typing };
  }
  if (op.type === "remove_inline" && undoNew.type === "insert_inline" && undoOld.type === "insert_inline") {
    // Backspace: the new removal ends where the last one started. Delete: both start at the same offset.
    if (op.offset + op.length === previous.offset) {
      return { ops: [{ ...undoOld, offset: op.offset, inlines: normalizeContent([...undoNew.inlines, ...undoOld.inlines]) }], selection: top.selection, time, typing };
    }
    if (op.offset === previous.offset) {
      return { ops: [{ ...undoOld, inlines: normalizeContent([...undoOld.inlines, ...undoNew.inlines]) }], selection: top.selection, time, typing };
    }
  }
  return null;
}

export type HistoryMode = "record" | "skip" | "undo" | "redo";

/** Rebases steps past applied ops. Steps the ops do not touch stay the same objects, and so does the list when none changed. */
function rebaseEntries(entries: readonly HistoryEntry[], applied: readonly AppliedOperation[]): readonly HistoryEntry[] {
  let changed = false;
  const out: HistoryEntry[] = [];
  for (const entry of entries) {
    const ops = rebaseOperations(entry.ops, applied);
    if (ops === entry.ops) {
      out.push(entry);
      continue;
    }
    changed = true;
    // A rebased step can no longer join typing: its offsets are not the user's caret any more.
    if (ops.length > 0) out.push({ ops, selection: entry.selection, time: entry.time });
  }
  return changed ? out : entries;
}

/**
 * The history after a transaction: records (or groups) its undo step for its actor, and moves
 * every other actor's steps past its operations so they still apply.
 */
export function recordHistory(
  history: History,
  actor: Actor,
  mode: HistoryMode,
  ops: readonly Operation[],
  inverse: readonly Operation[],
  applied: readonly AppliedOperation[],
  selectionBefore: Selection,
  time: number,
): History {
  // Undo and redo always pop their step, even when it holds no ops, so a step can never get stuck on top.
  if (ops.length === 0 && (mode === "record" || mode === "skip")) return history;
  const key = actorKey(actor);
  const actors = new Map<string, ActorHistory>();
  for (const [otherKey, stacks] of history.actors) {
    if (otherKey === key && mode !== "skip") {
      actors.set(otherKey, stacks);
      continue;
    }
    const undo = rebaseEntries(stacks.undo, applied);
    const redo = rebaseEntries(stacks.redo, applied);
    if (undo === stacks.undo && redo === stacks.redo) actors.set(otherKey, stacks);
    else if (undo.length || redo.length) actors.set(otherKey, { undo, redo });
  }
  if (mode === "skip") return { actors };

  const own = history.actors.get(key) ?? { undo: [], redo: [] };
  const entry: HistoryEntry = { ops: inverse, selection: selectionBefore, time };
  const isEmpty = inverse.length === 0;
  let undo = own.undo;
  let redo = own.redo;
  if (mode === "record") {
    // A transaction whose ops changed nothing (e.g. removing a mark that was not there) leaves no undo step.
    if (isEmpty) return { actors: actors.set(key, own) };
    const top = undo[undo.length - 1];
    const joined = top ? joinTyping(top, ops, inverse, time) : null;
    if (joined) undo = [...undo.slice(0, -1), joined];
    else {
      const typing = typingOf(ops);
      undo = [...undo.slice(undo.length >= HISTORY_DEPTH ? 1 : 0), typing ? { ...entry, typing } : entry];
    }
    redo = [];
  } else if (mode === "undo") {
    undo = undo.slice(0, -1);
    if (!isEmpty) redo = [...redo, entry];
  } else {
    redo = redo.slice(0, -1);
    if (!isEmpty) undo = [...undo, entry];
  }
  actors.set(key, { undo, redo });
  return { actors };
}

/** The history with an actor's top undo (or redo) step dropped, e.g. after it no longer applies. */
export function dropTop(history: History, actor: Actor, stack: "undo" | "redo"): History {
  const key = actorKey(actor);
  const own = history.actors.get(key);
  if (!own) return history;
  const actors = new Map(history.actors);
  actors.set(key, stack === "undo" ? { undo: own.undo.slice(0, -1), redo: own.redo } : { undo: own.undo, redo: own.redo.slice(0, -1) });
  return { actors };
}
