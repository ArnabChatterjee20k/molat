// Reads the text a comment thread belongs to: what a selection quotes, which threads a caret is in,
// and where a thread's words are (or were). Pure functions of a document; no DOM.
import { commentLimits, type CommentAnchor } from "@molat/backend";
import {
  COMMENT_MARK,
  contentLength,
  contentText,
  findCommentThreads,
  isReviewId,
  isTextRun,
  sliceContent,
  textBlocks,
  type BlockId,
  type Doc,
  type Point,
  type Selection,
} from "@molat/engine";
import { blockText, findBlock } from "./doc-reading.ts";

/** The words a selection covers, and the block it starts in: what a new thread is anchored to. Both are cut to what a comment store takes. */
export function quoteSelection(doc: Doc, selection: Selection): CommentAnchor | null {
  if (selection.kind !== "text") return null;
  const { anchor, head } = selection;
  const pieces: string[] = [];
  let length = 0;
  let startBlock: BlockId | null = null;
  // The block the selection ends in, once it started in another one.
  let end: Point | null = null;
  for (const block of textBlocks(doc)) {
    const content = block.content!;
    const total = contentLength(content);
    const clamp = (offset: number) => Math.min(Math.max(offset, 0), total);
    const take = (from: number, to: number) => {
      const text = contentText(sliceContent(content, from, to)).replace(/￼/g, "");
      pieces.push(text);
      length += text.length;
    };
    if (end === null) {
      const isAnchor = block.id === anchor.blockId;
      const isHead = block.id === head.blockId;
      if (!isAnchor && !isHead) continue;
      startBlock = block.id;
      if (isAnchor && isHead) {
        take(clamp(Math.min(anchor.offset, head.offset)), clamp(Math.max(anchor.offset, head.offset)));
        break;
      }
      const start = isAnchor ? anchor : head;
      end = isAnchor ? head : anchor;
      take(clamp(start.offset), total);
    } else if (block.id === end.blockId) {
      take(0, clamp(end.offset));
      end = null;
      break;
    } else {
      take(0, total);
    }
    // Enough for a quote: the rest of a long selection isn't read.
    if (length > commentLimits.maxQuoteChars) break;
  }
  if (startBlock === null) return null;
  return { quote: truncate(pieces.join("\n"), commentLimits.maxQuoteChars), blockId: truncate(startBlock, commentLimits.maxBlockIdChars) };
}

/** At most `max` UTF-16 code units, without cutting a surrogate pair in two. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The ids of the threads whose text a caret is in or right at the edge of, in the order they appear in its block. */
export function commentThreadsAt(doc: Doc, point: Point): string[] {
  const ids = new Set<string>();
  let offset = 0;
  for (const inline of findBlock(doc, point.blockId)?.content ?? []) {
    const length = isTextRun(inline) ? inline.text.length : 1;
    if (point.offset >= offset && point.offset <= offset + length) {
      for (const mark of inline.marks ?? []) {
        const thread = mark.attrs?.["thread"];
        if (mark.type === COMMENT_MARK && isReviewId(thread)) ids.add(thread);
      }
    }
    offset += length;
    if (offset > point.offset) break;
  }
  return [...ids];
}

/** The text of a thread anchored in the document, from the start of its first range to the end of its last; null when no mark carries the id. */
export function threadSelection(doc: Doc, thread: string): Selection | null {
  const ranges = findCommentThreads(doc).find((found) => found.thread === thread)?.ranges;
  const first = ranges?.[0];
  const last = ranges?.at(-1);
  if (!first || !last) return null;
  return { kind: "text", anchor: { blockId: first.blockId, offset: first.from }, head: { blockId: last.blockId, offset: last.to } };
}

/**
 * Where a thread whose mark is gone was: its quoted words, when they are still in the block it started in,
 * else the start of that block. Null when the block is gone too.
 */
export function detachedSelection(doc: Doc, anchor: CommentAnchor): Selection | null {
  const block = findBlock(doc, anchor.blockId);
  if (!block?.content) return null;
  const at = anchor.quote === "" ? -1 : blockText(block).indexOf(anchor.quote);
  const from = Math.max(at, 0);
  const to = at < 0 ? 0 : at + anchor.quote.length;
  return { kind: "text", anchor: { blockId: block.id, offset: from }, head: { blockId: block.id, offset: to } };
}
