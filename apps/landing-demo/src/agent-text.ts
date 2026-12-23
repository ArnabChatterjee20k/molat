// Which characters of the visitor's copy the agent wrote, kept up to date from the transactions themselves.
import { contentLength } from "@molat/engine";
import type { Block, BlockId, EditorChange } from "@molat/engine";

/** A half-open range of one text block's offsets. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

export class AgentText {
  /** Per text block, whether the agent wrote each unit. Units past the end of the list are not the agent's. */
  readonly #written = new Map<BlockId, readonly boolean[]>();
  readonly #inserted = new Set<BlockId>();

  /** The blocks that have, or had, text the agent wrote. */
  blockIds(): Iterable<BlockId> {
    return this.#written.keys();
  }

  /** Whether the agent added this block. */
  hasInserted(id: BlockId): boolean {
    return this.#inserted.has(id);
  }

  /** The agent's text in a block, as ranges in order. */
  spansIn(id: BlockId): Span[] {
    const written = this.#written.get(id) ?? [];
    const spans: Span[] = [];
    let from = -1;
    for (let at = 0; at <= written.length; at++) {
      if (written[at] === true) {
        if (from < 0) from = at;
      } else if (from >= 0) {
        spans.push({ from, to: at });
        from = -1;
      }
    }
    return spans;
  }

  /** Follows one change of the document. */
  follow({ transaction, actor }: Pick<EditorChange, "transaction" | "actor">): void {
    const isAgent = actor.kind === "agent";
    for (const op of transaction.ops) {
      switch (op.type) {
        case "insert_inline": {
          if (!isAgent && !this.#written.has(op.blockId)) break;
          const units = new Array<boolean>(contentLength(op.inlines)).fill(isAgent);
          this.#written.set(op.blockId, [...this.#upTo(op.blockId, op.offset), ...units, ...this.#after(op.blockId, op.offset)]);
          break;
        }
        case "remove_inline":
          if (this.#written.has(op.blockId)) this.#written.set(op.blockId, [...this.#upTo(op.blockId, op.offset), ...this.#after(op.blockId, op.offset + op.length)]);
          break;
        case "split_block":
          if (!this.#written.has(op.blockId)) break;
          this.#written.set(op.newBlockId, this.#after(op.blockId, op.offset));
          this.#written.set(op.blockId, this.#upTo(op.blockId, op.offset));
          break;
        case "merge_block":
          if (!this.#written.has(op.blockId) && !this.#written.has(op.intoBlockId)) break;
          this.#written.set(op.intoBlockId, [...this.#upTo(op.intoBlockId, op.joinOffset ?? 0), ...(this.#written.get(op.blockId) ?? [])]);
          this.#written.delete(op.blockId);
          break;
        case "insert_block":
          if (isAgent) this.#addBlock(op.block);
          break;
        // A removed block keeps its entry: undo puts the same block back.
        default:
      }
    }
  }

  #addBlock(added: Block): void {
    const pending = [added];
    while (pending.length > 0) {
      const block = pending.pop()!;
      this.#inserted.add(block.id);
      if (block.content) this.#written.set(block.id, new Array<boolean>(contentLength(block.content)).fill(true));
      for (const child of block.children ?? []) pending.push(child);
    }
  }

  /** The first `end` units of a block, padded to that length. */
  #upTo(id: BlockId, end: number): boolean[] {
    const written = this.#written.get(id) ?? [];
    return Array.from({ length: end }, (_, at) => written[at] === true);
  }

  #after(id: BlockId, start: number): readonly boolean[] {
    return (this.#written.get(id) ?? []).slice(start);
  }
}
