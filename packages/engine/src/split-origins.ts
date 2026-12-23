import { peekBlock, peekSiblings } from "./doc-index.ts";
import type { OperationRun } from "./apply-operation.ts";
import type { Block, BlockId } from "./model.ts";

/**
 * The suggested splits of a document by the block they were made off, kept up to date through a run
 * of operations: the document is read once, then only what each later operation brought in.
 */
export class SplitOrigins {
  readonly #run: OperationRun;
  // May name a split that has another origin by now, or is gone: `madeOff` checks each and drops those.
  readonly #byOrigin = new Map<BlockId, Set<BlockId>>();
  #readOps: number;

  constructor(run: OperationRun) {
    this.#run = run;
    this.#readOps = run.applied.length;
    this.#add(peekSiblings(run.view, null));
  }

  /** The suggested splits made off `origin`, as the document is now. */
  madeOff(origin: BlockId): BlockId[] {
    const { applied, view } = this.#run;
    for (; this.#readOps < applied.length; this.#readOps++) {
      const { op } = applied[this.#readOps]!;
      if (op.type === "insert_block") this.#add([op.block]);
      else if (op.type === "set_block" && op.suggestion) this.#note(op.blockId, op.suggestion);
    }
    const splits = this.#byOrigin.get(origin);
    if (!splits) return [];
    for (const id of splits) {
      const suggestion = peekBlock(view, id)?.suggestion;
      if (suggestion?.kind !== "split" || suggestion.from !== origin) splits.delete(id);
    }
    return [...splits];
  }

  #add(blocks: readonly Block[]): void {
    const stack = [...blocks];
    while (stack.length > 0) {
      const block = stack.pop()!;
      if (block.suggestion) this.#note(block.id, block.suggestion);
      for (const child of block.children ?? []) stack.push(child);
    }
  }

  #note(blockId: BlockId, { kind, from }: NonNullable<Block["suggestion"]>): void {
    if (kind !== "split" || from === undefined) return;
    const splits = this.#byOrigin.get(from);
    if (splits) splits.add(blockId);
    else this.#byOrigin.set(from, new Set([blockId]));
  }
}
