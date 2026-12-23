// Which text a suggested change copied from text it struck.
//
// While suggesting, a paste into a line can't always take the rest of the line along, and dragged text can't leave
// its place: that text is struck where it was, and a copy of it goes in elsewhere as new text. Once the struck text
// is gone, because someone accepted or deleted it, the copy is all that is left of those words, and undoing the change
// may not take it (#1120). The letters alone don't tell a copy: a word typed over another can share them.
import type { AppliedOperation, CopiedText } from "./apply-operation.ts";
import { contentLength, contentText } from "./inline.ts";
import type { Block, BlockId } from "./model.ts";
import type { Operation } from "./operation.ts";
import type { Draft } from "./state.ts";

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

const ATOM = "\uFFFC";

/**
 * What the ops of an undo or redo, logged from `start` on, say about copies: the same as the ones they take back or make
 * again, about each other. Then it is known however far back those are, also once the log no longer has them.
 */
export function copiesAgain(applied: readonly AppliedOperation[], start: number, takesBack: (index: number) => AppliedOperation | undefined, mirrors: readonly (number | undefined)[]): ReadonlyMap<number, readonly CopiedText[]> {
  const again = new Map<number, CopiedText[]>();
  let strikes: Map<number, { readonly index: number; readonly at: number; readonly length: number }[]> | null = null;
  for (const [i, { op }] of applied.entries()) {
    const before = takesBack(i);
    const mirror = mirrors[i];
    if (!before?.copies || mirror === undefined || changedLength(op) !== changedLength(before.op)) continue;
    strikes ??= strikesAgain(applied, mirrors);
    const copies: CopiedText[] = [];
    for (const { opsBack, from, at, length, blockId, isTakenOut } of before.copies) {
      for (const strike of strikes.get(mirror - opsBack) ?? []) {
        const first = Math.max(from.offset, strike.at);
        const last = Math.min(from.offset + length, strike.at + strike.length);
        if (first < last) copies.push({ blockId, at: at + first - from.offset, length: last - first, opsBack: i - strike.index, from: { blockId: from.blockId, offset: first - strike.at }, ...(isTakenOut ? { isTakenOut } : {}) });
      }
    }
    if (copies.length > 0) again.set(start + i, copies);
  }
  return again;
}

/** Where an undo or redo strikes text or takes it out again, or takes that back, by the op that did before. Others can have put text in the middle since: then it takes several. */
function strikesAgain(applied: readonly AppliedOperation[], mirrors: readonly (number | undefined)[]): Map<number, { readonly index: number; readonly at: number; readonly length: number }[]> {
  const found = new Map<number, { readonly index: number; readonly from: number; readonly length: number }[]>();
  for (const [index, { op }] of applied.entries()) {
    const mirror = mirrors[index];
    if (mirror === undefined) continue;
    let strike: { readonly index: number; readonly from: number; readonly length: number };
    if (op.type === "add_mark" || op.type === "remove_mark") strike = { index, from: op.from, length: op.to - op.from };
    else if (op.type === "insert_inline" || op.type === "remove_inline") strike = { index, from: op.offset, length: changedLength(op) };
    else if (op.type === "set_block") strike = { index, from: 0, length: Infinity };
    else continue;
    const others = found.get(mirror);
    if (others) others.push(strike);
    else found.set(mirror, [strike]);
  }
  const strikes = new Map<number, { index: number; at: number; length: number }[]>();
  for (const [mirror, parts] of found) {
    let at = 0;
    strikes.set(mirror, parts.sort((a, b) => a.from - b.from).map(({ index, length }) => {
      at += length;
      return { index, at: at - length, length };
    }));
  }
  return strikes;
}

/** How much text an op puts in or takes out. */
function changedLength(op: Operation): number {
  if (op.type === "insert_inline") return contentLength(op.inlines);
  if (op.type === "remove_inline") return op.length;
  let length = 0;
  const stack: Block[] = op.type === "insert_block" ? [op.block] : op.type === "remove_block" && op.removed ? [op.removed.block] : [];
  for (let next = stack.pop(); next; next = stack.pop()) {
    length += contentLength(next.content ?? []);
    for (const child of next.children ?? []) stack.push(child);
  }
  return length;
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
