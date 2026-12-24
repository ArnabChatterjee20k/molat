// What a stream session put in the document, so that cancelling takes out only what nobody has changed since. No DOM.
import { findBlock, findPlace, INSERTION_MARK } from "@molat/engine";
import type { Block, BlockId, Doc, Operation } from "@molat/engine";
import { append } from "./append.ts";
import { isSameValue } from "./same-value.ts";

interface InsertedBlock {
  /** The block as the session last left it. */
  readonly block: Block;
  /** The top-level block it was put after; null at the start of the document. */
  readonly previous: BlockId | null;
}

/** The top-level blocks a session inserted, each as it was then. */
export class InsertedBlocks {
  readonly #blocks = new Map<BlockId, InsertedBlock>();
  /** The blocks someone else moved, or took out and put back. */
  readonly #placedAgain = new Set<BlockId>();

  add(block: Block, previous: BlockId | null): void {
    this.#blocks.set(block.id, { block, previous });
  }

  /** Notes a block the session wrote more in. Only for one that was untouched right before: else someone's change would count as the session's. */
  update(block: Block): void {
    const inserted = this.#blocks.get(block.id);
    if (inserted) this.#blocks.set(block.id, { ...inserted, block });
  }

  /** Notes that the session put other blocks in the place of ones that were untouched. Those with the same id stayed. */
  replace(changes: readonly { readonly before: readonly BlockId[]; readonly after: readonly Block[] }[]): void {
    /** For each last block of the ones before, what the block after it comes after now. */
    const lastOf = new Map<BlockId, BlockId | null>();
    for (const { before, after } of changes) lastOf.set(before[before.length - 1]!, after[after.length - 1]?.id ?? this.#blocks.get(before[0]!)?.previous ?? null);
    for (const [id, inserted] of this.#blocks) {
      const previous = inserted.previous === null ? undefined : lastOf.get(inserted.previous);
      if (previous !== undefined && previous !== inserted.previous) this.#blocks.set(id, { ...inserted, previous });
    }
    for (const { before, after } of changes) {
      let previous = this.#blocks.get(before[0]!)?.previous ?? null;
      for (const id of before) this.#blocks.delete(id);
      for (const block of after) {
        this.add(block, previous);
        previous = block.id;
      }
    }
  }

  /** Follows an edit that isn't the session's own. */
  follow(ops: readonly Operation[]): void {
    for (const op of ops) {
      const id = op.type === "move_block" ? op.blockId : op.type === "insert_block" ? op.block.id : undefined;
      if (id !== undefined && this.#blocks.has(id)) this.#placedAgain.add(id);
    }
  }

  /** Whether the block is in the document exactly as it was put in, in the same place. */
  isUntouched(doc: Doc, id: BlockId): boolean {
    const inserted = this.#blocks.get(id);
    const block = findBlock(doc, id);
    const place = findPlace(doc, id);
    if (!inserted || !block || place?.parentId !== null) return false;
    // Undo and redo take blocks out and put them back where they were, which is no change.
    if (this.#placedAgain.has(id) && (doc.blocks[place.index - 1]?.id ?? null) !== inserted.previous) return false;
    return isSameValue(block, inserted.block);
  }

  /** What is left in the document of the blocks put in: each of them, or what was inside one that is gone. */
  leftIn(doc: Doc): BlockId[] {
    const left: BlockId[] = [];
    for (const [id, { block: inserted }] of this.#blocks) {
      if (findBlock(doc, id)) {
        left.push(id);
        continue;
      }
      const stack = [...(inserted.children ?? [])].reverse();
      while (stack.length > 0) {
        const block = stack.pop()!;
        if (findBlock(doc, block.id)) left.push(block.id);
        else if (block.children) append(stack, [...block.children].reverse());
      }
    }
    return left;
  }
}

/** Whether the block, or anything in it, is suggested new under this suggestion. */
export function holdsSuggestion(top: Block, suggestion: string): boolean {
  const stack: Block[] = [top];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.suggestion?.suggestion === suggestion) return true;
    if (block.content?.some((inline) => inline.marks?.some((mark) => mark.type === INSERTION_MARK && mark.attrs?.suggestion === suggestion))) return true;
    if (block.children) append(stack, block.children);
  }
  return false;
}
