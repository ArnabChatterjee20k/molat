// Which text a suggested change copied from text it struck.
//
// While suggesting, a paste into a line can't always take the rest of the line along, and dragged text can't leave
// its place: that text is struck where it was, and a copy of it goes in elsewhere as new text. Once the struck text
// is gone, because someone accepted or deleted it, the copy is all that is left of those words, and undoing the change
// may not take it (#1120). The letters alone don't tell a copy: a word typed over another can share them.
import type { AppliedOperation, CopiedText } from "./apply-operation.ts";
import { peekBlock } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { contentText } from "./inline.ts";
import type { Block, BlockId } from "./model.ts";
import { REPLAY_WORK_LIMIT, subtreeIds, withReplayLimits } from "./rebase.ts";
import type { ChainLink } from "./rebase.ts";
import type { Draft } from "./state.ts";
import { TextOrigin } from "./text-origin.ts";
import type { StepCopy } from "./text-origin.ts";

/** A stretch of text that a suggested change takes from its place. */
export interface LeavingText {
  readonly blockId: BlockId;
  readonly offset: number;
  readonly text: string;
  /** The op of the draft that struck it, or took it out, and where it starts in the text that op struck or took. */
  readonly takenBy: { readonly op: number; readonly start: number };
  /** Set for the actor's own new text, which isn't struck. */
  readonly isTakenOut: boolean;
}

/** Runs a removal and says what text it took, in the order of `lines` (the blocks it can take text from). Nothing unless suggesting. */
export function leavingText(d: Draft, lines: readonly BlockId[], remove: () => void): readonly LeavingText[] {
  if (!d.suggest) {
    remove();
    return [];
  }
  const leaving: LeavingText[] = [];
  d.suggest.leaving = leaving;
  try {
    remove();
  } finally {
    delete d.suggest.leaving;
  }
  const places = new Map(lines.map((id, i) => [id, i]));
  return leaving.filter(({ blockId }) => places.has(blockId)).sort((a, b) => places.get(a.blockId)! - places.get(b.blockId)! || a.offset - b.offset);
}

/** Notes in the draft's ops from `start` on, which put `leaving` in elsewhere, what struck text they hold a copy of. */
export function noteCopies(d: Draft, leaving: readonly LeavingText[], start: number): void {
  const { applied } = d.run;
  // Copies are in the same order, without what their place can't hold and with something between lines in code.
  let next = 0;
  let from = 0;
  for (let i = start; i < applied.length; i++) {
    // An op that puts in the rest of the line says so already.
    if (applied[i]!.copies) continue;
    const copies: CopiedText[] = [];
    for (const { id, text } of putIn(applied[i]!)) {
      for (let at = 0; at < text.length && next < leaving.length; ) {
        const { text: source, blockId, takenBy, isTakenOut } = leaving[next]!;
        if (from === source.length) {
          next++;
          from = 0;
          continue;
        }
        const length = sameFrom(source, from, text, at);
        if (length === 0) {
          // An image that code can't hold is left out. Otherwise this only parts two lines.
          if (source[from] === ATOM) from++;
          else at++;
          continue;
        }
        copies.push({ blockId: id, at, length, opsBack: i - takenBy.op, from: { blockId, offset: takenBy.start + from }, ...(isTakenOut ? { isTakenOut } : {}) });
        from += length;
        at += length;
      }
    }
    if (copies.length > 0) applied[i] = { ...applied[i]!, copies };
  }
}

/** Notes in the draft's ops from `start` on which blocks without text they put in, and what each is a copy of. */
export function noteCopiedBlocks(d: Draft, copied: ReadonlyMap<BlockId, BlockId>, start: number): void {
  const { applied } = d.run;
  for (let i = start; copied.size > 0 && i < applied.length; i++) {
    const { op } = applied[i]!;
    if (op.type !== "insert_block") continue;
    const copiedBlocks = new Map([...subtreeIds(op.block, new Set())].flatMap((id) => (copied.has(id) ? [[id, copied.get(id)!] as const] : [])));
    if (copiedBlocks.size > 0) applied[i] = { ...applied[i]!, copiedBlocks };
  }
}

/**
 * The blocks without text that a step put in and that are the last there is of what it copied: the original is gone.
 * One that the step took out itself, as it does the actor's own new blocks, comes back with the undo.
 */
export function lastBlockCopies(own: readonly ChainLink[], doc: DocView): ReadonlySet<BlockId> {
  const comesBack = new Set(own.flatMap(({ applied: { op, removedIds } }) => (op.type === "remove_block" ? [op.blockId, ...(removedIds ?? [])] : [])));
  return new Set(own.flatMap(({ applied: { copiedBlocks } }) => [...(copiedBlocks ?? [])].flatMap(([id, from]) => (peekBlock(doc, id) && !peekBlock(doc, from) && !comesBack.has(from) ? [id] : []))));
}

const ATOM = "\uFFFC";

/** What the ops of a step say they copied. */
export function stepCopies(own: readonly ChainLink[], first: number = own[0]?.id ?? 0): StepCopy[] {
  return own.flatMap(({ id, applied: { copies = [] } }) =>
    // A strike before the step isn't its own.
    copies.filter(({ opsBack }) => id - opsBack >= first).map(({ blockId, at, length, opsBack, from, isInLine, isTakenOut }): StepCopy => ({ copy: { op: id, blockId, offset: at }, struck: { op: id - opsBack, ...from }, length, ...(isInLine ? { isInLine } : {}), ...(isTakenOut ? { isTakenOut } : {}) })),
  );
}

/**
 * What the ops of an undo or redo say about copies, by their index: the same as those of the step (`own`) they take back
 * or make again, about each other, for the text that is left of it after `later`. Then it is known however far back the
 * step is, also once the log no longer has it.
 */
export function copiesAgain(own: readonly ChainLink[], later: readonly ChainLink[], applied: readonly AppliedOperation[], mirrors: readonly (number | undefined)[]): ReadonlyMap<number, readonly CopiedText[]> {
  const known = stepCopies(own);
  if (known.length === 0 || applied.length === 0) return new Map();
  const again = new Map<number, CopiedText[]>();
  const found = withReplayLimits(new Set(), REPLAY_WORK_LIMIT, () => new TextOrigin(own, later, known).copiesAgain(applied.map(({ op }) => op), mirrors)) ?? [];
  for (const { copy, struck, length, isInLine, isTakenOut } of found) {
    const copied: CopiedText = { blockId: copy.blockId, at: copy.offset, length, opsBack: copy.op - struck.op, from: { blockId: struck.blockId, offset: struck.offset }, ...(isInLine ? { isInLine } : {}), ...(isTakenOut ? { isTakenOut } : {}) };
    const others = again.get(copy.op);
    if (others) others.push(copied);
    else again.set(copy.op, [copied]);
  }
  return again;
}

/** How many characters two texts have in common from these places on. */
function sameFrom(a: string, i: number, b: string, j: number): number {
  let length = 0;
  while (i + length < a.length && j + length < b.length && (a[i + length] === b[j + length] || (a[i + length] === ATOM && b[j + length] === "\n"))) length++;
  return length;
}

/** The lines of text an op puts in, in order. */
function putIn({ op }: AppliedOperation): { readonly id: BlockId; readonly text: string }[] {
  if (op.type === "insert_inline") return [{ id: op.blockId, text: contentText(op.inlines) }];
  const lines: { id: BlockId; text: string }[] = [];
  const stack: Block[] = op.type === "insert_block" ? [op.block] : [];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next.content) lines.push({ id: next.id, text: contentText(next.content) });
    for (let i = (next.children?.length ?? 0) - 1; i >= 0; i--) stack.push(next.children![i]!);
  }
  return lines;
}
