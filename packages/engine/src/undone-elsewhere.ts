import type { AppliedOperation } from "./apply-operation.ts";
import { invertOperation, runOperation, startRun } from "./apply-operation.ts";
import { jsonEqual } from "./json.ts";
import { peekBlock } from "./doc-index.ts";
import { LaterSettings } from "./later-settings.ts";
import { isTextRun } from "./model.ts";
import type { Block, Doc, Inline, JsonValue } from "./model.ts";
import type { Operation } from "./operation.ts";
import { Rebase, withReplayLimits } from "./rebase.ts";
import type { ChainLink } from "./rebase.ts";
import type { Schema } from "./create-schema.ts";

// Someone else's undo arrives as plain edits: nothing says what it takes back. Undoing a step here
// has to know, or it puts its text beside text that was only away for a moment as if that were new
// (#847). So a change that could be the opposite of recent ones is checked: those are taken back
// here, and when that gives the very same document, that is what happened.

/** A change from elsewhere, by its links in the log. */
interface Change {
  readonly from: number;
  readonly to: number;
  /** What it puts in less what it takes out, wherever that is. The opposite change has the opposite sum. */
  readonly sum: number;
}

/** The latest changes from elsewhere, oldest first. */
export interface ChangesElsewhere {
  /** Those that are still in the document. */
  readonly applied: readonly Change[];
  /** The undos among them that can still be redone. */
  readonly undos: readonly Change[];
}

export const noChanges: ChangesElsewhere = { applied: [], undos: [] };

/** How many changes one undo can take back: a run of typing arrives letter by letter. */
const CHANGES_LIMIT = 100;
/** The longest change, and the longest stretch of the log, that is worked through to check an undo. */
const LINKS_LIMIT = 1000;
const WORK_LIMIT = 200_000;

/** A change that takes back earlier ones, as the ops that do exactly that, with the link each one reverts. */
export interface KnownUndo {
  readonly applied: readonly AppliedOperation[];
  readonly mirrors: readonly number[];
}

/**
 * What to log for a change from elsewhere that led from `before` to `after`, and the changes to look
 * among for the next one. `known` is null when it isn't certain that it takes anything back.
 */
export function followElsewhere(changes: ChangesElsewhere, applied: readonly AppliedOperation[], before: Doc, after: Doc, schema: Schema, length: number, logged: (from: number) => readonly ChainLink[]): { readonly known: KnownUndo | null; readonly changes: ChangesElsewhere } {
  const sum = sumOf(applied);
  // Marks and types alone say too little.
  if (sum !== 0 && applied.length <= LINKS_LIMIT) {
    for (const [stack, isRedo] of [[changes.applied, false], [changes.undos, true]] as const) {
      for (const taken of candidates(stack, sum)) {
        const known = takenBack(stack.slice(taken.first, taken.end), before, after, schema, length, logged);
        if (!known) continue;
        const left = [...stack.slice(0, taken.first), ...stack.slice(taken.end)];
        const change = { from: length, to: length + known.applied.length, sum };
        return { known, changes: isRedo ? { applied: latest([...changes.applied, change]), undos: left } : { applied: left, undos: latest([...changes.undos, change]) } };
      }
    }
  }
  return { known: null, changes: { applied: latest([...changes.applied, { from: length, to: length + applied.length, sum }]), undos: [] } };
}

const latest = (changes: readonly Change[]): readonly Change[] => (changes.length > CHANGES_LIMIT ? changes.slice(-CHANGES_LIMIT) : changes);

/** The changes that together could be what one with this sum takes back: the latest few, or a single one. */
function candidates(stack: readonly Change[], sum: number): { readonly first: number; readonly end: number }[] {
  const found: { first: number; end: number }[] = [];
  let total = 0;
  for (let i = stack.length - 1; i >= 0 && found.length < 3; i--) {
    total = (total + stack[i]!.sum) | 0;
    if (((total + sum) | 0) === 0) found.push({ first: i, end: stack.length });
    else if (((stack[i]!.sum + sum) | 0) === 0) found.push({ first: i, end: i + 1 });
  }
  return found;
}

/** The ops that take these changes back, when that turns `before` into `after`. */
function takenBack(changes: readonly Change[], before: Doc, after: Doc, schema: Schema, length: number, logged: (from: number) => readonly ChainLink[]): KnownUndo | null {
  const start = changes[0]!.from;
  const own = changes.reduce((count, { from, to }) => count + to - from, 0);
  if (length - start > LINKS_LIMIT || own > LINKS_LIMIT) return null;
  const links = logged(start);
  if (links[0]?.id !== start) return null;
  const undone: ChainLink[] = [];
  const mirrors: number[] = [];
  const run = startRun(before, schema);
  const willReturn = new Set<number>();
  for (const { from, to } of changes) for (let id = from; id < to; id++) willReturn.add(id);
  for (const { mirror } of links) if (mirror !== undefined) willReturn.add(mirror);
  const settings = new LaterSettings(links.filter(({ id }) => !changes.some(({ from, to }) => id >= from && id < to)));
  const isDone = withReplayLimits(willReturn, WORK_LIMIT, () => {
    for (const { from, to } of [...changes].reverse()) {
      for (let id = to - 1; id >= from; id--) {
        const link = links[id - start]!;
        const inverse = invertOperation(link.applied.op);
        if (!inverse.ok) return false;
        for (const op of new Rebase(inverse.value, link).through(links.slice(id - start + 1)).through(undone).result()) {
          const result = runOperation(run, op.type === "set_block" ? settings.keepIn(op, link.applied.op, peekBlock(run.view, op.blockId), schema) : op);
          if (!result.ok) return false;
          undone.push({ id: length + undone.length, applied: result.value, mirror: id, change: length });
          mirrors.push(id);
        }
      }
    }
    return true;
  }, (id) => (id < start ? undefined : id < length ? links[id - start] : undone[id - length]));
  if (!isDone || undone.length === 0 || !sameBlocks(run.view.doc.blocks, after.blocks)) return null;
  return { applied: undone.map((link) => link.applied), mirrors };
}

/** Whether two lists of blocks are the same. What neither change touched is the same object in both. */
function sameBlocks(a: readonly Block[], b: readonly Block[]): boolean {
  const pairs: [readonly Block[], readonly Block[]][] = [[a, b]];
  for (let next = pairs.pop(); next; next = pairs.pop()) {
    const [left, right] = next;
    if (left === right) continue;
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      const [one, other] = [left[i]!, right[i]!];
      if (one === other) continue;
      const { children, ...rest } = one;
      const { children: otherChildren, ...otherRest } = other;
      if (!jsonEqual(rest as unknown as JsonValue, otherRest as unknown as JsonValue) || (children === undefined) !== (otherChildren === undefined)) return false;
      if (children && otherChildren) pairs.push([children, otherChildren]);
    }
  }
  return true;
}

function sumOf(applied: readonly AppliedOperation[]): number {
  let sum = 0;
  for (const { op } of applied) sum = (sum + changeOf(op)) | 0;
  return sum;
}

function changeOf(op: Operation): number {
  switch (op.type) {
    case "insert_inline":
      return sumOfText(op.inlines);
    case "remove_inline":
      return -sumOfText(op.removed ?? []);
    case "split_block":
      return sumOfName(op.newBlockId);
    case "merge_block":
      return -sumOfName(op.blockId);
    case "insert_block":
      return sumOfBlock(op.block);
    case "remove_block":
      return op.removed ? -sumOfBlock(op.removed.block) : 0;
    default:
      return 0;
  }
}

function sumOfText(inlines: readonly Inline[]): number {
  let sum = 0;
  for (const inline of inlines) {
    if (!isTextRun(inline)) sum = (sum + 1_000_003) | 0;
    else for (let i = 0; i < inline.text.length; i++) sum = (sum + spread(inline.text.charCodeAt(i) + 1)) | 0;
  }
  return sum;
}

function sumOfName(name: string): number {
  let hash = 7;
  for (let i = 0; i < name.length; i++) hash = (Math.imul(hash, 31) + name.charCodeAt(i)) | 0;
  return spread(hash);
}

function sumOfBlock(root: Block): number {
  let sum = 0;
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    sum = (sum + sumOfName(next.id) + sumOfText(next.content ?? [])) | 0;
    for (const child of next.children ?? []) stack.push(child);
  }
  return sum;
}

/** Makes sums of small numbers unlikely to meet. */
function spread(value: number): number {
  const mixed = Math.imul(value ^ (value >>> 15), 0x2c1b3c6d);
  return Math.imul(mixed ^ (mixed >>> 12), 0x297a2d39);
}
