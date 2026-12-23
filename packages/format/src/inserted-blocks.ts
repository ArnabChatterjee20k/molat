// What a stream session put in the document, so that cancelling takes out only what nobody has changed since. No DOM.
import { findBlock, findPlace, INSERTION_MARK } from "@molat/engine";
import type { Block, BlockId, Doc, Operation } from "@molat/engine";
import { append } from "./append.ts";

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

const isEmptyValue = (value: unknown): boolean => value === undefined || (typeof value === "object" && value !== null && Object.keys(value).length === 0);

/** Whether two JSON values are the same. The order of fields doesn't count, and a missing field is the same as an empty one. */
function isSameValue(first: unknown, second: unknown): boolean {
  const stack: [unknown, unknown][] = [[first, second]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (a === b || (isEmptyValue(a) && isEmptyValue(b))) continue;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      const other = b as unknown[];
      if (a.length !== other.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== other[i]) stack.push([a[i], other[i]]);
      continue;
    }
    const [left, right] = [new Map(Object.entries(a)), new Map(Object.entries(b))];
    for (const key of new Set([...left.keys(), ...right.keys()])) stack.push([left.get(key), right.get(key)]);
  }
  return true;
}
