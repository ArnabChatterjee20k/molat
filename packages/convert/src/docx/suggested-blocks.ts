// New and removed blocks as tracked changes: Word has none for a whole block, so the block's text carries the change.
import { DELETION_MARK, INSERTION_MARK, isBlockSuggestion } from "@molat/engine";
import type { Attrs, Block, Mark } from "@molat/engine";

/**
 * The blocks with the text of each one suggested new marked as inserted, and of each one suggested for removal marked
 * as deleted, by the author of that suggestion. Text already marked that way keeps its own mark. The blocks nest no
 * deeper than Word takes (`withNestingCapped`).
 */
export function withBlockSuggestionsOnText(blocks: readonly Block[], around: readonly Mark[] = []): Block[] {
  return blocks.map((block) => {
    const { suggestion: own } = block;
    const type = !isBlockSuggestion(own) ? undefined : own.kind === "insert" ? INSERTION_MARK : own.kind === "remove" ? DELETION_MARK : undefined;
    const added = type === undefined ? around : [...around.filter((mark) => mark.type !== type), { type, attrs: { suggestion: own!.suggestion, author: own!.author } as unknown as Attrs }];
    if (block.children) return { ...block, children: withBlockSuggestionsOnText(block.children, added) };
    if (!block.content || added.length === 0) return block;
    return {
      ...block,
      content: block.content.map((inline) => {
        const missing = added.filter((mark) => !inline.marks?.some(({ type: has }) => has === mark.type));
        return missing.length > 0 ? { ...inline, marks: [...(inline.marks ?? []), ...missing] } : inline;
      }),
    };
  });
}
