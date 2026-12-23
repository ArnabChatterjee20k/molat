// Refuses documents whose blocks would never finish writing. Only code that builds block objects can make one:
// a document from JSON, Yjs or Markdown is a tree.
import type { Block } from "@molat/engine";

/** Most blocks a document may have, a block in several places counted in each. */
export const maxExportBlocks = 1_000_000;

/** Thrown for a document the exports won't take on. `code` is stable; `fix` says what to do about it. */
export class ExportError extends Error {
  readonly code: "circular" | "too_large";
  readonly fix: string;

  constructor(code: "circular" | "too_large", message: string, fix: string) {
    super(message);
    this.code = code;
    this.fix = fix;
    this.name = "ExportError";
  }
}

/**
 * Fails when a block is inside itself, or when there are more than maxExportBlocks. Called before anything else walks
 * the document: a block shared by its neighbours on every level doubles the walk with each one.
 */
export function checkExportSize(blocks: readonly Block[]): void {
  let count = 0;
  // The lists being walked, outermost first, each with the block it belongs to and how far it is.
  const open: { readonly owner: Block | null; readonly blocks: readonly Block[]; next: number }[] = [{ owner: null, blocks, next: 0 }];
  // Whether each block met so far is around the one at hand. Kept when it no longer is: a set that a block keeps entering
  // and leaving gets slow with thousands of others in it.
  const isAround = new Map<Block, boolean>();
  while (open.length > 0) {
    const list = open[open.length - 1]!;
    const block = list.blocks[list.next++];
    if (block === undefined) {
      if (list.owner) isAround.set(list.owner, false);
      open.pop();
      continue;
    }
    if (++count > maxExportBlocks) throw new ExportError("too_large", `The document has more than ${maxExportBlocks} blocks.`, "Export it in parts. If it was built in code, check that no block object is used in many places.");
    if (!block.children?.length) continue;
    if (isAround.get(block)) throw new ExportError("circular", `Block "${String(block.id).slice(0, 100)}" is inside itself.`, "Build the document so that no block is among its own children, at any depth.");
    isAround.set(block, true);
    open.push({ owner: block, blocks: block.children, next: 0 });
  }
}
