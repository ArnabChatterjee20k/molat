import type { Actor, Attrs, Block, BlockId, BlockSuggestion, Inline, JsonValue, Mark, Selection } from "./model.ts";

/** A mark on the span [from, to) of one text block. */
export interface MarkSpan {
  readonly from: number;
  readonly to: number;
  readonly mark: Mark;
}

/** Where a block sits: its parent (`null` = top level) and its index among the parent's children. */
export interface BlockPlace {
  readonly parentId: BlockId | null;
  readonly index: number;
}

/**
 * The smallest changes to a document. Every operation can be inverted, so undo,
 * collaboration and agent dry-runs all work on the same data.
 *
 * Fields marked "filled in by apply" are optional when an operation is created.
 * Applying an operation returns it with those fields filled in, and only that
 * filled-in form can be inverted. History and sync must store the filled-in form.
 *
 * Offsets count inline units (see `Point`). Ranges are half-open: [from, to).
 */
export type Operation =
  | { readonly type: "insert_inline"; readonly blockId: BlockId; readonly offset: number; readonly inlines: readonly Inline[] }
  | {
      readonly type: "remove_inline"; readonly blockId: BlockId; readonly offset: number; readonly length: number;
      /** Filled in by apply. */
      readonly removed?: readonly Inline[];
    }
  | {
      /**
       * Puts `mark` on [from, to). On that range it removes (1) marks of the same type with
       * different attrs, unless the spec has `allowsOverlap` (e.g. comments), and (2) marks that
       * conflict with it in either direction: types the new mark `excludes` (code removes bold)
       * and types whose spec excludes the new mark's type. The new mark always wins.
       */
      readonly type: "add_mark"; readonly blockId: BlockId; readonly from: number; readonly to: number; readonly mark: Mark;
      /**
       * Filled in by apply: every span on [from, to), as it was **before** the change, of marks
       * with the new mark's type (any attrs, including identical ones) and of conflicting types.
       * Undo removes the new mark from [from, to) and puts these spans back, so text that
       * already had the mark keeps it.
       */
      readonly previous?: readonly MarkSpan[];
    }
  | {
      /** Removes marks of `markType` from [from, to). With `attrs`, only marks whose attrs equal them (e.g. one comment id). */
      readonly type: "remove_mark"; readonly blockId: BlockId; readonly from: number; readonly to: number; readonly markType: string; readonly attrs?: Attrs;
      /** Filled in by apply. */
      readonly removed?: readonly MarkSpan[];
    }
  | { readonly type: "insert_block"; readonly parentId: BlockId | null; readonly index: number; readonly block: Block }
  | {
      readonly type: "remove_block"; readonly blockId: BlockId;
      /** Filled in by apply. */
      readonly removed?: BlockPlace & { readonly block: Block };
    }
  | {
      /**
       * Moves a block. `index` is its position in the target parent **after** it has been
       * taken out of its current place (so moving within one parent never counts itself).
       */
      readonly type: "move_block"; readonly blockId: BlockId; readonly parentId: BlockId | null; readonly index: number;
      /** Filled in by apply. */
      readonly from?: BlockPlace;
    }
  | {
      /**
       * Changes a block's type and/or attrs. `attrs` **replaces** all attrs (callers that want
       * to change one key pass the merged object), so the inverse is exact.
       */
      readonly type: "set_block"; readonly blockId: BlockId; readonly blockType?: string; readonly attrs?: Attrs;
      /** Sets the block's pending suggestion; `null` clears it; omitted leaves it as it is. */
      readonly suggestion?: BlockSuggestion | null;
      /** Filled in by apply. */
      readonly previous?: { readonly blockType: string; readonly attrs?: Attrs; readonly suggestion?: BlockSuggestion };
    }
  | {
      /** Splits a text block at `offset`; the new block holds the content after it and goes right after the original. */
      readonly type: "split_block"; readonly blockId: BlockId; readonly offset: number; readonly newBlockId: BlockId;
      /** Defaults to the original block's type and attrs. The new block gets `newBlockExtra` (default none) and no suggestion. */
      readonly newBlockType?: string; readonly newBlockAttrs?: Attrs; readonly newBlockExtra?: { readonly [key: string]: JsonValue };
    }
  | {
      /** Appends `blockId`'s content to the end of `intoBlockId` and removes `blockId`. */
      readonly type: "merge_block"; readonly blockId: BlockId; readonly intoBlockId: BlockId;
      /** Filled in by apply: where the joined content starts in `intoBlockId`, and what the removed block was. */
      readonly joinOffset?: number;
      readonly removed?: BlockPlace & { readonly blockType: string; readonly attrs?: Attrs; readonly extra?: { readonly [key: string]: JsonValue }; readonly suggestion?: BlockSuggestion };
    };

/** Key in `Transaction.expectedBlocks` that guards the order of top-level blocks. Block ids never start with "$". */
export const ROOT_KEY = "$root";

/** A group of operations applied together, undone together, and attributed to one actor. */
export interface Transaction {
  readonly ops: readonly Operation[];
  readonly actor: Actor;
  /**
   * Content hashes (see the engine's `blockHash`) of blocks the ops were computed against.
   * Applying fails with `version_conflict` if any of them changed. This works across
   * replicas, unlike `EditorController.version`, which is local to one copy.
   * A container's hash covers its own type and attrs plus the ordered ids of its children,
   * so index-based ops (insert_block, move_block) can be guarded through their parent.
   * The key `ROOT_KEY` ("$root") guards the ordered ids of the top-level blocks.
   */
  readonly expectedBlocks?: Readonly<Record<BlockId, string>>;
  readonly selectionBefore?: Selection;
  readonly selectionAfter?: Selection;
  /** Whether undo can revert this transaction. Default true. Remote changes and normalization set false. */
  readonly addToHistory?: boolean;
  /**
   * Adds this transaction to the actor's newest undo step instead of starting a new one, so one
   * undo reverts both. Only when nothing was logged since that step (no other actor's change, no
   * edit of the actor's own in between); otherwise it starts a new step. For a change made in
   * several transactions, such as a streamed answer. Ignored with `addToHistory: false`.
   */
  readonly joinPreviousStep?: boolean;
  /**
   * For taking out text that nobody chose to delete, such as an agent's cancelled answer or a rejected suggestion. In a shared document,
   * what someone else typed in the blocks this removes, and hasn't arrived here yet, then stays as lines of its
   * own where those blocks were. Without it, such text goes with the block. Changes nothing in this copy.
   */
  readonly keepsLateText?: boolean;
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
