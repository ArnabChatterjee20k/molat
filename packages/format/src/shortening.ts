// The operations that turn text into the same text with parts taken out and other marks. No DOM.
//
// A reference link that gets its address loses its brackets and its label, and its words become a link. The words have
// to stay the same characters: someone may be commenting on them or typing next to them on another device.
import { isTextRun } from "@molat/engine";
import type { BlockId, Inline, Mark, Operation } from "@molat/engine";
import { isSameValue } from "./same-value.ts";

/** How much looking for the parts that stay may cost, for each character of the text. */
const STEPS_PER_CHARACTER = 4;
/** The most operations on one text. Each takes time with the length of the text, so for more of them it is better replaced. */
const MAX_OPERATIONS = 400;

/** Text with a character for each atom, and the inline that each character is of. */
interface FlatText {
  readonly text: string;
  readonly inlines: readonly Inline[];
}

const ATOM = "\uFFFC";

export const lengthOf = (inline: Inline): number => (isTextRun(inline) ? inline.text.length : 1);

function flatten(content: readonly Inline[]): FlatText {
  const inlines: Inline[] = [];
  let text = "";
  for (const inline of content) {
    const part = isTextRun(inline) ? inline.text : ATOM;
    text += part;
    for (let i = 0; i < part.length; i++) inlines.push(inline);
  }
  return { text, inlines };
}

/** Whether two inlines are the same but for their marks and, for text, the letters. */
function isSameButMarks(a: Inline, b: Inline): boolean {
  if (a === b) return true;
  if (isTextRun(a) || isTextRun(b)) return isTextRun(a) && isTextRun(b) && isSameValue(a.extra, b.extra);
  const { marks: _a, ...first } = a;
  const { marks: _b, ...second } = b;
  return isSameValue(first, second);
}

/** A stretch of the text before that stays, and where it is in the text after. */
interface Stretch {
  readonly from: number;
  readonly at: number;
  readonly length: number;
}

const isWordCharacter = (text: string, at: number): boolean => /[\p{L}\p{N}\p{M}\p{Cs}]/u.test(text[at] ?? "");

/** What stays of `before`, or null when `after` isn't what is left of it. Linear: it gives up when looking takes too long. */
function stretchesThatStay(before: FlatText, after: FlatText): Stretch[] | null {
  let steps = (before.text.length + 64) * STEPS_PER_CHARACTER;
  const stretches: Stretch[] = [];
  const sameFrom = (from: number, at: number): number => {
    let length = 0;
    let was: Inline | undefined;
    let is: Inline | undefined;
    while (at + length < after.text.length && before.text.charCodeAt(from + length) === after.text.charCodeAt(at + length)) {
      const [old, next] = [before.inlines[from + length]!, after.inlines[at + length]!];
      if ((old !== was || next !== is) && !isSameButMarks(old, next)) break;
      was = old;
      is = next;
      length++;
    }
    steps -= length + 1;
    return length;
  };
  let from = 0;
  let at = 0;
  while (at < after.text.length) {
    let length = 0;
    for (; from < before.text.length; from++) {
      if (steps < 0) return null;
      length = sameFrom(from, at);
      // A few letters in the middle of a word that goes are not the ones that stay.
      if (length > 0 && (at + length === after.text.length || !isWordCharacter(before.text, from + length))) break;
    }
    if (from >= before.text.length) return null;
    stretches.push({ from, at, length });
    from += length;
    at += length;
  }
  return stretches;
}

/** The operations, from the end of the text to its start, or null when `after` isn't `before` with parts taken out, or that takes too many. */
export function shorteningOps(blockId: BlockId, before: readonly Inline[], after: readonly Inline[]): Operation[] | null {
  // Most of a long text is the same, a whole inline at a time.
  const most = Math.min(before.length, after.length);
  let start = 0;
  let offset = 0;
  while (start < most && isSameValue(before[start], after[start])) offset += lengthOf(before[start++]!);
  let same = 0;
  while (same < most - start && isSameValue(before[before.length - 1 - same], after[after.length - 1 - same])) same++;
  const [old, next] = [flatten(before.slice(start, before.length - same)), flatten(after.slice(start, after.length - same))];
  const stretches = stretchesThatStay(old, next);
  if (!stretches) return null;
  const ops: Operation[] = [];
  let end = old.text.length;
  const removeTo = (from: number): void => {
    if (end > from) ops.push({ type: "remove_inline", blockId, offset: offset + from, length: end - from });
  };
  for (const { from, at, length } of stretches.reverse()) {
    if (ops.length > MAX_OPERATIONS) return null;
    removeTo(from + length);
    // Parts under the same marks before and after change together.
    for (let to = length; to > 0; ) {
      const [was, is] = [old.inlines[from + to - 1]!, next.inlines[at + to - 1]!];
      let first = to - 1;
      while (first > 0 && old.inlines[from + first - 1] === was && next.inlines[at + first - 1] === is) first--;
      changeMarks(ops, { blockId, from: offset + from + first, to: offset + from + to }, was.marks ?? [], is.marks ?? []);
      to = first;
    }
    end = from;
  }
  removeTo(0);
  return ops;
}

function changeMarks(ops: Operation[], range: { readonly blockId: BlockId; readonly from: number; readonly to: number }, was: readonly Mark[], is: readonly Mark[]): void {
  if (isSameValue(was, is)) return;
  for (const mark of was) if (!is.some((other) => isSameValue(other, mark))) ops.push({ type: "remove_mark", ...range, markType: mark.type });
  for (const mark of is) if (!was.some((other) => isSameValue(other, mark))) ops.push({ type: "add_mark", ...range, mark });
}
