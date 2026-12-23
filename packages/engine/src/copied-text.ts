// Which text a suggested change copied from text it struck.
//
// While suggesting, a paste into a line can't always take the rest of the line along, and dragged text can't leave
// its place: that text is struck where it was, and a copy of it goes in elsewhere as new text. Once the struck text
// is gone, because someone accepted or deleted it, the copy is all that is left of those words, and undoing the change
// may not take it (#1120). The letters alone don't tell a copy: a word typed over another can share them.
import type { AppliedOperation, CopiedText } from "./apply-operation.ts";
import { contentText } from "./inline.ts";
import type { Block, BlockId } from "./model.ts";
import type { Draft } from "./state.ts";

/** A stretch of text that a suggested change takes from its place. */
export interface LeavingText {
  readonly blockId: BlockId;
  readonly offset: number;
  readonly text: string;
  /** The op of the draft that struck it, and where it starts in the text that op struck. Not set for the actor's own new text, which was taken out for real. */
  readonly struckBy?: { readonly op: number; readonly start: number };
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
  if (!leaving.some(({ struckBy }) => struckBy)) return;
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
        const { text: source, struckBy } = leaving[next]!;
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
        if (struckBy) copies.push({ blockId: id, at, length, opsBack: i - struckBy.op, from: { blockId: leaving[next]!.blockId, offset: struckBy.start + from } });
        from += length;
        at += length;
      }
    }
    if (copies.length > 0) applied[i] = { ...applied[i]!, copies };
  }
}

const ATOM = "\uFFFC";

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
