// Finding plain text in documents: for people (find and replace) and for agents (searchDoc).
import { compareBlocks, findBlock, viewOf } from "./doc-index.ts";
import { isTextRun } from "./model.ts";
import type { Block, BlockId, Doc, Point } from "./model.ts";
import { DELETION_MARK } from "./review.ts";
import type { TextRange } from "./review.ts";
import { wellFormed } from "./well-formed.ts";

/** The longest text a search looks for, in UTF-16 units. A longer one is found nowhere. */
export const MAX_SEARCHED_TEXT = 1000;

/** What to look for: plain text, never a pattern. */
export interface TextQuery {
  readonly text: string;
  /** Default: false, "Molat" also finds "molat". */
  readonly matchCase?: boolean;
  /** Default: false. True finds the text only where no letter, digit or underscore carries on at either end. */
  readonly wholeWord?: boolean;
}

/** A search for one query, to run again as the document changes: a block it has read before costs one lookup. */
export interface TextSearch {
  /**
   * The matches in one text block, in order and without overlap. None in other blocks. A match holds
   * no inline atom and no text suggested for deletion, which counts as gone.
   */
  matchesIn(block: Block): readonly TextRange[];
  /** The matches in document order, up to `limit`. `isComplete` is false when there are more. */
  matchesOf(doc: Doc, limit: number): { readonly matches: readonly TextRange[]; readonly isComplete: boolean };
}

const notAscii = /[^\u0000-\u007f]/;

/**
 * Lower-cases each code point on its own, keeping the length in UTF-16 units, so offsets in the result
 * match the input. A letter whose lower case has another length stays as it is.
 */
function foldCase(text: string): string {
  if (!notAscii.test(text)) return text.toLowerCase();
  let out = "";
  for (const codePoint of text) {
    const lower = codePoint.toLowerCase();
    out += lower.length === codePoint.length ? lower : codePoint;
  }
  return out;
}

/** For each prefix of `pattern`, the length of its longest proper prefix that is also a suffix (KMP). */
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
 * Where `query` starts in a text, in order and without overlap, in time linear in both.
 * `accepts` can turn a place down; one that overlaps it can then still be found.
 */
export function textPattern(query: string, matchCase: boolean): (text: string, accepts?: (from: number) => boolean) => Generator<number> {
  const pattern = matchCase ? query : foldCase(query);
  const table = prefixTable(pattern);
  return function* startsIn(text, accepts) {
    const haystack = matchCase ? text : foldCase(text);
    let k = 0;
    for (let i = 0; i < haystack.length; i++) {
      while (k > 0 && haystack[i] !== pattern[k]) k = table[k - 1]!;
      if (haystack[i] === pattern[k]) k++;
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

/** Stands for what no query can match: half of a surrogate pair, which neither a document nor a query holds. */
const NEVER_MATCHED = "\uD800";

/** A block's text with every atom, and every character suggested for deletion, as one that never matches. */
function searchableText(block: Block): string {
  let text = "";
  for (const inline of block.content!) {
    if (!isTextRun(inline)) text += NEVER_MATCHED;
    else if (inline.marks?.some((mark) => mark.type === DELETION_MARK)) text += NEVER_MATCHED.repeat(inline.text.length);
    else text += inline.text;
  }
  return text;
}

const wordCharacter = /[\p{L}\p{M}\p{N}_]/u;

function isWordAt(text: string, at: number): boolean {
  const code = text.codePointAt(at);
  return code !== undefined && wordCharacter.test(String.fromCodePoint(code));
}

/** The start of the character that ends at `end`. */
function characterBefore(text: string, end: number): number {
  const isPair = end >= 2 && text.codePointAt(end - 2)! > 0xffff;
  return isPair ? end - 2 : end - 1;
}

/** Whether a word goes on across `at`: its last character is before it and its next one after. */
function splitsWord(text: string, at: number): boolean {
  return at > 0 && isWordAt(text, at) && isWordAt(text, characterBefore(text, at));
}

const NONE: readonly TextRange[] = [];

export function createTextSearch(query: TextQuery): TextSearch {
  const { text: wanted, matchCase = false, wholeWord = false } = query;
  const canMatch = wanted.length > 0 && wanted.length <= MAX_SEARCHED_TEXT && wellFormed(wanted) === wanted;
  const startsIn = textPattern(canMatch ? wanted : "", matchCase);
  // Blocks never change, so an edit makes a new one and the rest are answered from here.
  const known = new WeakMap<Block, readonly TextRange[]>();

  function search(block: Block): readonly TextRange[] {
    const text = searchableText(block);
    const isWhole = (from: number) => !splitsWord(text, from) && !splitsWord(text, from + wanted.length);
    const matches: TextRange[] = [];
    for (const from of startsIn(text, wholeWord ? isWhole : undefined)) matches.push({ blockId: block.id, from, to: from + wanted.length });
    return matches.length > 0 ? matches : NONE;
  }

  function matchesIn(block: Block): readonly TextRange[] {
    if (!canMatch || !block.content) return NONE;
    let matches = known.get(block);
    if (!matches) known.set(block, (matches = search(block)));
    return matches;
  }

  return {
    matchesIn,
    matchesOf(doc, limit) {
      const matches: TextRange[] = [];
      if (!canMatch) return { matches, isComplete: true };
      const pending: { readonly blocks: readonly Block[]; next: number }[] = [{ blocks: doc.blocks, next: 0 }];
      while (pending.length > 0) {
        const level = pending[pending.length - 1]!;
        const block = level.blocks[level.next++];
        if (!block) {
          pending.pop();
          continue;
        }
        for (const match of matchesIn(block)) {
          if (matches.length === limit) return { matches, isComplete: false };
          matches.push(match);
        }
        if (block.children) pending.push({ blocks: block.children, next: 0 });
      }
      return { matches, isComplete: true };
    },
  };
}

/** The place in `matches` (in document order) of the first one that starts at or after `point`: their number when all come before it, -1 when its block is gone. */
export function firstMatchFrom(doc: Doc, matches: readonly TextRange[], point: Point): number {
  if (!findBlock(doc, point.blockId)) return -1;
  const view = viewOf(doc);
  const orders = new Map<BlockId, number>();
  const isBefore = (match: TextRange) => {
    let order = orders.get(match.blockId);
    if (order === undefined) orders.set(match.blockId, (order = compareBlocks(view, match.blockId, point.blockId)));
    return order < 0 || (order === 0 && match.from < point.offset);
  };
  let low = 0;
  let high = matches.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isBefore(matches[middle]!)) low = middle + 1;
    else high = middle;
  }
  return low;
}
