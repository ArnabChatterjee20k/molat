// A block's pending suggestion (`Block.suggestion`) as both formats write it: one JSON object. See SPEC.md §9.
import { isBlockSuggestion, isFormerPlace, isUnknownBlockSuggestion } from "@molat/engine";
import type { Block, BlockSuggestion } from "@molat/engine";
import type { Draft } from "./draft.ts";
import { hasUnsafeUrl } from "./url.ts";

/** The suggestion a block is written with, or undefined when it has none a reader would take. */
export function writtenSuggestion(block: Block): BlockSuggestion | undefined {
  return isAcceptable(block.suggestion) ? block.suggestion : undefined;
}

/** The suggestion JSON text says, or undefined when it isn't a valid one. Never throws. */
export function readSuggestion(json: string | undefined): BlockSuggestion | undefined {
  if (json === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    return isAcceptable(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a value is a suggestion the engine takes (a kind it doesn't know included), whose attrs are safe to put back on the block. */
function isAcceptable(value: unknown): value is BlockSuggestion {
  if (!isBlockSuggestion(value) && !isUnknownBlockSuggestion(value)) return false;
  const attrs = (value as BlockSuggestion).previous?.attrs;
  return typeof attrs !== "object" || attrs === null || !hasUnsafeUrl(attrs);
}

/**
 * The drafts without suggestions on blocks: each block stays as it is, and the empty blocks that only keep a moved
 * block's former place go, with the containers left holding nothing else. Drafts nest at most `maxDepth` levels.
 */
export function withoutBlockSuggestions(drafts: readonly Draft[]): readonly Draft[] {
  return haveSuggestion(drafts) ? droppingSuggestions(drafts) : drafts;
}

function haveSuggestion(drafts: readonly Draft[]): boolean {
  return drafts.some((draft) => draft.suggestion !== undefined || (draft.children !== undefined && haveSuggestion(draft.children)));
}

function droppingSuggestions(drafts: readonly Draft[]): Draft[] {
  return drafts.flatMap((draft): Draft[] => {
    // A draft has the fields of a block that tell a former place.
    if (draft.suggestion && isFormerPlace(draft as unknown as Block)) return [];
    const { suggestion: _dropped, ...rest } = draft;
    if (!draft.children?.length) return [rest];
    const children = droppingSuggestions(draft.children);
    return children.length === 0 ? [] : [{ ...rest, children }];
  });
}
