import type { Actor, Attrs, Block, BlockId, Inline, Mark, Selection } from "./model.ts";

/**
 * The smallest changes to a document. Every operation can be inverted, so undo,
 * collaboration and agent dry-runs all work on the same data.
 * Parent `null` means the top level of the document.
 */
export type Operation =
  | { readonly type: "insert_inline"; readonly blockId: BlockId; readonly offset: number; readonly inlines: readonly Inline[] }
  | { readonly type: "remove_inline"; readonly blockId: BlockId; readonly offset: number; readonly length: number; readonly removed?: readonly Inline[] }
  | { readonly type: "add_mark"; readonly blockId: BlockId; readonly from: number; readonly to: number; readonly mark: Mark }
  | { readonly type: "remove_mark"; readonly blockId: BlockId; readonly from: number; readonly to: number; readonly markType: string; readonly removed?: readonly { from: number; to: number; mark: Mark }[] }
  | { readonly type: "insert_block"; readonly parentId: BlockId | null; readonly index: number; readonly block: Block }
  | { readonly type: "remove_block"; readonly blockId: BlockId; readonly removed?: { readonly parentId: BlockId | null; readonly index: number; readonly block: Block } }
  | { readonly type: "move_block"; readonly blockId: BlockId; readonly parentId: BlockId | null; readonly index: number; readonly from?: { readonly parentId: BlockId | null; readonly index: number } }
  | { readonly type: "set_block"; readonly blockId: BlockId; readonly blockType?: string; readonly attrs?: Attrs; readonly previous?: { readonly blockType: string; readonly attrs?: Attrs } }
  | { readonly type: "split_block"; readonly blockId: BlockId; readonly offset: number; readonly newBlockId: BlockId; readonly newBlockType?: string }
  | { readonly type: "merge_block"; readonly blockId: BlockId; readonly intoBlockId: BlockId; readonly joinOffset?: number };

/** A group of operations applied together, undone together, and attributed to one actor. */
export interface Transaction {
  readonly ops: readonly Operation[];
  readonly actor: Actor;
  /** Document version the ops were computed against. Rejected if the touched blocks changed since. */
  readonly baseVersion?: number;
  readonly selectionBefore?: Selection;
  readonly selectionAfter?: Selection;
  /** Excluded from undo history (e.g. remote changes, normalization). */
  readonly addToHistory?: boolean;
}

/** Result of anything that can fail: commands, transactions, agent operations. */
export type Result<T = void> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: MolatError };

/** Errors say what went wrong and how to fix it, so an agent can recover on its own. */
export interface MolatError {
  /** Stable code, e.g. "block_not_found", "version_conflict", "schema_violation". */
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}
