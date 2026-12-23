// Text that was there before a suggestion, and that two changes at once left in a line suggested as new (#786).
import { peekBlock } from "./doc-index.ts";
import { inlineLength } from "./inline.ts";
import type { Actor, BlockId, Doc, Inline } from "./model.ts";
import type { Result } from "./operation.ts";
import { INSERTION_MARK, type TextRange } from "./review.ts";
import { finishDraft, startDraft, type AppliedTransaction, type EditorState } from "./state.ts";
import { insertedAround, keepText } from "./suggest.ts";

/** Where text is that a remote change took over from another block. */
export interface MovedText extends TextRange {
  /** The block it was in before the change. */
  readonly source: BlockId;
}

const repairActor: Actor = { kind: "system", id: "suggestion-repair" };

/**
 * Keeps text that `moved` into suggested new blocks out of their suggestion, as joining it to them directly does:
 * the rest of the line becomes the suggested text, and rejecting leaves what was there `before` the change. Text that
 * was new with the same suggestion before, or carries its mark, stays part of it. Not added to undo history.
 */
export function keepMovedText(state: EditorState, before: Doc, moved: readonly MovedText[]): Result<AppliedTransaction> {
  const d = startDraft(state, repairActor);
  const was = startDraft({ ...state, doc: before }, repairActor);
  const byBlock = new Map<BlockId, MovedText[]>();
  for (const text of moved) {
    const texts = byBlock.get(text.blockId);
    if (texts) texts.push(text);
    else byBlock.set(text.blockId, [text]);
  }
  for (const [blockId, texts] of byBlock) {
    const inserted = insertedAround(d, blockId);
    const content = inserted && peekBlock(d.run.view, blockId)?.content;
    if (!inserted || !content) continue;
    const { suggestion } = inserted.suggestion!;
    const kept = texts.filter(({ source }) => insertedAround(was, source)?.suggestion!.suggestion !== suggestion);
    if (!hasUnmarkedText(content, kept)) continue;
    const result = keepText(d, blockId, inserted, kept);
    if (!result.ok) return result;
  }
  return finishDraft(d, { transaction: { actor: repairActor, addToHistory: false } });
}

/** Whether any text at `ranges` (in order) has no insertion mark. */
function hasUnmarkedText(content: readonly Inline[], ranges: readonly TextRange[]): boolean {
  let at = 0;
  let next = 0;
  for (const inline of content) {
    const end = at + inlineLength(inline);
    while (next < ranges.length && ranges[next]!.to <= at) next++;
    if (next < ranges.length && ranges[next]!.from < end && !inline.marks?.some((mark) => mark.type === INSERTION_MARK)) return true;
    at = end;
  }
  return false;
}
