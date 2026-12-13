// What a writer does with comment anchors and suggestions that a plain document has no place for.
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK } from "@molat/engine";
import type { Block, Inline } from "@molat/engine";

/**
 * How a writer treats pending suggestions: `original` writes the text as it is without them
 * (insertions left out, deletions kept as plain text), `accepted` as it would be if all were
 * accepted (insertions kept as plain text, deletions left out), `markup` keeps both texts with
 * their marks, so a reader asked to keep review marks gets the suggestions back.
 */
export type SuggestionsMode = "original" | "accepted" | "markup";

export interface ReviewMarkOptions {
  /** Default "original": pending suggestions are not part of the document until accepted. */
  readonly suggestions?: SuggestionsMode;
  /** Write comment anchors (with their thread ids). Default false: they are dropped and the text stays. */
  readonly commentAnchors?: boolean;
}

/** The blocks with insertions, deletions and comment anchors resolved as `options` say. Blocks without any are reused as they are. */
export function withReviewMarksResolved(blocks: readonly Block[], options: ReviewMarkOptions): Block[] {
  const mode = options.suggestions ?? "original";
  const keepsComments = options.commentAnchors === true;
  const resolveBlock = (block: Block): Block => {
    if (block.children) {
      const children = block.children.map(resolveBlock);
      return children.every((child, i) => child === block.children![i]) ? block : { ...block, children };
    }
    if (!block.content || !block.content.some((inline) => inline.marks?.some((m) => isReviewMark(m.type)))) return block;
    const content = block.content.flatMap((inline): Inline[] => {
      if (!inline.marks?.some((m) => isReviewMark(m.type))) return [inline];
      const isInserted = inline.marks.some((m) => m.type === INSERTION_MARK);
      const isDeleted = inline.marks.some((m) => m.type === DELETION_MARK);
      if ((mode === "original" && isInserted) || (mode === "accepted" && isDeleted)) return [];
      const marks = inline.marks.filter((m) => (m.type === COMMENT_MARK ? keepsComments : isSuggestionMark(m.type) ? mode === "markup" : true));
      const { marks: _all, ...rest } = inline;
      return [marks.length ? ({ ...rest, marks } as Inline) : (rest as Inline)];
    });
    return { ...block, content };
  };
  return blocks.map(resolveBlock);
}

function isSuggestionMark(type: string): boolean {
  return type === INSERTION_MARK || type === DELETION_MARK;
}

function isReviewMark(type: string): boolean {
  return type === COMMENT_MARK || isSuggestionMark(type);
}

