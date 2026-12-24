// Where an answer goes on in a document that others change while it is written. No DOM.
import { findBlock, findPlace } from "@molat/engine";
import type { Block, BlockId, Doc, Operation } from "@molat/engine";
import { append } from "./append.ts";

/**
 * The place right after what was written last, or after the block the answer was to start after. When someone takes that
 * out of its list or quote, joins it to another line or cuts it in two, the place goes along. When they delete it, the place stays.
 */
export class WritingPlace {
  /** The block written last; null for the start of the document. */
  #after: BlockId | null;
  /** The last line in it. */
  #line: BlockId | undefined;
  /** When it came in the place of others, those and the ones that came with it: an undo can take it out again. */
  #beside: readonly BlockId[] = [];
  /** The top-level block the place is after in `#doc`; null for the start. */
  #top: BlockId | null;
  /** The document as last seen. */
  #doc: Doc;
  /** Blocks that someone joined to another, which has their text now. */
  readonly #joined = new Map<BlockId, BlockId>();

  constructor(doc: Doc, after: BlockId | null) {
    this.#doc = doc;
    this.#after = after;
    this.#top = after === null ? null : topOf(doc, after);
    this.#line = after === null ? undefined : lastLineOf(findBlock(doc, after));
  }

  /** Whether someone joined the block to another. */
  isJoined(id: BlockId): boolean {
    return this.#joined.has(id);
  }

  /** Whether the block's text is in the document, also in another block that it was joined to. */
  hasTextOf(id: BlockId): boolean {
    return findBlock(this.#doc, this.#withText(id)) !== undefined;
  }

  /** The block that has the text of this one: another when someone joined them. */
  #withText(id: BlockId): BlockId {
    const seen = new Set<BlockId>();
    for (let into = this.#joined.get(id); into !== undefined && !seen.has(id) && !findBlock(this.#doc, id); into = this.#joined.get(id)) {
      seen.add(id);
      id = into;
    }
    return id;
  }

  /** The top-level block to go on after; null for the start of the document. */
  get top(): BlockId | null {
    return this.#top;
  }

  /** Notes that this block was written last, in `doc`. `beside` are the blocks it came in the place of, and with. */
  moveAfter(doc: Doc, block: Block, beside: readonly BlockId[] = []): void {
    this.#after = block.id;
    this.#line = lastLineOf(findBlock(doc, block.id) ?? block);
    this.#beside = beside;
    this.follow(doc, []);
  }

  /** Notes that what was written last was taken out again, so that this block is the last. */
  moveBack(doc: Doc, after: BlockId | null, beside: readonly BlockId[]): void {
    this.#after = after;
    this.#line = undefined;
    this.#beside = beside;
    this.follow(doc, []);
  }

  /** Notes that this item was written last, in the list that was. */
  growTo(doc: Doc, item: Block): void {
    this.#line = lastLineOf(findBlock(doc, item.id) ?? item);
    this.follow(doc, []);
  }

  /** Follows an edit that made the document `doc`. */
  follow(doc: Doc, ops: readonly Operation[]): void {
    const before = this.#doc;
    this.#doc = doc;
    for (const op of ops) {
      if (op.type === "merge_block") this.#joined.set(op.blockId, op.intoBlockId);
      // The words after the cut are in the new line. Without any, someone began a line of their own.
      else if (op.type === "split_block" && this.#line !== undefined && op.blockId === this.#withText(this.#line) && findBlock(doc, op.newBlockId)?.content?.length) this.#line = op.newBlockId;
    }
    if (this.#after === null) return;
    this.#top = this.#topIn(doc, before);
    this.#goPastNewParts(doc, before);
  }

  #topIn(doc: Doc, before: Doc): BlockId | null {
    const own = topOf(doc, this.#withText(this.#after!));
    if (own !== null) return own;
    const { blocks } = before;
    if (this.#top !== null) {
      // What it held may have been taken out of it: the last of that has the place.
      if (!findBlock(doc, this.#top)) {
        const held = findBlock(before, this.#top);
        const stack = held ? [held] : [];
        while (stack.length > 0) {
          const block = stack.pop()!;
          const top = topOf(doc, this.#withText(block.id));
          if (top !== null) {
            this.#after = block.id;
            return top;
          }
          if (block.children) append(stack, block.children);
        }
      }
      const beside = this.#beside.findLast((id) => findBlock(doc, id));
      if (beside !== undefined) return topOf(doc, beside);
      const same = topOf(doc, this.#top);
      if (same !== null) return same;
    }
    // Deleted: the place is before the next block that is left, and after the one before.
    const from = this.#top === null ? -1 : (findPlace(before, this.#top)?.index ?? -1);
    const isLeft = ({ id }: Block): boolean => findPlace(doc, id)?.parentId === null;
    let at = from - 1;
    while (at >= 0 && !isLeft(blocks[at]!)) at--;
    const previous = at < 0 ? -1 : findPlace(doc, blocks[at]!.id)!.index;
    let next = from + 1;
    while (next < blocks.length && !isLeft(blocks[next]!)) next++;
    const end = next < blocks.length ? findPlace(doc, blocks[next]!.id)!.index : doc.blocks.length;
    return doc.blocks[end > previous ? end - 1 : previous]?.id ?? null;
  }

  /** When someone parted the block, the last line written is in a later part, with only new blocks up to it. The place is after that part. */
  #goPastNewParts(doc: Doc, before: Doc): void {
    if (this.#line === undefined || this.#top === null) return;
    const line = this.#withText(this.#line);
    const part = topOf(doc, line);
    if (part === null || part === this.#top) return;
    const from = findPlace(doc, this.#top)!.index;
    const to = findPlace(doc, part)!.index;
    if (to < from) return;
    for (let index = from + 1; index <= to; index++) if (findPlace(before, doc.blocks[index]!.id)?.parentId === null) return;
    this.#after = line;
    this.#top = part;
  }
}

/** The id of the top-level block that is or holds this one; null when it isn't in the document. */
export function topOf(doc: Doc, id: BlockId): BlockId | null {
  for (let place = findPlace(doc, id); place; place = findPlace(doc, id)) {
    if (place.parentId === null) return id;
    id = place.parentId;
  }
  return null;
}

function lastLineOf(block: Block | undefined): BlockId | undefined {
  while (block?.children?.length) block = block.children[block.children.length - 1]!;
  return block?.id;
}
