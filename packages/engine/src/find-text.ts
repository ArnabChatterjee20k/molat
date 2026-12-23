// Finding text in a document, for the editor's find and for agents.
import { contentText, inlineLength } from "./inline.ts";
import { isTextRun } from "./model.ts";
import type { Block, Doc, Inline } from "./model.ts";
import { DELETION_MARK, pendingSuggestion } from "./review.ts";
import type { TextRange } from "./review.ts";
import { wellFormed } from "./well-formed.ts";

/** The longest text `findText` looks for, in UTF-16 code units. A longer one is found nowhere. */
export const MAX_FIND_LENGTH = 1000;

export interface FindTextOptions {
  /** Whether upper and lower case differ. Default: false. */
  readonly matchCase?: boolean;
  /** Whether a match must be whole words: no letter, digit or underscore goes on at either end. Default: false. */
  readonly wholeWord?: boolean;
  /** Leaves out a block with everything in it, such as one the reader shows only as a placeholder. */
  readonly leavesOut?: (block: Block) => boolean;
}

/** Stands in for what no search matches: inline atoms, and text suggested for removal. */
const GAP = "\uFFFC";

/**
 * Lowercases text without changing its length, so offsets in the result are offsets in the text.
 * Every form of sigma becomes one, because the lowercase of a word's last one depends on what follows.
 */
export function foldCase(text: string): string {
  let lower = text.toLowerCase();
  // Only "İ" lowercases to more code units than it had. With one in the text, go character by character.
  if (lower.length !== text.length) {
    lower = "";
    for (const character of text) {
      const folded = character.toLowerCase();
      lower += folded.length === character.length ? folded : character;
    }
  }
  return lower.includes("ς") ? lower.replaceAll("ς", "σ") : lower;
}

/** Quotes and spaces as a keyboard types them, so typed text finds what a word processor made of it. */
function asTyped(text: string): string {
  return text.replace(/[\u2018\u2019\u201C\u201D\u00A0\u202F]/g, (character) => (character < "\u2018" || character > "\u201D" ? " " : character < "\u201C" ? "'" : '"'));
}

/** For each prefix of `pattern`, the length of its longest proper prefix that is also a suffix (Knuth-Morris-Pratt). */
function prefixTable(pattern: string): Int32Array {
  const table = new Int32Array(pattern.length);
  let k = 0;
  for (let i = 1; i < pattern.length; i++) {
    while (k > 0 && pattern[i] !== pattern[k]) k = table[k - 1]!;
    if (pattern[i] === pattern[k]) k++;
    table[i] = k;
  }
  return table;
}

/**
 * Yields where `pattern` starts in a text, left to right and never overlapping. Linear in the text, whatever the pattern.
 * `accepts` can turn a place down; one that overlaps it can then still match.
 */
export function textMatcher(pattern: string): (text: string, accepts?: (from: number) => boolean) => Generator<number> {
  const table = prefixTable(pattern);
  return function* (text, accepts) {
    let k = 0;
    for (let i = 0; i < text.length; i++) {
      while (k > 0 && text[i] !== pattern[k]) k = table[k - 1]!;
      if (text[i] === pattern[k]) k++;
      if (k < pattern.length) continue;
      const from = i + 1 - pattern.length;
      if (accepts && !accepts(from)) {
        k = table[k - 1]!;
        continue;
      }
      yield from;
      k = 0;
    }
  };
}

const wordCharacter = /[\p{L}\p{M}\p{N}_]/u;

/** Whether a word goes on across `at`: the characters on both sides of it are word characters. */
function splitsWord(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const isPairBefore = at >= 2 && text.codePointAt(at - 2)! > 0xffff;
  const isWordAt = (index: number) => wordCharacter.test(String.fromCodePoint(text.codePointAt(index)!));
  return isWordAt(at) && isWordAt(isPairBefore ? at - 2 : at - 1);
}

/** What joins the character before it: a separate accent, a variation selector, a skin tone, the joiner in an emoji. */
const joinsCharacterBefore = /[\p{Script=Inherited}\p{Emoji_Modifier}]/u;
const JOINER = "\u200D";
/** Joins nothing: Persian writes it between two parts of a word. */
const NON_JOINER = "\u200C";

/** Whether `at` is inside what people see as one character, such as between a letter and its separate accent. */
function splitsCharacter(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  if (text[at - 1] === JOINER) return true;
  return text[at] !== NON_JOINER && joinsCharacterBefore.test(String.fromCodePoint(text.codePointAt(at)!));
}

/** A text block's text with a gap for each atom and for text suggested for removal. Offsets match the content. */
function searchableText(content: readonly Inline[]): string {
  if (!content.some((inline) => inline.marks?.some((mark) => mark.type === DELETION_MARK))) return contentText(content);
  return content.map((inline) => (isTextRun(inline) && !inline.marks?.some((mark) => mark.type === DELETION_MARK) ? inline.text : GAP.repeat(inlineLength(inline)))).join("");
}

/**
 * Where `query` occurs in the document's text blocks, in document order. A match lies within one block and holds
 * only text, never part of a character such as a letter without its accent. Curly quotes count as straight ones and no-break spaces as spaces. Text and blocks suggested for
 * removal count as gone. Linear in the document's text.
 */
export function findText(doc: Doc, query: string, options: FindTextOptions = {}): TextRange[] {
  // The document holds no half of a surrogate pair, so a match for one would be part of a character.
  if (query.length === 0 || query.length > MAX_FIND_LENGTH || query.includes(GAP) || wellFormed(query) !== query) return [];
  const { matchCase = false, wholeWord = false, leavesOut } = options;
  const fold = (text: string) => asTyped(matchCase ? text : foldCase(text));
  const pattern = fold(query);
  const startsIn = textMatcher(pattern);
  const found: TextRange[] = [];
  const pending: Block[] = [...doc.blocks].reverse();
  while (pending.length > 0) {
    const block = pending.pop()!;
    if (pendingSuggestion(block)?.kind === "remove" || leavesOut?.(block)) continue;
    if (block.content) {
      const text = searchableText(block.content);
      const splits = (at: number) => splitsCharacter(text, at) || (wholeWord && splitsWord(text, at));
      for (const from of startsIn(fold(text), (start) => !splits(start) && !splits(start + pattern.length))) found.push({ blockId: block.id, from, to: from + pattern.length });
    }
    const children = block.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
  }
  return found;
}
