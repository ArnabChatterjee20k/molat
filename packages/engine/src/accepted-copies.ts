// Text of a suggested drag that one person accepted while someone else took the drag back: both deletions together
// take it away at both places (#1317). These find the copy an accept kept, and put it back.
import { Abort, step } from "./command-draft.ts";
import { deleteRange } from "./commands.ts";
import { contentBetween } from "./content-between.ts";
import type { Schema } from "./create-schema.ts";
import { blockOf, compareBlocks, findBlock, findPlace, previousTextBlock } from "./doc-index.ts";
import { actorKey, historyOf, logRange } from "./history.ts";
import { contentLength, inlineLength, sliceContent } from "./inline.ts";
import { insertContentAt, readSlice } from "./insert-content.ts";
import type { Actor, Block, Doc, Inline, Mark, Point } from "./model.ts";
import type { Operation, Result } from "./operation.ts";
import { fail, ok } from "./result.ts";
import { DELETION_MARK, INSERTION_MARK } from "./review.ts";
import { mapPoint, mapSelectionThrough } from "./selection.ts";
import { finishDraft, startDraft, type AppliedTransaction, type EditorState } from "./state.ts";

export interface TextSpan {
  readonly from: Point;
  readonly to: Point;
}

/** Text that a suggested drag put in, at a place in the document after it was accepted. */
export interface AcceptedCopy extends TextSpan {
  /** The marks that struck it where it was. The rest of a line that moved along with it has a mark of its own. */
  readonly struck: readonly Mark[];
}

/** How often a copy is compared with struck text, when it isn't all of one suggestion. */
const MAX_COMPARISONS = 100_000;

/** An actor for each suggestion, so what was put back for it can be found and taken out again. It's in no one else's undo. */
const actorFor = (suggestion: string): Actor => ({ kind: "system", id: `suggestion-repair:${suggestion}` });

const lettersOf = (content: readonly Inline[]): string => content.map((inline) => ("text" in inline ? inline.text : "\ufffc")).join("");

const markOf = (inline: Inline, type: string): Mark | undefined => inline.marks?.find((mark) => mark.type === type);
const idOf = (mark: Mark | undefined): string => String(mark?.attrs?.suggestion ?? "");

/** What `ops`, which accept suggestions in `before`, keep of drags: inserted text that reads the same as text they delete. The marks of one drag's two places have different suggestion ids, so only the letters tell that they belong together. */
export function acceptedCopies(before: Doc, ops: readonly Operation[]): AcceptedCopy[] {
  const deleted = new Map<string, { readonly struck: Mark | undefined; letters: string }>();
  const kept = new Set<string>();
  const keptBlocks = new Set<string>();
  for (const op of ops) {
    if (op.type === "remove_inline") {
      for (const inline of op.removed ?? []) {
        const struck = markOf(inline, DELETION_MARK);
        if (struck) deleted.set(idOf(struck), { struck, letters: "" });
      }
    }
    // A whole line struck between others has no mark of its own, and goes by theirs.
    else if (op.type === "remove_block" && op.removed?.block.suggestion?.kind === "remove") {
      const { suggestion } = op.removed.block.suggestion;
      if (!deleted.has(suggestion)) deleted.set(suggestion, { struck: undefined, letters: "" });
    } else if (op.type === "remove_mark" && op.markType === INSERTION_MARK) for (const { mark } of op.removed ?? []) kept.add(idOf(mark));
    else if (op.type === "set_block" && op.suggestion === null && ["insert", "split"].includes(op.previous?.suggestion?.kind ?? "")) keptBlocks.add(op.blockId);
  }
  if (deleted.size === 0 || (kept.size === 0 && keptBlocks.size === 0)) return [];

  const copies: (TextSpan & { readonly letters: string })[] = [];
  let open: { readonly from: Point; to: Point; letters: string; newWith?: string | undefined } | undefined;
  const close = (): void => {
    if (open !== undefined && open.letters !== "") copies.push(open);
    open = undefined;
  };
  let end: Point | undefined;
  const pending = before.blocks.map((block) => ({ block, isNew: false, removedBy: "", newWith: undefined as string | undefined })).reverse();
  while (pending.length > 0) {
    const { block, ...around } = pending.pop()!;
    const suggestion = block.suggestion;
    const isSplit = suggestion?.kind === "split" && keptBlocks.has(block.id);
    const isNew = !isSplit && (around.isNew || keptBlocks.has(block.id));
    const removedBy = suggestion?.kind === "remove" ? suggestion.suggestion : around.removedBy;
    const newWith = keptBlocks.has(block.id) ? suggestion?.suggestion : around.newWith;
    for (const child of [...(block.children ?? [])].reverse()) pending.push({ block: child, isNew, removedBy, newWith });
    if (block.content === undefined) continue;
    const isNewLine = isNew || isSplit;
    // A new line goes on with the copy, or starts one at the end of the line before it. Next to it can be another drag's.
    // New items never go on with text put in the one before them.
    if (!isNewLine || (open && open.newWith !== newWith && (open.newWith !== undefined || around.newWith !== undefined))) close();
    if (isNewLine && end !== undefined) open ??= { from: end, to: end, letters: "" };
    let offset = 0;
    if (open !== undefined) {
      open.to = { blockId: block.id, offset };
      open.newWith ??= newWith;
    }
    for (const inline of block.content) {
      const letters = lettersOf([inline]);
      const gone = deleted.get(removedBy || idOf(markOf(inline, DELETION_MARK)));
      if (gone) gone.letters += letters;
      const start = offset;
      offset += inlineLength(inline);
      if (isNew || kept.has(idOf(markOf(inline, INSERTION_MARK)))) {
        open ??= { from: { blockId: block.id, offset: start }, to: { blockId: block.id, offset: start }, letters: "" };
        open.letters += letters;
        open.to = { blockId: block.id, offset };
      } else close();
    }
    end = { blockId: block.id, offset };
  }
  close();

  const byLetters = new Map<string, (Mark | undefined)[]>();
  for (const { struck, letters } of deleted.values()) {
    const same = byLetters.get(letters);
    if (same) same.push(struck);
    else if (letters !== "") byLetters.set(letters, [struck]);
  }
  let comparisons = 0;
  return copies.flatMap((copy) => {
    const struck: (Mark | undefined)[] = [];
    for (let rest = copy.letters; rest !== ""; ) {
      let next = byLetters.has(rest) ? rest : undefined;
      if (next === undefined) for (const letters of byLetters.keys()) if (++comparisons > MAX_COMPARISONS || rest.startsWith(letters)) { next = letters; break; }
      if (next === undefined || comparisons > MAX_COMPARISONS) return [];
      struck.push(byLetters.get(next)!.shift());
      if (byLetters.get(next)!.length === 0) byLetters.delete(next);
      rest = rest.slice(next.length);
    }
    const marks = struck.filter((mark) => mark !== undefined);
    const span = followSpan(copy, ops);
    return span && marks.length > 0 ? [{ struck: marks, ...span }] : [];
  });
}

/** Where a span is after `ops`; null when the lines it starts and ends in are gone. Text put in at either end isn't in it. */
export function followSpan({ from, to }: TextSpan, ops: readonly Operation[]): TextSpan | null {
  // The line before it can be gone with another drag that went there.
  const start = followPoint(from, ops, 1) ?? followPoint(to, ops, 1);
  // With the block it ends in gone, what followed it there may have been put back at the start.
  const end = start && (followPoint(to, ops, -1) ?? followPoint(from, ops, -1));
  return start && end && { from: start, to: end };
}

function followPoint(point: Point, ops: readonly Operation[], bias: -1 | 1): Point | null {
  let at: Point | null = point;
  for (const op of ops) at &&= mapPoint(at, op.type === "remove_block" ? { op, removedIds: idsIn(op.removed?.block) } : { op }, bias);
  return at;
}

function idsIn(block: Block | undefined): Set<string> {
  const ids = new Set<string>();
  const pending = block ? [block] : [];
  while (pending.length > 0) {
    const next = pending.pop()!;
    ids.add(next.id);
    for (const child of next.children ?? []) pending.push(child);
  }
  return ids;
}

/** The letters between two points, without line breaks. */
function lettersBetween(schema: Schema, doc: Doc, { from, to }: TextSpan): string {
  return lettersIn(contentBetween(doc.blocks, from, to, schema) ?? []);
}

function lettersIn(blocks: readonly Block[]): string {
  let letters = "";
  const pending = [...blocks].reverse();
  while (pending.length > 0) {
    const { content, children } = pending.pop()!;
    letters += lettersOf(content ?? []);
    for (const child of [...(children ?? [])].reverse()) pending.push(child);
  }
  return letters;
}

/**
 * The blocks of a drag to put in again, as accepted: without what is left of its suggestion. A drag into a list
 * went in as items of their own: it touches the ones around it, and holds nothing of them.
 */
function dragged({ doc, from, to }: TextSpan & { readonly doc: Doc }, suggestion: string, schema: Schema): Block[] | null {
  const lengthOf = (id: string): number => contentLength(findBlock(doc, id)?.content ?? []);
  const touched = new Set<string>();
  const parentOf = (id: string | null | undefined): string | null | undefined => id && findPlace(doc, id)?.parentId;
  const listId = parentOf(parentOf(from.blockId));
  const isInList = !!listId && schema.blocks.get(findBlock(doc, listId)!.type)?.list === true;
  if (isInList && from.blockId !== to.blockId && from.offset === lengthOf(from.blockId)) {
    touched.add(from.blockId);
    if (to.offset === 0 && lengthOf(to.blockId) > 0) touched.add(to.blockId);
  }
  for (const id of touched) {
    const parentId = parentOf(id);
    if (parentId && findBlock(doc, parentId)!.children!.every((child) => touched.has(child.id))) touched.add(parentId);
  }
  const accepted = ({ suggestion: pending, ...block }: Block): Block => ({
    ...block,
    ...(pending && pending.suggestion !== suggestion ? { suggestion: pending } : {}),
    ...(block.content ? { content: block.content.map((inline) => (inline.marks ? { ...inline, marks: inline.marks.filter((mark) => mark.type !== INSERTION_MARK || idOf(mark) !== suggestion) } : inline)) } : {}),
    ...(block.children ? { children: block.children.map(accepted) } : {}),
  });
  return contentBetween(doc.blocks, from, to, schema, () => true, touched)?.map(accepted) ?? null;
}

/**
 * Puts the text of a suggested drag that was at `was` in an earlier doc in the place of what is left of it at `span`.
 * Changes nothing when nothing is missing.
 */
export function putDragBack(state: EditorState, suggestion: string, { from, to }: TextSpan, was: TextSpan & { readonly doc: Doc }): Result<AppliedTransaction> {
  const d = startDraft(state, actorFor(suggestion));
  const isEmpty = from.blockId === to.blockId ? from.offset >= to.offset : compareBlocks(d.run.view, from.blockId, to.blockId) >= 0;
  const left = isEmpty ? "" : lettersBetween(state.schema, state.doc, { from, to });
  const blocks = left !== lettersBetween(state.schema, was.doc, was) && dragged(was, suggestion, state.schema);
  try {
    if (blocks && !isEmpty) deleteRange(d, from, to);
    // Text that the change put here is after the place when it was after the text.
    if (blocks) insertContentAt(d, { ...readSlice({ blocks }), isMoved: true }, isEmpty ? to : from);
  } catch (error) {
    if (error instanceof Abort) return { ok: false, error: error.error };
    throw error;
  }
  if (state.selection) d.selection = mapSelectionThrough(state.selection, d.run.applied);
  const applied = finishDraft(d, { transaction: { actor: d.actor, addToHistory: false } });
  if (!applied.ok || d.run.applied.length === 0) return applied;
  // Not recorded as a new edit: then an undo by whoever accepted wouldn't know this as the text they accepted.
  const { history, selection } = applied.value.state;
  const putBack = { start: state.history.length, end: history.length, selection, time: 0 };
  const actors = new Map(history.actors).set(actorKey(d.actor), { undo: [putBack], redo: [] });
  return ok({ ...applied.value, state: { ...applied.value.state, history: { ...history, actors } } });
}

/**
 * Takes out what `putDragBack` put in for a suggestion, because the text is there without it. Unlike an undo, it doesn't bring
 * back the rest of a line that moved along: whoever else put the drag back moved it too. So `isMadeAgain`, for a drag that
 * someone made again instead, refuses when a line moved. It also refuses when something of it was changed since.
 */
export function takeDragOut(state: EditorState, suggestion: string, isMadeAgain: boolean): Result<AppliedTransaction> {
  const actor = actorFor(suggestion);
  const d = startDraft(state, actor);
  const { history } = state;
  const putBack = historyOf(history, actor).undo[0];
  const changed = fail("command_not_applicable", "The text put back for this suggestion was changed since.");
  if (!putBack || putBack.start < history.log.base) return changed;
  const own = logRange(history, putBack.start, putBack.end).map(({ applied }) => applied);
  if (isMadeAgain && own.some(({ op }) => op.type === "remove_inline")) return changed;
  const since = logRange(history, putBack.start).map(({ applied }) => applied);
  try {
    for (let i = own.length - 1; i >= 0; i--) {
      const { op } = own[i]!;
      // Later edits, then what this took out so far.
      const now = (point: Point, bias: -1 | 1): Point | null => [...since.slice(i + 1), ...d.run.applied].reduce<Point | null>((at, applied) => at && mapPoint(at, applied, bias), point);
      if (op.type === "insert_inline") {
        const from = now({ blockId: op.blockId, offset: op.offset }, 1);
        const to = now({ blockId: op.blockId, offset: op.offset + contentLength(op.inlines) }, -1);
        const content = from && to && from.blockId === to.blockId && blockOf(d.run.view, from.blockId)?.content;
        if (!content || lettersOf(sliceContent(content, from.offset, to.offset)) !== lettersOf(op.inlines)) return changed;
        step(d, { type: "remove_inline", blockId: from.blockId, offset: from.offset, length: to.offset - from.offset });
      } else if (op.type === "insert_block") {
        const block = blockOf(d.run.view, op.block.id);
        if (!block || lettersIn([block]) !== lettersIn([op.block])) return changed;
        step(d, { type: "remove_block", blockId: block.id });
      } else if (op.type === "split_block") {
        // Into the line before it, which can be another than it was split off from.
        const line = previousTextBlock(d.run.view, op.newBlockId);
        if (!line) return changed;
        step(d, { type: "merge_block", blockId: op.newBlockId, intoBlockId: line.id });
      }
    }
  } catch (error) {
    if (error instanceof Abort) return { ok: false, error: error.error };
    throw error;
  }
  if (state.selection) d.selection = mapSelectionThrough(state.selection, d.run.applied);
  return finishDraft(d, { transaction: { actor, addToHistory: false } });
}
