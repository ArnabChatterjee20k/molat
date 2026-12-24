// Formatting while typing: text between signs ("**bold**") becomes marked text at the closing sign, and a web address a
// link at the space or line end after it. Both look back over the line the caret is on, and only so far.
import { DELETION_MARK, findBlock, INSERTION_MARK, isSafeHref, isTextRun } from "@molat/engine";
import type { Actor, EditorController, Inline, Mark, Operation } from "@molat/engine";
import type { InputRule } from "./keymap.ts";

/** How far back the opening sign or the start of an address can be, in UTF-16 code units. */
const LONGEST_SIGNED = 1000;
const LONGEST_ADDRESS = 2048;

/** The marks for a sign, by how many times it is typed. */
const signs: ReadonlyMap<string, readonly (readonly string[] | undefined)[]> = new Map([
  ["*", [undefined, ["italic"], ["bold"], ["bold", "italic"]]],
  ["_", [undefined, ["italic"]]],
  ["~", [undefined, undefined, ["strike"]]],
  ["`", [undefined, ["code"]]],
]);

const isSpace = (character: string | undefined): boolean => character === undefined || /\s/.test(character);

interface Piece {
  readonly inline: Inline;
  readonly from: number;
  readonly to: number;
  /** Its text in the range: an atom is one character. */
  readonly text: string;
}

/** The inlines that cover `from..to`, with where each is in it. */
function piecesIn(content: readonly Inline[], from: number, to: number): Piece[] {
  const pieces: Piece[] = [];
  let end = 0;
  for (const inline of content) {
    const start = end;
    end += isTextRun(inline) ? inline.text.length : 1;
    if (end > from && start < to) {
      const text = isTextRun(inline) ? inline.text.slice(Math.max(0, from - start), to - start) : inline.type === "hard_break" ? "\n" : "\uFFFC";
      pieces.push({ inline, from: Math.max(start, from), to: Math.min(end, to), text });
    }
    if (end >= to) break;
  }
  return pieces;
}

const has = ({ inline }: Piece, type: string): boolean => (inline.marks ?? []).some((mark) => mark.type === type);

/** The text of the caret's line up to `to`, at most `limit` of it, and where it starts. Code reads as dots: signs in it are text. */
function lineBefore(content: readonly Inline[], to: number, limit: number): { text: string; start: number } {
  let text = "";
  const from = Math.max(0, to - limit);
  for (const piece of piecesIn(content, from, to)) text += has(piece, "code") ? ".".repeat(piece.text.length) : piece.text;
  const start = text.lastIndexOf("\n") + 1;
  return { text: text.slice(start), start: to - text.length + start };
}

/**
 * Where the opening sign for the one that ends `text` starts, and how many times it is typed. `after` is the text after it.
 * A sign opens before a word and after a space or punctuation, and closes after a word, so "2 * 3 * 4" and "2**3**4" have none.
 */
function openingSign(text: string, sign: string, after: string): { at: number; count: number } | null {
  let count = 0;
  while (text[text.length - 1 - count] === sign) count++;
  const end = text.length - count;
  if (!signs.get(sign)?.[count] || isSpace(text[end - 1]) || after.startsWith(sign)) return null;
  // A "_" is also part of names and addresses, where it is before a word or more of the address.
  if (sign === "_" && (/^[\p{L}\p{N}]/u.test(after) || isInAddress(text, end))) return null;
  for (let last = end - 1; last >= 0; last--) {
    if (text[last] !== sign) continue;
    let first = last;
    while (text[first - 1] === sign) first--;
    const isSpaceAfter = isSpace(text[last + 1]);
    // On its own between spaces, it is a times sign or a bullet.
    if (isSpaceAfter && isSpace(text[first - 1])) {
      last = first;
      continue;
    }
    const isOpening = last - first + 1 === count && !isSpaceAfter && !/[\p{L}\p{N}\\]$/u.test(text.slice(Math.max(0, first - 2), first));
    return isOpening && !isInAddress(text, first) ? { at: first, count } : null;
  }
  return null;
}

/** Whether the character at `at` is in a web address: one starts before it, with no space in between. */
function isInAddress(text: string, at: number): boolean {
  let from = at;
  while (from > 0 && !isSpace(text[from - 1])) from--;
  return /https?:\/\/|(?<![\p{L}\p{N}])www\./iu.test(text.slice(from, at));
}

/** Whether `text` ends in code that is still being typed: after a "`" that opens and before the one that closes. */
const isInOpenCode = (text: string): boolean => {
  const at = text.lastIndexOf("`");
  return at !== -1 && openingSign(`${text}.\``, "`", "")?.at === at;
};

/** Whether all of it can be changed on the spot: no one's suggestion, or, while suggesting, only text this person suggested. */
function isOwnText(controller: EditorController, actor: Actor, pieces: readonly Piece[]): boolean {
  const isSuggesting = controller.isActive("suggesting");
  return pieces.every(({ inline }) => {
    const suggested = (inline.marks ?? []).filter((mark) => mark.type === INSERTION_MARK || mark.type === DELETION_MARK);
    if (!isSuggesting) return suggested.length === 0;
    return suggested.length === 1 && isBy(suggested[0]!, actor);
  });
}

const isBy = ({ type, attrs }: Mark, actor: Actor): boolean => {
  const author = attrs?.author as Partial<Actor> | undefined;
  return type === INSERTION_MARK && author?.kind === actor.kind && author.id === actor.id;
};

export const signedTextRule: InputRule = {
  match: /[*_~`]$/,
  apply: ({ controller, actor, blockId, to, match }) => {
    const content = findBlock(controller.doc, blockId)?.content ?? [];
    const { text, start } = lineBefore(content, to, LONGEST_SIGNED);
    const opening = openingSign(text, match[0], piecesIn(content, to, to + 1)[0]?.text ?? "");
    // Where the text was cut off, what is before a sign isn't known.
    if (!opening || (match[0] !== "`" && isInOpenCode(text)) || (opening.at === 0 && text.length === LONGEST_SIGNED)) return false;
    const { count } = opening;
    const from = start + opening.at;
    const pieces = piecesIn(content, from, to);
    if (!isOwnText(controller, actor, pieces)) return false;
    const types = signs.get(match[0])![count]!;
    const wasActive = new Set(controller.activeMarks().map((mark) => mark.type));
    const end = to - 2 * count;
    const caret = { blockId, offset: end };
    const ops: Operation[] = [
      { type: "remove_inline", blockId, offset: to - count, length: count },
      { type: "remove_inline", blockId, offset: from, length: count },
      ...types.flatMap((type) => markOps(pieces, type, from + count, to - count).map((op): Operation => ({ type: "add_mark", blockId, from: op.from - count, to: op.to - count, mark: { type } }))),
    ];
    if (!controller.apply({ ops, actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }).ok) return false;
    // What is typed next is outside the signs.
    for (const type of types) if (!wasActive.has(type)) controller.run("removeMark", { type });
    return true;
  },
};

/** The ranges of `from..to` to mark: all of it, but text that is code stays only that. */
function markOps(pieces: readonly Piece[], type: string, from: number, to: number): { from: number; to: number }[] {
  if (type === "code") return [{ from, to }];
  const ranges: { from: number; to: number }[] = [];
  for (const piece of pieces) {
    const [start, end] = [Math.max(piece.from, from), Math.min(piece.to, to)];
    if (start >= end || has(piece, "code")) continue;
    const last = ranges.at(-1);
    if (last?.to === start) last.to = end;
    else ranges.push({ from: start, to: end });
  }
  return ranges;
}

const pairs: ReadonlyMap<string, string> = new Map([[")", "("], ["]", "["]]);

/** The web address that ends `text`, as typed, without the punctuation around it; or null. */
function webAddressAt(text: string): { from: number; to: number; href: string } | null {
  let from = text.length;
  while (from > 0 && !isSpace(text[from - 1]) && text[from - 1] !== "\uFFFC") from--;
  while (from < text.length && /[(<["'\u201C\u2018]/.test(text[from]!)) from++;
  if (!/^(?:https?:\/\/|www\.)/i.test(text.slice(from, from + 8))) return null;
  let to = text.length;
  const counts = new Map<string, number>();
  for (let i = from; i < to; i++) counts.set(text[i]!, (counts.get(text[i]!) ?? 0) + 1);
  for (; to > from; to--) {
    const last = text[to - 1]!;
    const opens = pairs.get(last);
    // A closing bracket is the address's own when it closes one in it.
    if (opens ? (counts.get(opens) ?? 0) >= counts.get(last)! : !/[.,;:!?'">*_~`\u201D\u2019]/.test(last)) break;
    counts.set(last, counts.get(last)! - 1);
  }
  const typed = text.slice(from, to);
  const isBare = /^www/i.test(typed);
  if (isBare && !/^www\.[^./?#:]+\.[^./?#:]/i.test(typed)) return null;
  const href = isBare ? `https://${typed}` : typed;
  if (!isSafeHref(href)) return null;
  try {
    // A name before the host reads as another site.
    const { hostname, username, password } = new URL(href);
    return hostname && !username && !password ? { from, to, href } : null;
  } catch {
    return null;
  }
}

export const webAddressRule: InputRule = {
  match: /\S\s?$/,
  runsAtLineEnd: true,
  apply: ({ controller, actor, blockId, to, match, isLineEnd }) => {
    const hasSpace = match[0].length > 1;
    if (hasSpace === (isLineEnd === true)) return false;
    const end = hasSpace ? to - 1 : to;
    const content = findBlock(controller.doc, blockId)?.content ?? [];
    const { text, start } = lineBefore(content, end, LONGEST_ADDRESS);
    const address = webAddressAt(text);
    // What runs past the limit is not all there.
    if (!address || isInOpenCode(text) || (text.length === LONGEST_ADDRESS && address.from === 0)) return false;
    const [from, until] = [start + address.from, start + address.to];
    const pieces = piecesIn(content, from, until);
    if (pieces.some((piece) => has(piece, "link") || has(piece, "code")) || !isOwnText(controller, actor, pieces)) return false;
    return controller.apply({ ops: [{ type: "add_mark", blockId, from, to: until, mark: { type: "link", attrs: { href: address.href } } }], actor, selectionAfter: controller.selection }).ok;
  },
};
