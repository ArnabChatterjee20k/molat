// The fixed rules the page's agent checks text with. No model: the page says so.
import type { Block, BlockId, Inline } from "@molat/engine";

/** One wording the agent would change: the text [from, to) of a block, what to put there, and why. */
export interface WordingFix {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly reason: string;
}

interface WordingRule {
  readonly find: RegExp;
  readonly put: (found: string) => string;
  readonly reason: string;
}

const matchCase = (found: string, text: string): string => (found[0] !== found[0]!.toLowerCase() ? text[0]!.toUpperCase() + text.slice(1) : text);
const swap = (find: RegExp, text: string, reason: string): WordingRule => ({ find, put: (found) => matchCase(found, text), reason });

const rules: readonly WordingRule[] = [
  swap(/\bin order to\b/gi, "to", "Two words shorter, same meaning."),
  swap(/\bdue to the fact that\b/gi, "because", "One word says it."),
  swap(/\bat this point in time\b/gi, "now", "One word says it."),
  swap(/\butili[sz]e\b/gi, "use", "The plain word is easier to read."),
  swap(/\bvery unique\b/gi, "unique", "Something is unique or it isn’t."),
  swap(/\bteh\b/gi, "the", "Spelling."),
  swap(/\brecieve\b/gi, "receive", "Spelling."),
  swap(/\bseperate\b/gi, "separate", "Spelling."),
  swap(/\bdefinately\b/gi, "definitely", "Spelling."),
  swap(/\boccured\b/gi, "occurred", "Spelling."),
  { find: /\bi\b(?!\.)/g, put: () => "I", reason: "“I” takes a capital." },
  { find: /\b(\p{L}+) +\1\b/giu, put: (found) => found.slice(0, found.indexOf(" ")), reason: "The word is there twice." },
  { find: /(?<=\S) {2,}(?=\S)/g, put: () => " ", reason: "One space is enough." },
  { find: /!{2,}/g, put: () => "!", reason: "One exclamation mark is enough." },
];

/** Longer text than anyone types into the page's document; the rest of a block is not checked. */
const MAX_CHECKED_LENGTH = 20_000;

const isPlain = (inline: Inline): boolean => "text" in inline;
const isSuggested = (inline: Inline): boolean => (inline.marks ?? []).some((mark) => mark.type === "insertion" || mark.type === "deletion");

/** What the rules would change in these text blocks, last place first, so applying one doesn't move the next. Text with a pending suggestion is left alone. */
export function findWordingFixes(blocks: Iterable<Block>): WordingFix[] {
  const fixes: WordingFix[] = [];
  for (const { id, content } of blocks) {
    if (!content?.every(isPlain)) continue;
    let text = "";
    // Suggested text reads as a character no rule matches, so offsets stay right.
    for (const inline of content) if ("text" in inline) text += isSuggested(inline) ? "\u0000".repeat(inline.text.length) : inline.text;
    text = text.slice(0, MAX_CHECKED_LENGTH);
    const inBlock: WordingFix[] = [];
    for (const { find, put, reason } of rules) {
      for (const match of text.matchAll(find)) {
        const from = match.index;
        const to = from + match[0].length;
        if (inBlock.some((fix) => from < fix.to && fix.from < to)) continue;
        inBlock.push({ blockId: id, from, to, text: put(match[0]), reason });
      }
    }
    fixes.push(...inBlock.sort((a, b) => b.from - a.from));
  }
  return fixes;
}
