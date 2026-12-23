// Comment anchors, which a plain document has no place for. Suggestions are settled by the engine (`withSuggestionsResolved`).
import { COMMENT_MARK } from "@molat/engine";
import type { Block, Inline } from "@molat/engine";

/** The blocks without comment anchors; the commented text stays. Blocks without any are reused as they are. */
export function withoutCommentAnchors(blocks: readonly Block[]): Block[] {
  return blocks.map((block): Block => {
    if (block.children) {
      const children = withoutCommentAnchors(block.children);
      return children.every((child, i) => child === block.children![i]) ? block : { ...block, children };
    }
    if (!block.content?.some(isAnchored)) return block;
    return { ...block, content: block.content.map(withoutAnchor) };
  });
}

function isAnchored(inline: Inline): boolean {
  return inline.marks?.some((mark) => mark.type === COMMENT_MARK) === true;
}

function withoutAnchor(inline: Inline): Inline {
  if (!isAnchored(inline)) return inline;
  const { marks, ...rest } = inline;
  const kept = marks!.filter((mark) => mark.type !== COMMENT_MARK);
  return kept.length > 0 ? ({ ...rest, marks: kept } as Inline) : (rest as Inline);
}
