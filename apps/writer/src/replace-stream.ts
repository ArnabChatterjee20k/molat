// A rewrite or shorten answer arriving inside one text block as a suggestion: the words being replaced
// are struck through right away, and the new words grow after them as they stream in. No DOM.
import { COMMENT_MARK, DELETION_MARK, fail, findBlock, findSuggestions, INSERTION_MARK, isTextRun, normalizeContent, ok, contentText, createBlockId, sliceContent } from "@molat/engine";
import type { Actor, Attrs, BlockId, EditorController, Operation, Result } from "@molat/engine";
import { checkLimits } from "./check-result.ts";
import { createPieceCleaner } from "./plain-text.ts";

/** The words to replace: [from, to) of one text block. */
export interface ReplacementTarget {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
}

/** A suggested replacement that is still being written. */
export interface SuggestedReplacement {
  /** The suggestion id of the struck words and the new words. */
  readonly suggestion: string;
  /** Adds the next piece of the new text. The text is untrusted: line breaks become spaces, control characters, U+FFFC and lone surrogates are dropped, and more than `maxReplacementChars` in all fails. */
  push(text: string): Result;
  /** Ends the text. Fails, and takes the suggestion out, when nothing was written. */
  finish(): Result;
  /** Takes the whole suggestion out, so the block is as before. Not an undo step: undo cannot bring it back. */
  cancel(): Result;
}

/** The most new text a replacement takes: the cap a check edit has, or twice the words replaced when that is more (never over 20,000). */
export function maxReplacementChars(replacedChars: number): number {
  return Math.min(20_000, Math.max(checkLimits.maxReplaceChars, 2 * replacedChars));
}

function authorAttrs(actor: Actor): Attrs {
  return { kind: actor.kind, id: actor.id, ...(actor.model !== undefined ? { model: actor.model } : {}), ...(actor.runId !== undefined ? { runId: actor.runId } : {}) };
}

/** Where the suggestion's text ends in the block, or null when none of it is left. */
function endOfSuggestion(controller: EditorController, blockId: BlockId, suggestion: string): number | null {
  let offset = 0;
  let end: number | null = null;
  for (const inline of findBlock(controller.doc, blockId)?.content ?? []) {
    const length = isTextRun(inline) ? inline.text.length : 1;
    offset += length;
    if (inline.marks?.some((mark) => (mark.type === INSERTION_MARK || mark.type === DELETION_MARK) && mark.attrs?.suggestion === suggestion)) end = offset;
  }
  return end;
}

/**
 * Takes a suggested replacement out of the text: its new words go and the struck ones are as before. Not an undo
 * step: undo cannot bring it back.
 */
export function takeOutReplacement(controller: EditorController, suggestion: string, actor: Actor): Result {
  const found = findSuggestions(controller.doc).find((candidate) => candidate.id === suggestion);
  if (!found) return ok();
  const ops: Operation[] = [];
  // From the end of the document backwards, so earlier offsets stay right.
  for (const range of [...found.insertions].reverse()) ops.push({ type: "remove_inline", blockId: range.blockId, offset: range.from, length: range.to - range.from });
  for (const range of found.deletions) {
    const struck = sliceContent(findBlock(controller.doc, range.blockId)?.content ?? [], range.from, range.to);
    const mark = struck.flatMap((inline) => inline.marks ?? []).find((candidate) => candidate.type === DELETION_MARK && candidate.attrs?.suggestion === suggestion);
    ops.push({ type: "remove_mark", blockId: range.blockId, from: range.from, to: range.to, markType: DELETION_MARK, attrs: mark?.attrs ?? { suggestion } });
  }
  const removed = controller.apply({ ops, actor, addToHistory: false });
  return removed.ok ? ok() : removed;
}

/**
 * Strikes through `target` as a suggestion by `actor` and returns the handle that writes the new words after
 * it. Fails when the range is empty, outside the block, or already holds a suggestion.
 */
export function startSuggestedReplacement(controller: EditorController, target: ReplacementTarget, actor: Actor): Result<SuggestedReplacement> {
  const block = findBlock(controller.doc, target.blockId);
  if (!block?.content) return fail("not_a_text_block", "There is no text block to rewrite.", "Put the caret in a paragraph or a heading.");
  const length = contentText(block.content).length;
  if (!(target.from >= 0 && target.from < target.to && target.to <= length)) return fail("empty_range", "There is no text to rewrite.", "Select some words, or put the caret in a block with text.");
  const covered = sliceContent(block.content, target.from, target.to);
  if (covered.some((inline) => inline.marks?.some((mark) => mark.type === INSERTION_MARK || mark.type === DELETION_MARK))) {
    return fail("overlaps_suggestion", "These words already have a suggestion.", "Accept or reject it first.");
  }
  const suggestion = "s" + createBlockId();
  const author = authorAttrs(actor);
  // The new words are written like the first words they replace, minus anchors that belong to the old text.
  const marks = (covered[0]?.marks ?? []).filter((mark) => mark.type !== COMMENT_MARK);
  const struck = controller.apply({ ops: [{ type: "add_mark", blockId: target.blockId, from: target.from, to: target.to, mark: { type: DELETION_MARK, attrs: { suggestion, author } } }], actor });
  if (!struck.ok) return struck;
  let isWritten = false;
  let writtenChars = 0;
  const cleaner = createPieceCleaner();
  const maxChars = maxReplacementChars(target.to - target.from);

  const handle: SuggestedReplacement = {
    suggestion,
    push(text) {
      const piece = cleaner.clean(text);
      // Nothing is written until there is a word, so an answer that starts with a line break has no leading space.
      if (piece === "" || (!isWritten && piece.trim() === "")) return ok();
      if (writtenChars + piece.length > maxChars) return fail("too_long", `The new text is longer than ${maxChars} characters.`, "Run the command on a shorter text.");
      const offset = endOfSuggestion(controller, target.blockId, suggestion);
      if (offset === null) return fail("suggestion_gone", "The suggestion was accepted or rejected while it was being written.", "Run the command again.");
      const inlines = normalizeContent([{ text: piece, marks: [...marks, { type: INSERTION_MARK, attrs: { suggestion, author } }] }]);
      const applied = controller.apply({ ops: [{ type: "insert_inline", blockId: target.blockId, offset, inlines }], actor, joinPreviousStep: true });
      if (!applied.ok) return applied;
      isWritten = true;
      writtenChars += piece.length;
      return ok();
    },
    finish() {
      if (isWritten) return ok();
      handle.cancel();
      return fail("empty_answer", "The model returned no text.", "Run the command again.");
    },
    cancel: () => takeOutReplacement(controller, suggestion, actor),
  };
  return ok(handle);
}
