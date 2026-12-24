// Which words Rewrite, Shorten, Expand and the tones are for: those of every selected paragraph. No DOM.
import { contentText, findBlock, textBlocks } from "@molat/engine";
import type { Block, BlockId, Doc, Selection } from "@molat/engine";

/** The words [from, to) of one text block. */
export interface CommandTarget {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
  readonly text: string;
  /** Whether that is all of the block, so what someone adds to it before its turn belongs to it too. */
  readonly isWhole: boolean;
}

/** The most paragraphs one command goes through: each is a request to the model. */
export const maxCommandTargets = 50;

/** Text a command for paragraphs leaves alone when paragraphs are selected with it. */
const notProse: ReadonlySet<string> = new Set(["heading", "code_block"]);

/** The text blocks from the start to the end of the selection, in reading order; the one with the caret when it is only a caret. */
export function textBlocksIn(doc: Doc, selection: Selection): readonly Block[] {
  if (selection.kind === "blocks") {
    const tops = selection.blockIds.flatMap((id) => findBlock(doc, id) ?? []);
    const seen = new Set<BlockId>();
    // A block can be selected together with one inside it.
    return [...textBlocks({ blocks: tops })].filter(({ id }) => !seen.has(id) && seen.add(id));
  }
  const { anchor, head } = selection;
  if (anchor.blockId === head.blockId) {
    const only = findBlock(doc, head.blockId);
    return only?.content ? [only] : [];
  }
  const all = [...textBlocks(doc)];
  const [first, last] = [anchor, head].map((point) => all.findIndex((block) => block.id === point.blockId)).sort((a, b) => a - b) as [number, number];
  return first === -1 ? [] : all.slice(first, last + 1);
}

/**
 * What a command is for: the selected words of each paragraph, or the whole block with the caret. Only blocks where words
 * are selected count, and headings and code only when there is nothing else.
 */
export function commandTargets(doc: Doc, selection: Selection): readonly CommandTarget[] {
  const blocks = textBlocksIn(doc, selection);
  const isCaret = selection.kind === "text" && selection.anchor.blockId === selection.head.blockId && selection.anchor.offset === selection.head.offset;
  const found = blocks.flatMap((block, index) => {
    const full = contentText(block.content!);
    let [from, to] = [0, full.length];
    if (selection.kind === "text" && !isCaret) {
      const offsets = [selection.anchor, selection.head].filter((point) => point.blockId === block.id).map((point) => point.offset);
      if (blocks.length === 1) [from, to] = [Math.min(...offsets), Math.max(...offsets)];
      else if (index === 0) from = offsets[0]!;
      else if (index === blocks.length - 1) to = offsets[0]!;
    }
    const text = full.slice(from, to);
    return text.trim() === "" ? [] : [{ type: block.type, target: { blockId: block.id, from, to, text, isWhole: from === 0 && to === full.length } }];
  });
  const prose = found.filter(({ type }) => !notProse.has(type));
  return (prose.length > 0 ? prose : found).map(({ target }) => target);
}

/** The target as it is when its turn comes, or null when its words are gone or no longer where they were. */
export function targetNow(doc: Doc, target: CommandTarget): CommandTarget | null {
  const content = findBlock(doc, target.blockId)?.content;
  if (!content) return null;
  const full = contentText(content);
  if (target.isWhole) return full.trim() === "" ? null : { ...target, to: full.length, text: full };
  return full.slice(target.from, target.to) === target.text ? target : null;
}

/** Whether an answer says the same as the text it is for, but for the spaces. */
export function isSameText(answer: string, text: string): boolean {
  // A picture or an equation in a line is U+FFFC to the model, which can't write one.
  const words = (from: string): string => from.replace(/[\s\uFFFC]+/g, " ").trim();
  return words(answer) === words(text);
}
