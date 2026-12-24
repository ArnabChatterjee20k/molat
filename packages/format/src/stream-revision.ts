// The operations that give links of a streamed answer the address that came after them. No DOM.
import { findBlock, findPlace, INSERTION_MARK, isTextRun } from "@molat/engine";
import type { Attrs, Block, BlockId, BlockSuggestion, Doc, Inline, Operation, TextRun } from "@molat/engine";
import { type BlockEdit, isSameBlock } from "./markdown/stream-references.ts";
import { append } from "./append.ts";
import { lengthOf, shorteningOps } from "./shortening.ts";
import { isSameValue } from "./same-value.ts";

/** Neighbours that others take the place of, from `index` on. Those with the same id stay. */
export interface ReplacedBlocks {
  readonly parentId: BlockId | null;
  readonly index: number;
  readonly before: readonly BlockId[];
  readonly after: readonly Block[];
}

/** What becomes of an edit in this document. */
export type PlannedEdit =
  | { readonly state: "possible"; readonly ops: readonly Operation[]; readonly replaces?: ReplacedBlocks }
  /** Someone changed what it would change. */
  | { readonly state: "changed" }
  /** What it would change isn't in the document. */
  | { readonly state: "gone" };

/**
 * Plans an edit. Of edits planned together, the ones that replace blocks are to be applied from the last `index` to the
 * first. A line that is left without text goes, unless `isInUse` says that someone is in it.
 */
export function planEdit(doc: Doc, edit: BlockEdit, isInUse: (id: BlockId) => boolean): PlannedEdit {
  if (edit.type === "content") {
    const block = findBlock(doc, edit.blockId);
    if (!block) return { state: "gone" };
    if (block.type !== edit.blockType || !isSameValue(block.content, edit.before)) return { state: "changed" };
    return { state: "possible", ops: contentOps(edit.blockId, edit.before, edit.after, newWith(doc, edit.blockId)) };
  }
  const { before, parentId } = edit;
  const place = before[0] ? findPlace(doc, before[0].id) : undefined;
  // An image that an earlier edit was to put in may be missing, while the text beside it is still there.
  if (!place) return { state: before.some(({ id, content }) => content && findBlock(doc, id)) ? "changed" : "gone" };
  const siblings = place.parentId === null ? doc.blocks : (findBlock(doc, place.parentId)?.children ?? []);
  const held = siblings.slice(place.index, place.index + before.length);
  if (place.parentId !== parentId || held.length !== before.length || !held.every((block, i) => block.id === before[i]!.id && isSameBlock(block, before[i]!))) return { state: "changed" };
  const suggestion = newWith(doc, held[0]!.id);
  const staying = new Set(edit.after.map(({ id }) => id));
  const left = held.filter(({ id }) => !staying.has(id));
  const emptied = left.filter(({ id, content }) => content && isInUse(id)).map((block) => ({ ...block, content: [] }));
  const after = [...edit.after.map((block) => (suggestion ? { ...block, suggestion } : block)), ...emptied];
  const ops: Operation[] = [];
  const contentOf = new Map(held.map(({ id, content }) => [id, content]));
  // The new ones first: a container may not be left empty in between.
  let index = place.index;
  let next = 0;
  for (const block of after) {
    const content = contentOf.get(block.id);
    if (!contentOf.has(block.id)) ops.push({ type: "insert_block", parentId, index: index++, block });
    else {
      // Those that go are still there, before the ones that stay.
      while (held[next]!.id !== block.id) index++, next++;
      index++;
      next++;
      if (content && block.content && !isSameValue(content, block.content)) append(ops, contentOps(block.id, content, block.content, suggestion));
    }
  }
  const stays = new Set(after.map(({ id }) => id));
  for (const { id } of held) if (!stays.has(id)) ops.push({ type: "remove_block", blockId: id });
  return { state: "possible", ops, replaces: { parentId, index: place.index, before: before.map(({ id }) => id), after } };
}

/** The suggestion that a block is new with: its own, or that of the block around it. */
function newWith(doc: Doc, id: BlockId): BlockSuggestion | undefined {
  for (let at: BlockId | null | undefined = id; at; at = findPlace(doc, at)?.parentId) {
    const suggestion = findBlock(doc, at)?.suggestion;
    if (suggestion?.kind === "insert") return suggestion;
  }
  return undefined;
}

/** Changes only what differs, so that carets, comments and words that others add stay with the text around them. */
function contentOps(blockId: BlockId, before: readonly Inline[], after: readonly Inline[], suggestion: BlockSuggestion | undefined): Operation[] {
  return shorteningOps(blockId, before, after) ?? replacingOps(blockId, before, after, suggestion);
}

/** Removes and inserts what differs. */
function replacingOps(blockId: BlockId, before: readonly Inline[], after: readonly Inline[], suggestion: BlockSuggestion | undefined): Operation[] {
  const most = Math.min(before.length, after.length);
  let start = 0;
  let offset = 0;
  while (start < most && isSameValue(before[start], after[start])) offset += lengthOf(before[start++]!);
  let end = 0;
  while (end < most - start && isSameValue(before[before.length - 1 - end], after[after.length - 1 - end])) end++;
  let old = before.slice(start, before.length - end);
  let next = after.slice(start, after.length - end);
  const [first, nextFirst] = [old[0], next[0]];
  if (first && nextFirst && isAlike(first, nextFirst) && isTextRun(nextFirst)) {
    const same = sameStart(first.text, nextFirst.text);
    offset += same;
    old = [...run(first, same), ...old.slice(1)];
    next = [...run(nextFirst, same), ...next.slice(1)];
  }
  const [last, nextLast] = [old.at(-1), next.at(-1)];
  if (last && nextLast && isAlike(last, nextLast) && isTextRun(nextLast)) {
    const same = sameEnd(last.text, nextLast.text);
    old = [...old.slice(0, -1), ...run(last, 0, last.text.length - same)];
    next = [...next.slice(0, -1), ...run(nextLast, 0, nextLast.text.length - same)];
  }
  const length = old.reduce((sum, inline) => sum + lengthOf(inline), 0);
  if (suggestion && next.length > 0) {
    // Text put in a suggested block counts as someone else's, which stays when the block is rejected, unless it comes
    // marked as part of a suggestion. The text of a new block has no such mark, so it goes right after.
    const mark = { type: INSERTION_MARK, attrs: { suggestion: suggestion.suggestion, author: suggestion.author as unknown as Attrs } };
    const marked = next.map((inline) => ({ ...inline, marks: [...(inline.marks ?? []), mark] }));
    const to = offset + next.reduce((sum, inline) => sum + lengthOf(inline), 0);
    return [
      { type: "insert_inline", blockId, offset, inlines: marked },
      { type: "remove_mark", blockId, from: offset, to, markType: INSERTION_MARK },
      ...(length > 0 ? [{ type: "remove_inline", blockId, offset: to, length } as const] : []),
    ];
  }
  return [
    ...(length > 0 ? [{ type: "remove_inline", blockId, offset, length } as const] : []),
    ...(next.length > 0 ? [{ type: "insert_inline", blockId, offset, inlines: next } as const] : []),
  ];
}

/** Whether both are text with the same marks, so part of it can stay. */
function isAlike(a: Inline, b: Inline): a is TextRun {
  return isTextRun(a) && isTextRun(b) && isSameValue(a.marks, b.marks) && isSameValue(a.extra, b.extra);
}

/** Part of a run, or nothing when that part is empty. */
function run(inline: Inline, from: number, to?: number): Inline[] {
  const text = isTextRun(inline) ? inline.text.slice(from, to) : "";
  return text === "" ? [] : [{ ...inline, text } as TextRun];
}

const isLowSurrogate = (text: string, at: number): boolean => (text.charCodeAt(at) & 0xfc00) === 0xdc00;

/** How many characters two texts have in common at the start, without half an emoji. */
function sameStart(a: string, b: string): number {
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return isLowSurrogate(a, same) || isLowSurrogate(b, same) ? same - 1 : same;
}

function sameEnd(a: string, b: string): number {
  let same = 0;
  while (same < a.length && same < b.length && a[a.length - 1 - same] === b[b.length - 1 - same]) same++;
  return same > 0 && isLowSurrogate(a, a.length - same) ? same - 1 : same;
}
