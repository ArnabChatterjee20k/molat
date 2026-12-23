import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, isReviewId, type Mark } from "@molat/engine";
import { authorName, type AuthorNames } from "./author-names.ts";
import type { MarkRenderer } from "./render.ts";

/** How to write each element's description again, for when its author's name changes. */
const descriptions = new WeakMap<Element, () => string>();

/** Describes an element that shows a suggestion. `describeAgain` writes it anew. */
export function describeSuggestion(el: Element, description: () => string): void {
  descriptions.set(el, description);
  el.setAttribute("aria-description", description());
}

/** Writes every suggestion's description under `root` again, with the names known now. */
export function describeAgain(root: ParentNode): void {
  for (const el of root.querySelectorAll("[aria-description]")) {
    const description = descriptions.get(el)?.();
    if (description !== undefined && el.getAttribute("aria-description") !== description) el.setAttribute("aria-description", description);
  }
}

/** "by Ada", for a description. */
export function byAuthor(author: unknown, names?: AuthorNames | null): string {
  return `by ${authorName(author, names) ?? "unknown author"}`;
}

function suggestionRenderer(tag: "ins" | "del", what: string, names?: AuthorNames): MarkRenderer {
  return (mark, doc) => {
    const el = doc.createElement(tag);
    const id = mark.attrs?.suggestion;
    if (isReviewId(id)) el.setAttribute("data-suggestion", id);
    const author = mark.attrs?.author;
    describeSuggestion(el, () => `Suggested ${what} ${byAuthor(author, names)}`);
    return el;
  };
}

/** Renderers for insertion and deletion marks whose descriptions name authors as `names` does. */
export function suggestionMarkRenderers(names?: AuthorNames): Readonly<Record<string, MarkRenderer>> {
  return { [INSERTION_MARK]: suggestionRenderer("ins", "insertion", names), [DELETION_MARK]: suggestionRenderer("del", "deletion", names) };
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
  ...suggestionMarkRenderers(),
};

const rank: Readonly<Record<string, number>> = { [COMMENT_MARK]: 1, [INSERTION_MARK]: 2, [DELETION_MARK]: 3 };

/** The marks in the order they nest: other marks outermost, then comment, insertion, deletion. Equal ranks keep their order. */
export function nestingOrder(marks: readonly Mark[]): readonly Mark[] {
  if (!marks.some((mark) => Object.hasOwn(rank, mark.type))) return marks;
  const rankOf = (mark: Mark) => (Object.hasOwn(rank, mark.type) ? rank[mark.type]! : 0);
  return marks.map((mark, index) => ({ mark, index })).sort((a, b) => rankOf(a.mark) - rankOf(b.mark) || a.index - b.index).map((entry) => entry.mark);
}
