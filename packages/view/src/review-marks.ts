import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, isAuthor, isReviewId, type Mark } from "@molat/engine";
import type { MarkRenderer } from "./render.ts";

/** Longest author name put in a description; longer names end in an ellipsis. */
const MAX_NAME_LENGTH = 80;
const unknownAuthor = "unknown author";

/** A short, single-line name for an author, read from document data and so cut and cleaned. */
export function authorName(value: unknown): string {
  if (!isAuthor(value)) return unknownAuthor;
  const full = value.model && value.kind === "agent" ? `${value.id} (${value.model})` : value.id;
  // Cut before cleaning so the work stays linear in the cap, not in the input.
  const text = full.slice(0, MAX_NAME_LENGTH * 2).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const letters = Array.from(text);
  return letters.length > MAX_NAME_LENGTH ? `${letters.slice(0, MAX_NAME_LENGTH - 1).join("").trimEnd()}…` : text || unknownAuthor;
}

function suggestionRenderer(tag: "ins" | "del", what: string): MarkRenderer {
  return (mark, doc) => {
    const el = doc.createElement(tag);
    const id = mark.attrs?.suggestion;
    if (isReviewId(id)) el.setAttribute("data-suggestion", id);
    el.setAttribute("aria-description", `Suggested ${what} by ${authorName(mark.attrs?.author)}`);
    return el;
  };
}

/** Renderers for the comment, insertion and deletion marks. Text inside stays ordinary, editable text. */
export const reviewMarkRenderers: Readonly<Record<string, MarkRenderer>> = {
  [COMMENT_MARK]: (mark, doc) => {
    const el = doc.createElement("span");
    const thread = mark.attrs?.thread;
    if (isReviewId(thread)) el.setAttribute("data-comment-thread", thread);
    el.setAttribute("aria-description", "Commented text");
    return el;
  },
  [INSERTION_MARK]: suggestionRenderer("ins", "insertion"),
  [DELETION_MARK]: suggestionRenderer("del", "deletion"),
};

const rank: Readonly<Record<string, number>> = { [COMMENT_MARK]: 1, [INSERTION_MARK]: 2, [DELETION_MARK]: 3 };

/** The marks in the order they nest: other marks outermost, then comment, insertion, deletion. Equal ranks keep their order. */
export function nestingOrder(marks: readonly Mark[]): readonly Mark[] {
  if (!marks.some((mark) => Object.hasOwn(rank, mark.type))) return marks;
  const rankOf = (mark: Mark) => (Object.hasOwn(rank, mark.type) ? rank[mark.type]! : 0);
  return marks.map((mark, index) => ({ mark, index })).sort((a, b) => rankOf(a.mark) - rankOf(b.mark) || a.index - b.index).map((entry) => entry.mark);
}
