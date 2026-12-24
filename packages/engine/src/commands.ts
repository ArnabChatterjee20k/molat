import type { AppliedOperation } from "./apply-operation.ts";
import { characterAround } from "./edit-content.ts";
import {
  blockOf,
  childIdsOf,
  compareBlocks,
  findBlock,
  firstTextIn,
  isWithin,
  lastTextIn,
  nextBlock,
  nextTextBlock,
  outermostOf,
  peekBlock,
  peekSiblings,
  placeOf,
  previousTextBlock,
  shellOf,
  siblingsOf,
  textBlocks,
  viewOf,
} from "./doc-index.ts";
import { isFormerPlace } from "./former-place.ts";
import type { BlockShell, DocView } from "./doc-index.ts";
import { withoutCancelled } from "./cancelled.ts";
import type { Schema } from "./create-schema.ts";
import { actorKey, dropNext, logEntry, logRange, nextStep, setNextAside } from "./history.ts";
import type { History, HistoryStep } from "./history.ts";
import { invertOperation } from "./apply-operation.ts";
import {
  blockOps,
  followTogether,
  insertionsAddedTo,
  isAffectedByLater,
  LaterTextEdits,
  LongChain,
  PointRebase,
  Rebase,
  spendWork,
  stated,
  subtreeIds,
  replayBothWays,
  withReplayLimits,
  REPLAY_WORK_LIMIT,
} from "./rebase.ts";
import type { ChainLink } from "./rebase.ts";
import {
  contentLength,
  contentText,
  inlineAt,
  inlineLength,
  markEqual,
  sliceContent,
} from "./inline.ts";
import { attrsEqual, ownValue } from "./json.ts";
import { isTextRun } from "./model.ts";
import type {
  Actor,
  Attrs,
  Block,
  BlockId,
  BlockSuggestion,
  Doc,
  Inline,
  Mark,
  Point,
  Selection,
} from "./model.ts";
import type { MolatError, Operation, Result } from "./operation.ts";
import { fail, ok } from "./result.ts";
import {
  COMMENT_MARK,
  DELETION_MARK,
  findBlockSuggestions,
  INSERTION_MARK,
  isReviewId,
  pendingSuggestion,
  reviewSpans,
  withoutSuggestionMarks,
} from "./review.ts";
import type { ReviewSpan, SuggestedBlock, TextRange } from "./review.ts";
import type { BlockSpec } from "./schema.ts";
import type { RunOptions } from "./editor-state.ts";
import {
  caret,
  checkSelectionIn,
  mapPoint,
  orderedRange,
  pointsEqual,
  wholeDocSelection,
} from "./selection.ts";
import { Abort, abort, badArgs, block, notApplicable, step, view } from "./command-draft.ts";
import { COLUMN, COLUMNS, isEmptyColumn, MAX_COLUMNS, MIN_COLUMNS } from "./columns.ts";
import { contentBetween, someBlock } from "./content-between.ts";
import {
  copiedTail,
  insertContentAt,
  MAX_INSERT_BLOCKS,
  MAX_INSERT_TEXT,
  readSlice,
  tooLarge,
  type Slice,
} from "./insert-content.ts";
import {
  checkReviewedTextEdit,
  directCommands,
  isStruck,
  endRangeDeletion,
  fitItems,
  addLinesAfter,
  holdKept,
  holdsOnlyRemoved,
  insertedAround,
  isGone,
  isJoinedByTextAfter,
  isOwnSuggestion,
  joinHost,
  joinsFormerPlace,
  keepText,
  keptTextNear,
  liftOut,
  MAX_BLOCK_WORK,
  markAsNew,
  moveLineEnd,
  notNewIn,
  otherInsertionIn,
  putBack,
  removedAround,
  skipDeletedText,
  startRangeDeletion,
  suggestionUnsupported,
} from "./suggest.ts";
import { KeptSince } from "./kept-since.ts";
import { LaterSettings } from "./later-settings.ts";
import type { TextRange as KeptRange } from "./kept-since.ts";
import type { BlockWithSuggestion } from "./suggest.ts";
import { TOGGLE } from "./toggle.ts";
import { hasChangedSinceMarked, removalHash, wasEmptyWhenMarked } from "./removal-changes.ts";
import { insertTableCommand, tableCommands } from "./table-commands.ts";
import { isTableCellType, isTableStructureType } from "./table.ts";
import { addEdit, addOperation, finishDraft, newBlockId, startDraft } from "./state.ts";
import type {
  AppliedTransaction,
  ApplyOptions,
  Draft,
  EditorState,
  SuggestionMode,
} from "./state.ts";
import { lastBlockCopies, leavingText, noteCopiedBlocks, noteCopies, stepCopies } from "./copied-text.ts";
import type { LeavingText } from "./copied-text.ts";
import { TextOrigin } from "./text-origin.ts";
import type { StepCopy } from "./text-origin.ts";

/** Arguments of every built-in command. */
export interface CommandArgs {
  insertText: { readonly text: string };
  /**
   * Puts `text` (one line, or empty to delete) in place of each range, in one undo step. The new text takes the
   * formatting of the first character it replaces, and a range that holds `text` already stays as it is. The ranges are text only and don't overlap, such as those `findText` finds.
   */
  replaceText: { readonly ranges: readonly TextRange[]; readonly text: string };
  deleteBackward: undefined;
  deleteForward: undefined;
  /** A range leaves blocks and atoms the schema doesn't know in place, unless `removesUnknown`: a cut that has put them on the clipboard. While suggesting they always stay. */
  deleteSelection: { readonly removesUnknown?: boolean } | undefined;
  replaceSelectedBlocks: undefined;
  splitBlock: undefined;
  joinBackward: undefined;
  joinForward: undefined;
  toggleMark: { readonly type: string; readonly attrs?: Attrs };
  setMark: { readonly type: string; readonly attrs?: Attrs };
  removeMark: { readonly type: string; readonly attrs?: Attrs };
  /** Makes the selected text blocks, or `blockId`, blocks of `type` with just these `attrs`. */
  setBlockType: { readonly type: string; readonly attrs?: Attrs; readonly blockId?: BlockId };
  toggleList: { readonly type: string };
  /**
   * Puts the selected blocks in a container of `type` with `attrs`, or takes them out of the one they are in. When they are
   * in one with other `attrs`, sets those instead. With `containerId`, acts on that container: sets its attrs, or takes everything out of it.
   * With `nests`, always puts them in a new one, also inside another of the type.
   */
  toggleContainer: { readonly type: string; readonly attrs?: Attrs; readonly containerId?: BlockId; readonly nests?: boolean };
  /**
   * Lays the selected blocks out as the first of `count` columns, or gives the columns around the selection, or `columnsId`,
   * that many. Fewer keeps all text: empty columns go first, then the last ones join the one before. With 1, the layout goes.
   */
  setColumns: { readonly count: number; readonly columnsId?: BlockId };
  /** Ticks or unticks the to-do items of the selection, or `blockId`. Ticks all of them unless all are ticked. */
  toggleChecked: { readonly blockId?: BlockId } | undefined;
  /** Sets these attrs of the block `blockId` and keeps its others. `null` takes an attr off. */
  setBlockAttrs: { readonly blockId: BlockId; readonly attrs: Attrs };
  indent: undefined;
  outdent: undefined;
  insertHardBreak: undefined;
  /** Puts an atom in place of the selection. One put in place of an inline atom of its own type keeps that one's marks. */
  insertAtom: { readonly type: string; readonly attrs?: Attrs };
  /**
   * Blocks to insert at the selection (a paste). Their ids are not kept. See insertContentAt. `isCopied`: they are from
   * `copiedBlocks`, so what the schema doesn't know in them is kept (except while suggesting), and a whole block pasted
   * in an empty default block takes its place.
   */
  insertContent: { readonly blocks: readonly Block[]; readonly isCopied?: boolean };
  /**
   * Moves the text between two points, or with `isCopy` a copy of it, to the caret `to`, as one undo step, and selects
   * it there. Moved text keeps its comments and suggestions; a copy has neither. Refused when `to` is within the text.
   */
  moveContent: { readonly anchor: Point; readonly head: Point; readonly to: Point; readonly isCopy?: boolean };
  selectAll: undefined;
  /** Turns suggestion mode on or off. Only an editor has the mode; see `createEditor`. */
  setSuggesting: { readonly on: boolean };
  acceptSuggestion: { readonly suggestion: string };
  rejectSuggestion: { readonly suggestion: string };
  acceptSuggestions: { readonly suggestions: readonly string[] };
  rejectSuggestions: { readonly suggestions: readonly string[] };
  addComment: { readonly thread: string };
  removeComment: { readonly thread: string };
  insertTable: { readonly rows?: number; readonly columns?: number; readonly headerRow?: boolean } | undefined;
  insertRowBefore: TableCommandArgs;
  insertRowAfter: TableCommandArgs;
  insertColumnBefore: TableCommandArgs;
  insertColumnAfter: TableCommandArgs;
  deleteRow: TableCommandArgs;
  deleteColumn: TableCommandArgs;
  deleteTable: TableCommandArgs;
  mergeCells: { readonly cellIds?: readonly BlockId[] } | undefined;
  splitCell: TableCommandArgs;
  toggleHeaderRow: TableCommandArgs;
  toggleHeaderColumn: TableCommandArgs;
  setColumnWidth: { readonly width: number | null; readonly cellId?: BlockId };
  toggleCaption: TableCommandArgs;
  /** Makes the cell a table lacks at `row` and `column`, counted from 0 as in `tableGrid`, and puts the caret in it. */
  insertCell: { readonly tableId: BlockId; readonly row: number; readonly column: number };
  undo: undefined;
  redo: undefined;
}

/** Table commands act on the cell holding the selection's head, or on `cellId`. */
export type TableCommandArgs = { readonly cellId?: BlockId } | undefined;

export type CommandName = keyof CommandArgs;

function specOf(d: Draft, type: string): BlockSpec | undefined {
  return d.state.schema.blocks.get(type);
}

function lengthOf(d: Draft, id: BlockId): number {
  return contentLength(block(d, id).content ?? []);
}

function parentOf(d: Draft, id: BlockId): BlockId | null {
  return placeOf(view(d), id)?.parentId ?? null;
}

function setCaret(d: Draft, point: Point): void {
  d.selection = caret(point);
}

/** The caret, or null when the selection is a range or blocks. */
function caretOf(d: Draft): Point | null {
  const selection = d.selection;
  if (!selection || selection.kind !== "text" || !pointsEqual(selection.anchor, selection.head)) return null;
  return selection.anchor;
}

function requireCaret(d: Draft): Point {
  const point = caretOf(d);
  if (!point) return notApplicable("This command needs a caret (a collapsed text selection).");
  return point;
}

// Text boundaries: commands never split a surrogate pair, and delete whole grapheme clusters.

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const WINDOW = 64;

function isHigh(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLow(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Moves an offset that sits inside a surrogate pair to the end of the pair. */
function snapOffset(text: string, offset: number): number {
  return offset > 0 && offset < text.length && isHigh(text.charCodeAt(offset - 1)) && isLow(text.charCodeAt(offset)) ? offset + 1 : offset;
}

function splitsPair(text: string, offset: number): boolean {
  return offset > 0 && offset < text.length && isHigh(text.charCodeAt(offset - 1)) && isLow(text.charCodeAt(offset));
}

/** A selection's start and end in document order, widened so neither end splits a surrogate pair. */
function selectedRange(d: Draft, anchor: Point, head: Point): { from: Point; to: Point } {
  const { from, to } = orderedRange(view(d), anchor, head);
  const fromText = textOf(d, from.blockId);
  const toText = to.blockId === from.blockId ? fromText : textOf(d, to.blockId);
  return {
    from: splitsPair(fromText, from.offset) ? { blockId: from.blockId, offset: from.offset - 1 } : from,
    to: splitsPair(toText, to.offset) ? { blockId: to.blockId, offset: to.offset + 1 } : to,
  };
}

function previousBoundary(text: string, offset: number): number {
  if (segmenter) {
    const start = Math.max(0, offset - WINDOW);
    let last = start;
    for (const segment of segmenter.segment(text.slice(start, offset))) last = start + segment.index;
    return last;
  }
  return offset >= 2 && isLow(text.charCodeAt(offset - 1)) && isHigh(text.charCodeAt(offset - 2)) ? offset - 2 : offset - 1;
}

function nextBoundary(text: string, offset: number): number {
  if (segmenter) {
    const first = segmenter.segment(text.slice(offset, Math.min(text.length, offset + WINDOW)))[Symbol.iterator]().next();
    return offset + (first.done ? 1 : first.value.segment.length);
  }
  return offset + 2 <= text.length && isHigh(text.charCodeAt(offset)) && isLow(text.charCodeAt(offset + 1)) ? offset + 2 : offset + 1;
}

// Marks.

function marksAllowed(d: Draft, blockType: string): ReadonlySet<string> | null {
  const allowed = specOf(d, blockType)?.marks;
  return allowed ? new Set(allowed) : null;
}

/** Marks that text typed at `offset` takes from its neighbours. */
function marksAtOffset(state: EditorState, content: readonly Inline[], offset: number): readonly Mark[] {
  const before = offset > 0 ? inlineAt(content, offset - 1) : undefined;
  const after = inlineAt(content, offset);
  const source = before ?? after;
  if (!source?.marks) return [];
  // Typing next to or inside a suggestion is not part of it; suggestion mode marks its own text.
  return withoutSuggestionMarks(source.marks).filter((mark) => {
    if (state.schema.marks.get(mark.type)?.inclusive !== false) return true;
    // A non-inclusive mark (a link) continues inside it, not at its edges.
    return before !== undefined && after !== undefined && (before.marks ?? []).some((m) => markEqual(m, mark)) && (after.marks ?? []).some((m) => markEqual(m, mark));
  });
}

function typingMarks(d: Draft, point: Point): readonly Mark[] {
  const target = block(d, point.blockId);
  const allowed = marksAllowed(d, target.type);
  const stored = d.storedMarks !== undefined ? d.storedMarks : d.state.storedMarks;
  const marks = stored ?? marksAtOffset(d.state, target.content ?? [], point.offset);
  return allowed ? marks.filter((mark) => allowed.has(mark.type)) : marks;
}

function withMark(d: Draft, marks: readonly Mark[], mark: Mark): Mark[] {
  const conflicts = d.state.schema.exclusions.get(mark.type);
  const overlaps = d.state.schema.marks.get(mark.type)?.allowsOverlap === true;
  return [...marks.filter((m) => !conflicts?.has(m.type) && (m.type !== mark.type || (overlaps && !markEqual(m, mark)))), mark];
}

function markMatches(mark: Mark, type: string, attrs: Attrs | undefined): boolean {
  return mark.type === type && (attrs === undefined || attrsEqual(mark.attrs, attrs));
}

function isAttrsArg(value: unknown): value is Attrs | undefined {
  return value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value));
}

function markArg(d: Draft, command: string, args: Record<string, unknown>): Mark {
  const type = args.type;
  if (typeof type !== "string" || !d.state.schema.marks.has(type)) {
    return badArgs(command, `unknown mark ${JSON.stringify(type)}.`, `Pass { type } with one of: ${[...d.state.schema.marks.keys()].join(", ")}.`);
  }
  const attrs = args.attrs;
  if (!isAttrsArg(attrs)) return badArgs(command, "attrs must be an object.", "Pass attrs as a JSON object.");
  return attrs === undefined || Object.keys(attrs).length === 0 ? { type } : { type, attrs };
}

interface Segment {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
}

/** The selected text, one segment per text block. */
function selectedSegments(d: Draft): Segment[] {
  const selection = d.selection;
  const segments: Segment[] = [];
  if (!selection) return segments;
  if (selection.kind === "blocks") {
    const walk = (b: Block): void => {
      if (b.content) segments.push({ blockId: b.id, from: 0, to: contentLength(b.content) });
      for (const child of b.children ?? []) walk(child);
    };
    for (const id of selection.blockIds) {
      const b = blockOf(view(d), id);
      if (b) walk(b);
    }
    return segments;
  }
  const { from, to } = selectedRange(d, selection.anchor, selection.head);
  let current: Block | undefined = block(d, from.blockId);
  while (current) {
    const isFirst = current.id === from.blockId;
    const isLast = current.id === to.blockId;
    segments.push({ blockId: current.id, from: isFirst ? from.offset : 0, to: isLast ? to.offset : contentLength(current.content!) });
    if (isLast) break;
    current = nextTextBlock(view(d), current.id);
  }
  return segments;
}

function rangeHasMark(d: Draft, segments: readonly Segment[], type: string, attrs: Attrs | undefined): boolean {
  let covered = 0;
  for (const segment of segments) {
    // Text in blocks that cannot take the mark (code) neither has nor lacks it.
    const allowed = marksAllowed(d, block(d, segment.blockId).type);
    if (allowed && !allowed.has(type)) continue;
    let pos = 0;
    for (const inline of block(d, segment.blockId).content ?? []) {
      const start = pos;
      pos += isTextRun(inline) ? inline.text.length : 1;
      if (pos <= segment.from || start >= segment.to) continue;
      if (!(inline.marks ?? []).some((mark) => markMatches(mark, type, attrs))) return false;
      covered++;
    }
  }
  return covered > 0;
}

/** Known attrs only: the part of a mark's attrs this schema can read. */
function knownAttrs(d: Draft, mark: Mark): Attrs {
  const specs = d.state.schema.marks.get(mark.type)?.attrs;
  return Object.fromEntries(Object.entries(mark.attrs ?? {}).filter(([name]) => ownValue(specs, name) !== undefined));
}

/**
 * `mark`, or, when the range already has the same mark with attrs this schema doesn't know
 * (and the same known attrs), `mark` with those attrs, so applying it doesn't drop them.
 */
function keepingUnknownAttrs(d: Draft, segment: Segment, mark: Mark): Mark {
  if (!attrsEqual(knownAttrs(d, mark), mark.attrs ?? {})) return mark;
  for (const inline of sliceContent(block(d, segment.blockId).content ?? [], segment.from, segment.to)) {
    for (const existing of inline.marks ?? []) {
      if (existing.type === mark.type && !attrsEqual(existing.attrs, mark.attrs) && attrsEqual(knownAttrs(d, existing), mark.attrs ?? {})) return { ...mark, attrs: existing.attrs! };
    }
  }
  return mark;
}

function setMark(d: Draft, mark: Mark): void {
  const point = caretOf(d);
  if (point) {
    const allowed = marksAllowed(d, block(d, point.blockId).type);
    if (allowed && !allowed.has(mark.type)) return notApplicable(`Mark "${mark.type}" is not allowed here.`);
    d.storedMarks = withMark(d, typingMarks(d, point), mark);
    return;
  }
  let changed = false;
  for (const segment of selectedSegments(d)) {
    if (segment.to <= segment.from) continue;
    const allowed = marksAllowed(d, block(d, segment.blockId).type);
    if (allowed && !allowed.has(mark.type)) continue;
    step(d, { type: "add_mark", blockId: segment.blockId, from: segment.from, to: segment.to, mark: keepingUnknownAttrs(d, segment, mark) });
    changed = true;
  }
  if (!changed) notApplicable(`Mark "${mark.type}" cannot be applied to the selection.`);
}

function removeMark(d: Draft, type: string, attrs: Attrs | undefined): void {
  const point = caretOf(d);
  if (point) {
    d.storedMarks = typingMarks(d, point).filter((mark) => !markMatches(mark, type, attrs));
    return;
  }
  for (const segment of selectedSegments(d)) {
    if (segment.to <= segment.from) continue;
    step(d, { type: "remove_mark", blockId: segment.blockId, from: segment.from, to: segment.to, markType: type, ...(attrs !== undefined ? { attrs } : {}) });
  }
}

// Structure helpers.

/** The list item a block is in (the nearest ancestor-or-self whose parent is a list), with its list. */
function itemOf(d: Draft, id: BlockId): { item: Block; list: Block } | null {
  let current: BlockId | null = id;
  while (current !== null) {
    if (isTextRegion(block(d, current).type)) return null;
    const parentId = parentOf(d, current);
    if (parentId === null) return null;
    const parent = block(d, parentId);
    if (specOf(d, parent.type)?.list) return { item: block(d, current), list: parent };
    current = parentId;
  }
  return null;
}

/** Whether the block is a list item (its parent is a list). */
function isItem(d: Draft, id: BlockId | null): boolean {
  if (id === null) return false;
  const parentId = parentOf(d, id);
  return parentId !== null && specOf(d, shellOf(view(d), parentId)!.type)?.list === true;
}

// Tables: text stays in its cell or caption. Joins, deletes, splits and wraps never cross a
// cell's edge, and never remove, merge or move a row, column or cell (see tableGrid).
// The columns of a layout keep their text the same way.

/** Whether a type is a table cell or a column of a layout: a container whose text stays in it, and that always keeps a line to type in. */
function isPane(type: string): boolean {
  return isTableCellType(type) || type === COLUMN;
}

/** Whether blocks of this type hold text that never moves out of them: a pane, or a table caption. */
function isTextRegion(type: string): boolean {
  return isPane(type) || type === "table_caption";
}

/** The cell, caption or column a block is in (itself, for a caption), or null outside them. */
function regionOf(d: Draft, id: BlockId): BlockId | null {
  for (let current: BlockId | null = id; current !== null; current = parentOf(d, current)) {
    if (isTextRegion(shellOf(view(d), current)!.type)) return current;
  }
  return null;
}

/** Whether a block is there to edit: while suggesting, one suggested for removal (or inside one) counts as gone. */
function isKept(d: Draft, id: BlockId): boolean {
  return blockOf(view(d), id) !== undefined && !(d.suggest && removedAround(view(d), id));
}

/** The children of a container that are there to edit: while suggesting, without those that are gone once the removals suggested are accepted. */
function keptChildren(d: Draft, container: Block): readonly Block[] {
  const children = container.children ?? [];
  return d.suggest ? children.filter((child) => !isGone(child)) : children;
}

/** Leaves a cell holding one empty text block, or a caption empty. */
function clearRegion(d: Draft, id: BlockId): void {
  const region = block(d, id);
  if (region.content) {
    const length = contentLength(region.content);
    if (length > 0) step(d, { type: "remove_inline", blockId: id, offset: 0, length });
    return;
  }
  const children = region.children!;
  const first = children[0];
  let keep: BlockId;
  if (first?.content && specOf(d, first.type)?.kind === "text" && isKept(d, first.id)) {
    keep = first.id;
    const length = contentLength(first.content);
    if (length > 0) step(d, { type: "remove_inline", blockId: keep, offset: 0, length });
  } else {
    keep = newBlockId(d);
    step(d, { type: "insert_block", parentId: id, index: 0, block: { id: keep, type: d.state.schema.defaultBlock, content: [] } });
  }
  for (const child of block(d, id).children!) if (child.id !== keep) step(d, { type: "remove_block", blockId: child.id });
}

/**
 * When a join would cross a cell's edge: an empty block that can go is removed and the caret
 * moves to `target` (the other side), or to the line next to it in a column; otherwise nothing happens. An empty block that is the only
 * way out of a table or columns (right after them at the end of its container, or right before them at
 * its start) stays, and only the caret moves. An empty line suggested to become one with another line is part of that one, so nothing happens there either.
 */
function stopAtRegion(d: Draft, id: BlockId, target: Point | null): void {
  const own = block(d, id);
  const place = placeOf(view(d), id)!;
  const parent = place.parentId === null ? null : block(d, place.parentId);
  if (parent?.type === COLUMN) {
    // The line goes, and the caret stays in its column.
    const line = editableTextNear(d, id, "before") ?? null;
    const isAfterLine = line !== null && isWithin(view(d), line.id, parent.id);
    const next = isAfterLine ? line : editableTextNear(d, id, "after");
    target = next && isWithin(view(d), next.id, parent.id) ? { blockId: next.id, offset: isAfterLine ? lengthOf(d, next.id) : 0 } : null;
  }
  const isOnlyInPane = parent !== null && isPane(parent.type) && parent.children!.length === 1;
  if (!target || contentLength(own.content ?? []) > 0 || isTextRegion(own.type) || isOnlyInPane || (d.suggest && isInJoin(d, own))) return notApplicable("The caret is at the edge of a table cell or column.");
  const siblings = siblingsOf(view(d), place.parentId);
  const isTableOrColumns = (sibling: Block | undefined): boolean => sibling?.type === "table" || sibling?.type === COLUMNS;
  const isLastAfterTable = place.index === siblings.length - 1 && isTableOrColumns(siblings[place.index - 1]);
  const isFirstBeforeTable = place.index === 0 && isTableOrColumns(siblings[1]);
  if (isLastAfterTable || isFirstBeforeTable) {
    setCaret(d, target);
    return;
  }
  step(d, { type: "remove_block", blockId: id });
  removeEmptyAncestors(d, place.parentId);
  setCaret(d, target);
}

/**
 * Removes a container left empty, and the ones around it left empty with it. A cell or column gets an empty line instead,
 * but a column goes when `dropsColumns`: a resolved suggestion took all out of it.
 */
function removeEmptyAncestors(d: Draft, parentId: BlockId | null, dropsColumns = false): void {
  while (parentId !== null) {
    const parent = peekBlock(view(d), parentId);
    // Gone already: a container can itself be the former place of the block that left it.
    if (!parent) return;
    if (d.suggest && parent.children && holdsOnlyRemoved(parent)) {
      // Accepting the removals removes the container too; a cell needs its text block now, to type in.
      if (removedAround(view(d), parentId)) return;
      if (isPane(parent.type)) {
        step(d, { type: "insert_block", parentId, index: 0, block: { id: newBlockId(d), type: d.state.schema.defaultBlock, content: [] } });
        return;
      }
      parentId = parentOf(d, parentId);
      continue;
    }
    if ((parent.children?.length ?? 1) > 0) return;
    if (isPane(parent.type) && !(dropsColumns && parent.type === COLUMN)) {
      // A cell always keeps a text block, so the grid has no gap.
      step(d, { type: "insert_block", parentId, index: 0, block: { id: newBlockId(d), type: d.state.schema.defaultBlock, content: [] } });
      return;
    }
    const next = parentOf(d, parentId);
    step(d, { type: "remove_block", blockId: parentId });
    parentId = next;
  }
}

/** Removes marks and atoms a block type does not allow, so content can move into it. */
function conformContent(d: Draft, blockId: BlockId, targetType: string): void {
  const spec = specOf(d, targetType);
  const target = block(d, blockId);
  if (!spec || !target.content) return;
  const length = contentLength(target.content);
  if (d.suggest && !fitsType(d, target.content, spec)) {
    // A reject could not bring back what the change would drop.
    return refuseWhileSuggesting(`a change to a ${targetType} that drops formatting or inline items it doesn't allow`);
  }
  if (spec.marks) {
    const allowed = new Set(spec.marks);
    const present = new Set<string>();
    for (const inline of target.content) for (const mark of inline.marks ?? []) present.add(mark.type);
    // Marks the schema doesn't know are kept: they are content this editor can't judge.
    for (const type of present) if (!allowed.has(type) && d.state.schema.marks.has(type)) step(d, { type: "remove_mark", blockId, from: 0, to: length, markType: type });
  }
  if (spec.atoms) {
    const allowed = new Set(spec.atoms);
    const atoms: { offset: number; type: string }[] = [];
    let offset = 0;
    for (const inline of block(d, blockId).content!) {
      if (!isTextRun(inline) && !allowed.has(inline.type) && d.state.schema.atoms.has(inline.type)) atoms.push({ offset, type: inline.type });
      offset += isTextRun(inline) ? inline.text.length : 1;
    }
    for (let i = atoms.length - 1; i >= 0; i--) {
      const atom = atoms[i]!;
      step(d, { type: "remove_inline", blockId, offset: atom.offset, length: 1 });
      if (spec.code && atom.type === "hard_break") step(d, { type: "insert_inline", blockId, offset: atom.offset, inlines: [{ text: "\n" }] });
    }
  }
}

/** Whether every mark and inline atom of `content` is allowed in a block of `spec` (or unknown to the schema, so kept). */
function fitsType(d: Draft, content: readonly Inline[], spec: BlockSpec): boolean {
  const schema = d.state.schema;
  const allowedMarks = spec.marks ? new Set(spec.marks) : null;
  const allowedAtoms = spec.atoms ? new Set(spec.atoms) : null;
  for (const inline of content) {
    if (!isTextRun(inline) && allowedAtoms && !allowedAtoms.has(inline.type) && schema.atoms.has(inline.type)) return false;
    for (const mark of inline.marks ?? []) if (allowedMarks && !allowedMarks.has(mark.type) && schema.marks.has(mark.type)) return false;
  }
  return true;
}

/** Appends a text block's content to another text block, then removes containers left empty. Returns where the two texts meet. */
function joinText(d: Draft, sourceId: BlockId, targetId: BlockId): Point {
  const ticked = itemToTick(d, sourceId, targetId);
  const joined = joinTextOnly(d, sourceId, targetId);
  // A suggested join moves nothing yet, so the tick stays too.
  if (ticked === null || blockOf(view(d), sourceId)) return joined;
  setTicked(d, block(d, ticked), true);
  return joined;
}

function joinTextOnly(d: Draft, sourceId: BlockId, targetId: BlockId): Point {
  const parentId = parentOf(d, sourceId);
  if (d.suggest) {
    const target = block(d, targetId);
    // Text already suggested to join stays on the line it joins: without the line it would join the block before that.
    const joinsAlready = block(d, sourceId).suggestion?.kind === "join";
    // Text from another container, or of another type, would keep that without the line.
    const isAlike = parentOf(d, targetId) === parentId && block(d, sourceId).type === target.type && attrsEqual(block(d, sourceId).attrs, target.attrs);
    if (!joinsAlready && isAlike && target.suggestion?.kind === "insert" && isOwnSuggestion(target.suggestion, d.suggest.actor) && lengthOf(d, targetId) === 0) {
      // Joining onto the actor's own suggested empty line takes that line back.
      const targetParent = parentOf(d, targetId);
      step(d, { type: "remove_block", blockId: targetId });
      removeEmptyAncestors(d, targetParent);
      return { blockId: sourceId, offset: 0 };
    }
    // A suggested join moves nothing yet: accepting it fits the content to the block it joins.
    const joinOffset = lengthOf(d, targetId);
    const emptiedItem = itemStartingWith(d, sourceId);
    const pending = block(d, sourceId).suggestion;
    if (pending?.kind !== "split" && !joinsAlready) refuseJoinAroundJoined(d, sourceId, emptiedItem, targetId);
    step(d, { type: "merge_block", blockId: sourceId, intoBlockId: targetId });
    removeEmptyAncestors(d, parentId);
    if (!blockOf(view(d), sourceId) && emptiedItem !== null && blockOf(view(d), emptiedItem)) {
      // The actor's own Enter is taken back for real: its text is in the block it was split off again, and what it moved goes there too.
      const origin = pending?.kind === "split" ? pending.from : undefined;
      placeSubListsOfEmptiedItem(d, emptiedItem, origin !== undefined && blockOf(view(d), origin) ? origin : targetId);
    }
    return { blockId: targetId, offset: joinOffset };
  }
  const emptiedItem = itemStartingWith(d, sourceId);
  const joinOffset = mergeText(d, sourceId, targetId);
  removeEmptyAncestors(d, parentId);
  if (emptiedItem !== null && blockOf(view(d), emptiedItem)) placeSubListsOfEmptiedItem(d, emptiedItem, targetId);
  return { blockId: targetId, offset: joinOffset };
}

/**
 * The unticked item that holds only the empty line `targetId`, when the text of the ticked item right after it, `sourceId`,
 * is about to join that line: Enter at the start of a ticked item leaves the two like that, and the tick goes with the text.
 */
function itemToTick(d: Draft, sourceId: BlockId, targetId: BlockId): BlockId | null {
  const from = itemStartingWith(d, sourceId);
  const to = itemStartingWith(d, targetId);
  if (from === null || to === null || from === to || parentOf(d, sourceId) !== from || parentOf(d, targetId) !== to || parentOf(d, from) !== parentOf(d, to)) return null;
  const item = block(d, to);
  const isEmptyLine = d.suggest ? skipDeletedText(block(d, targetId).content!, 0, 1) >= lengthOf(d, targetId) : lengthOf(d, targetId) === 0;
  return isChecked(block(d, from)) && !isChecked(item) && isEmptyLine && keptChildren(d, item).length === 1 ? to : null;
}

/** Ticks or unticks an item. Back to exactly what it was, so that suggestion mode takes its suggestion back. */
function setTicked(d: Draft, item: Block, isNowTicked: boolean): void {
  const before = item.suggestion?.previous;
  const isBack = before?.blockType === item.type && (ownValue(before.attrs, "checked") === true) === isNowTicked;
  const { checked: _checked, ...others } = item.attrs ?? {};
  step(d, {
    type: "set_block",
    blockId: item.id,
    attrs: isBack ? before.attrs ?? {} : isNowTicked ? { ...others, checked: true } : others,
    // Taken back directly, by anyone, the suggested change is gone too.
    ...(isBack && !d.suggest ? { suggestion: withoutChange(item.suggestion!) } : {}),
  });
}

/**
 * Backspace at the start of a ticked item below an empty one: takes Enter back at once. Moving the text out of the list first, as
 * for any other item, would lose the tick. While suggesting only for the actor's own Enter, which can be taken back for real.
 */
function joinsWithTick(d: Draft, textId: BlockId, itemId: BlockId): BlockId | null {
  const items = siblingsOf(view(d), parentOf(d, itemId));
  const above = items.slice(0, placeOf(view(d), itemId)!.index).findLast((item) => !(d.suggest ? isGone : isFormerPlace)(item));
  const line = above && isItem(d, above.id) ? keptChildren(d, above)[0] : undefined;
  if (!line?.content || itemToTick(d, textId, line.id) === null) return null;
  if (!d.suggest) return line.id;
  const { suggestion } = block(d, textId);
  const isOwnEnter = suggestion !== undefined && isOwnSuggestion(suggestion, d.suggest.actor) && (suggestion.kind === "insert" || (suggestion.kind === "split" && suggestion.from === line.id));
  return isOwnEnter ? line.id : null;
}

/**
 * Refuses to suggest a join when a pending one is around it and sub-items go with either: the line joined to moves with
 * the other join, or another item's line joins this one, or one of its sub-items. How deep the sub-items end up would
 * depend on which is accepted first.
 */
function refuseJoinAroundJoined(d: Draft, sourceId: BlockId, itemId: BlockId | null, targetId: BlockId): void {
  const hasSubItems = (id: BlockId) => keptChildren(d, block(d, id)).some((child) => specOf(d, child.type)?.list);
  const joiningAfter = (id: BlockId) => {
    const after = keptTextNear(view(d), id, "after");
    return after?.suggestion?.kind === "join" ? after : undefined;
  };
  const next = joiningAfter(sourceId);
  const nextItem = next ? itemStartingWith(d, next.id) : null;
  if (nextItem !== null && nextItem !== itemId && hasSubItems(nextItem)) refuseAroundJoined();
  if (itemId === null || !hasSubItems(itemId)) return;
  const after = joiningAfter(itemId);
  const host = after && joinHost(view(d), after);
  if (followsJoinedText(d, targetId) || (host && isWithin(view(d), host.id, itemId))) refuseAroundJoined();
}

/** The index of the block before `index`, or -1. A former place is none; while suggesting or resolving, what is suggested for removal is gone already. */
function indexBefore(d: Draft, siblings: readonly Block[], index: number): number {
  let before = index - 1;
  while (before >= 0 && (d.suggest || d.isResolving ? isGone : isFormerPlace)(siblings[before]!)) before--;
  return before;
}

/** The list item whose first block holds `id` at its start (each block on the way up is its parent's first child), or null. */
function itemStartingWith(d: Draft, id: BlockId): BlockId | null {
  for (let current = id; ; ) {
    const place = placeOf(view(d), current)!;
    if (place.parentId === null || indexBefore(d, siblingsOf(view(d), place.parentId), place.index) >= 0 || isTextRegion(block(d, place.parentId).type)) return null;
    if (isItem(d, place.parentId)) return place.parentId;
    current = place.parentId;
  }
}

/**
 * After a join took a list item's text, the sub-lists left at the start of that item keep their
 * depth, so no item is left without text: their items follow the joined text one level below the
 * emptied item (in the item before it, after the item at that level that holds the text), or, when
 * the text joined into something outside the item before it, take the emptied item's place.
 */
function placeSubListsOfEmptiedItem(d: Draft, itemId: BlockId, targetId: BlockId): void {
  const subLists: BlockId[] = [];
  for (const child of block(d, itemId).children!) {
    if ((d.suggest || d.isResolving) && isGone(child)) continue;
    if (!specOf(d, child.type)?.list) break;
    subLists.push(child.id);
  }
  if (subLists.length === 0) return;
  const place = placeOf(view(d), itemId)!;
  const listId = place.parentId!;
  // The first item of a list has the last item of the list just before it as the item before.
  const before = indexBefore(d, block(d, listId).children!, place.index);
  const previous = before >= 0 ? block(d, listId).children![before]! : lastItemOfListBefore(d, listId);
  if (previous && isWithin(view(d), targetId, previous.id)) {
    const holding = childUnder(d, targetId, previous.id);
    if (specOf(d, block(d, holding).type)?.list) {
      // The text is in a deeper item: the sub-items go after the item at their own level that holds it.
      const holder = childUnder(d, targetId, holding);
      moveSubListItems(d, subLists, holding, placeOf(view(d), holder)!.index + 1);
    } else {
      // The text is the item before's own: the sub-lists follow it there.
      let index = block(d, previous.id).children!.length;
      for (const id of subLists) step(d, { type: "move_block", blockId: id, parentId: previous.id, index: index++ });
    }
  } else {
    // Nothing before the emptied item in its list holds the text: the sub-items take its place.
    moveSubListItems(d, subLists, listId, place.index);
  }
  removeEmptyAncestors(d, itemId);
}

/** The last item of the list right before `listId` among its siblings, if that block is a list. */
function lastItemOfListBefore(d: Draft, listId: BlockId): Block | undefined {
  const place = placeOf(view(d), listId)!;
  const siblings = siblingsOf(view(d), place.parentId);
  const before = siblings[indexBefore(d, siblings, place.index)];
  if (!before?.children || !specOf(d, before.type)?.list) return undefined;
  return before.children[indexBefore(d, before.children, before.children.length)];
}

/** Moves the items of `subLists` into `listId` from `index`, as that list's item type, and removes the emptied sub-lists. */
function moveSubListItems(d: Draft, subLists: readonly BlockId[], listId: BlockId, index: number): void {
  const itemType = d.state.schema.listItems.get(block(d, listId).type);
  let at = index;
  for (const subList of subLists) {
    // Its items leave it for good, and a change someone suggested to it would go with it.
    if (d.isResolving) refuseToRemoveChanged(d, block(d, subList), new Set());
    for (const item of block(d, subList).children!) {
      step(d, { type: "move_block", blockId: item.id, parentId: listId, index: at++ });
      if (itemType && item.type !== itemType) step(d, { type: "set_block", blockId: item.id, blockType: itemType, attrs: {} });
    }
    step(d, { type: "remove_block", blockId: subList });
  }
}

/** The split suggestions made off each block: `from` -> the split blocks. */
type SplitsByOrigin = Map<BlockId, BlockId[]>;

function splitsByOrigin(d: Draft): SplitsByOrigin {
  const index: SplitsByOrigin = new Map();
  for (const found of findBlockSuggestions(view(d).doc)) {
    if (found.kind !== "split" || found.from === undefined) continue;
    let list = index.get(found.from);
    if (!list) index.set(found.from, (list = []));
    list.push(found.blockId);
  }
  return index;
}

/** Points the split suggestions made off `from` (a block merged away) at `to`, the block it merged into. */
function repointSplits(d: Draft, from: BlockId, to: BlockId, splits: SplitsByOrigin): void {
  const moved = splits.get(from);
  if (!moved) return;
  splits.delete(from);
  let into = splits.get(to);
  if (!into) splits.set(to, (into = []));
  for (const id of moved) {
    const suggestion = blockOf(view(d), id)?.suggestion;
    if (id === to || suggestion?.kind !== "split" || suggestion.from !== from) continue;
    step(d, { type: "set_block", blockId: id, suggestion: { ...suggestion, from: to } });
    into.push(id);
  }
}

/**
 * Two people who split a block at the same moment both name that block as the one they split, and each can have made more
 * splits on either side of the other's. Among all lines split off one block, points each at the line right before it instead,
 * as when they had seen each other's, so that rejecting them puts the text back in its order (#1043). Only where two people's
 * lines meet, and where it matters: one of the two is rejected, or the line stays and one before it is accepted.
 */
function chainSplits(d: Draft, pending: readonly SuggestedBlock[], splits: SplitsByOrigin, resolving: ReadonlySet<string>, accept: boolean): void {
  const lines = pending.filter(({ kind, from }) => kind === "split" && from !== undefined);
  const originOf = new Map(lines.map(({ blockId, from }) => [blockId, from!]));
  const firstBlocks = new Map<BlockId, BlockId>();
  /** The block that all splits up to this one lead back to. */
  const firstBlockOf = (id: BlockId): BlockId => {
    const passed = new Set<BlockId>();
    let first = id;
    while (!firstBlocks.has(first) && originOf.has(first) && !passed.has(first)) {
      passed.add(first);
      first = originOf.get(first)!;
    }
    first = firstBlocks.get(first) ?? first;
    for (const each of passed) firstBlocks.set(each, first);
    return first;
  };
  const shared = new Set<BlockId>();
  for (const [origin, ids] of splits) if (ids.length > 1) shared.add(firstBlockOf(origin));
  if (shared.size === 0) return;
  const lastLines = new Map<BlockId, SuggestedBlock>();
  /** First blocks with an accepted line so far: it is an ordinary block from now on, so what comes after must not lead back past it. */
  const cut = new Set<BlockId>();
  for (const line of lines) {
    const first = firstBlockOf(line.blockId);
    if (!shared.has(first) || !blockOf(view(d), first)) continue;
    const before = lastLines.get(first);
    // One that was moved to before the block isn't followed by the others.
    if (!before && compareBlocks(view(d), first, line.blockId) >= 0) continue;
    lastLines.set(first, line);
    const isAfterAccepted = cut.has(first);
    const isResolved = resolving.has(line.suggestion);
    if (accept && isResolved) cut.add(first);
    if (!before || originOf.get(line.blockId) === before.blockId) continue;
    if (accept ? isResolved || !isAfterAccepted : !isResolved && !resolving.has(before.suggestion)) continue;
    step(d, { type: "set_block", blockId: line.blockId, suggestion: { ...peekBlock(view(d), line.blockId)!.suggestion!, from: before.blockId } });
    originOf.set(line.blockId, before.blockId);
  }
  splits.clear();
  for (const [id, origin] of originOf) {
    const made = splits.get(origin);
    if (made) made.push(id);
    else splits.set(origin, [id]);
  }
}

/** Marks all of a block's content as part of a pending inserted block's suggestion. */
function markAsInserted(d: Draft, blockId: BlockId, insert: BlockSuggestion): void {
  const length = lengthOf(d, blockId);
  if (length === 0) return;
  step(d, { type: "add_mark", blockId, from: 0, to: length, mark: { type: INSERTION_MARK, attrs: { suggestion: insert.suggestion, author: insert.author as unknown as Attrs } } });
}

/** Strikes all of a block's content as part of a pending removal's suggestion. */
function markAsDeleted(d: Draft, blockId: BlockId, removal: BlockSuggestion): void {
  const length = lengthOf(d, blockId);
  if (length === 0) return;
  step(d, { type: "add_mark", blockId, from: 0, to: length, mark: { type: DELETION_MARK, attrs: { suggestion: removal.suggestion, author: removal.author as unknown as Attrs } } });
}

/**
 * Suggests removing what is in a container suggested for removal instead of the container itself, down to the
 * text block `lineId`, so that other text can join that line. What has a suggestion of its own keeps that one.
 * False for a table, whose rows and cells can't be suggested for removal: nothing changes then.
 */
function removeEachIn(d: Draft, containerId: BlockId, lineId: BlockId): boolean {
  const path = [lineId];
  for (let id = lineId; id !== containerId; ) path.push((id = parentOf(d, id)!));
  if (path.some((id) => isTableStructureType(shellOf(view(d), id)!.type))) return false;
  const container = block(d, containerId);
  const { contentHash, ...removal } = container.suggestion!;
  // Whether something changed since is only known of the container as a whole.
  const isUnchanged = contentHash !== undefined && !hasChangedSinceMarked(container, d.state.schema);
  // One that only kept a former place has text again, so all of it stays.
  const going = removal.moved !== undefined ? [] : path.slice(1).flatMap((id) => block(d, id).children!).filter(({ id, suggestion }) => suggestion === undefined && (id === lineId || !path.includes(id)));
  step(d, { type: "set_block", blockId: containerId, suggestion: null });
  for (const each of going) step(d, { type: "set_block", blockId: each.id, suggestion: { ...removal, ...(isUnchanged ? { contentHash: removalHash(each, d.state.schema) } : {}) } });
  return true;
}

/**
 * Merges text block `sourceId` into `targetId` for real (a direct join, an accepted join, a rejected
 * split), keeping pending block suggestions true to what they cover, since rejecting an inserted
 * block removes everything in it:
 * - text leaving a pending inserted block is marked as that insertion, so rejecting it still takes the text out;
 * - text joining a pending inserted block from outside stays: the block's own text is marked as the
 *   insertion instead, and its marker becomes the type change the merge makes (or goes). Into a
 *   block inside a pending inserted container the two can't be kept apart, so that merge is refused;
 * - text leaving a block suggested for removal is struck under that suggestion, so accepting it still takes the text out;
 * - text joining a block suggested for removal stays: the block's own text is struck instead, and its marker goes;
 * - split suggestions made off the source now point at the target.
 * An empty source moves nothing, so it needs none of the care above (select-all and Delete from
 * inside a suggested new container leaves one).
 * `resolving` holds the suggestion ids a review command is resolving now: their blocks need no care.
 * Returns the offset where the source's text starts.
 */
function mergeText(d: Draft, sourceId: BlockId, targetId: BlockId, splits?: SplitsByOrigin, resolving?: ReadonlySet<string>): number {
  const pending = (found: BlockShell | undefined) => (found && !resolving?.has(found.suggestion!.suggestion) ? found : undefined);
  const sourceInserted = pending(insertedAround(d, sourceId));
  const sourceRemoved = pending(removedAround(view(d), sourceId));
  let targetRemoved = pending(removedAround(view(d), targetId));
  const targetInserted = pending(insertedAround(d, targetId));
  const movesText = lengthOf(d, sourceId) > 0;
  // A rejected Enter goes back to the line it was made in, also when a container around that line is suggested for removal since.
  while (d.isResolving && movesText && targetRemoved && targetRemoved.id !== targetId && targetRemoved.id !== sourceRemoved?.id && removeEachIn(d, targetRemoved.id, targetId)) targetRemoved = pending(removedAround(view(d), targetId));
  if (targetInserted && targetInserted.suggestion!.suggestion !== sourceInserted?.suggestion!.suggestion && movesText) {
    if (targetInserted.id !== targetId) {
      return abort(
        "command_not_applicable",
        `Block "${targetId}" is inside a suggested new block ("${targetInserted.id}"): text joined into it would be removed if that suggestion were rejected.`,
        "Accept or reject that suggestion first (findBlockSuggestions lists it).",
        { blockId: targetId, suggestion: targetInserted.suggestion!.suggestion },
      );
    }
    const insert = targetInserted.suggestion!;
    const source = block(d, sourceId);
    markAsInserted(d, targetId, insert);
    // The line may be in another suggested new block, which must not take it along when it is rejected.
    const held = holdKept(d, parentOf(d, targetId));
    if (!held.ok) throw new Abort(held.error);
    const isSameType = source.type === targetInserted.type && attrsEqual(source.attrs, targetInserted.attrs);
    const previous = { blockType: source.type, ...(source.attrs !== undefined && Object.keys(source.attrs).length > 0 ? { attrs: source.attrs } : {}) };
    step(d, { type: "set_block", blockId: targetId, suggestion: isSameType ? null : { kind: "set", suggestion: insert.suggestion, author: insert.author, previous } });
  }
  if (sourceInserted && sourceInserted.suggestion!.suggestion !== targetInserted?.suggestion!.suggestion) markAsInserted(d, sourceId, sourceInserted.suggestion!);
  if (movesText && targetRemoved && targetRemoved.id !== sourceRemoved?.id) {
    if (targetRemoved.suggestion!.moved !== undefined && !d.isResolving) throw new Abort(joinsFormerPlace(targetRemoved.id).error);
    if (targetRemoved.id !== targetId) {
      return abort(
        "command_not_applicable",
        `Block "${targetId}" is inside a block suggested for removal ("${targetRemoved.id}"): text joined into it would be removed if that suggestion were accepted.`,
        "Accept or reject that suggestion first (findBlockSuggestions lists it).",
        { blockId: targetId, suggestion: targetRemoved.suggestion!.suggestion },
      );
    }
    // Text in a block's former place, or on a line that was empty, was typed there since: it stays.
    if (targetRemoved.suggestion!.moved === undefined && !wasEmptyWhenMarked(block(d, targetId))) markAsDeleted(d, targetId, targetRemoved.suggestion!);
    step(d, { type: "set_block", blockId: targetId, suggestion: null });
  }
  if (sourceRemoved && sourceRemoved.id !== targetRemoved?.id && sourceRemoved.suggestion!.moved === undefined && !wasEmptyWhenMarked(block(d, sourceId))) markAsDeleted(d, sourceId, sourceRemoved.suggestion!);
  conformContent(d, sourceId, block(d, targetId).type);
  const joinOffset = lengthOf(d, targetId);
  step(d, { type: "merge_block", blockId: sourceId, intoBlockId: targetId });
  repointSplits(d, sourceId, targetId, splits ?? splitsByOrigin(d));
  return joinOffset;
}

function ensureDocNotEmpty(d: Draft): void {
  const blocks = view(d).doc.blocks;
  if (d.suggest ? !holdsOnlyRemoved({ id: "", type: "", children: blocks }) : blocks.length > 0) return;
  const id = newBlockId(d);
  step(d, { type: "insert_block", parentId: null, index: 0, block: { id, type: d.state.schema.defaultBlock, content: [] } });
  setCaret(d, { blockId: id, offset: 0 });
}

function removeBlocks(d: Draft, ids: readonly BlockId[]): void {
  const roots = outermostOf(view(d), ids.filter((id) => blockOf(view(d), id)));
  let changed = 0;
  for (const id of roots) {
    const type = block(d, id).type;
    // Selected cells and rows are emptied, not removed; columns go only through deleteColumn.
    if (type === "table_column") continue;
    if (isPane(type)) clearRegion(d, id);
    else if (type === "table_row") {
      for (const cell of block(d, id).children!) if (isPane(cell.type)) clearRegion(d, cell.id);
    } else {
      const parentId = parentOf(d, id);
      step(d, { type: "remove_block", blockId: id });
      removeEmptyAncestors(d, parentId);
    }
    changed++;
  }
  if (changed === 0) return notApplicable("Nothing selected can be deleted.", "Use deleteColumn to remove a column.");
  ensureDocNotEmpty(d);
}

/** The first block of unknown type in `root`'s tree (or `root` itself), if any. */
function unknownBlockIn(d: Draft, root: Block): Block | undefined {
  const stack: Block[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!specOf(d, current.type)) return current;
    for (const child of current.children ?? []) stack.push(child);
  }
  return undefined;
}

/** True when a text block somewhere inside `root` (not counting `root`'s own content) holds an inline atom the schema doesn't know. */
function holdsUnknownAtom(d: Draft, root: Block): boolean {
  const stack: Block[] = [...(root.children ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (hasUnknownAtom(d, current)) return true;
    for (const child of current.children ?? []) stack.push(child);
  }
  return false;
}

/**
 * Typing over selected blocks: replaces them with one empty default block, at the place of the
 * first of them in document order (in its parent; in a list, a new item holding it), and puts the
 * caret in it. Content the schema doesn't know is never removed by typing: the user can't see
 * what it holds, so it takes an explicit Backspace or Delete.
 */
function replaceSelectedBlocks(d: Draft, ids: readonly BlockId[]): void {
  const roots = outermostOf(view(d), ids.filter((id) => blockOf(view(d), id)));
  if (roots.length === 0) return notApplicable("No selected block exists.");
  refuseUnknownSelected(d, roots);
  const first = roots.reduce((a, b) => (compareBlocks(view(d), a, b) <= 0 ? a : b));
  const firstType = block(d, first).type;
  if ((isTableStructureType(firstType) && firstType !== "table") || firstType === COLUMN) {
    // Cells, rows, columns and captions can't hold a new paragraph: they are cleared, never removed.
    // The caret goes in the first selected block, in document order, that can hold one: a caption
    // (it comes first in its table), else the first cleared cell (for a row, its first cell).
    const ordered = [...roots].sort((a, b) => compareBlocks(view(d), a, b));
    const captions = ordered.filter((id) => block(d, id).type === "table_caption");
    for (const id of captions) clearRegion(d, id);
    const others = ordered.filter((id) => !captions.includes(id));
    if (others.length > 0) removeBlocks(d, others);
    for (const id of ordered) {
      if (!blockOf(view(d), id)) continue; // removed along with the selection
      const type = block(d, id).type;
      const cell = isPane(type) ? block(d, id) : type === "table_row" ? block(d, id).children!.find((child) => isPane(child.type)) : undefined;
      const text = type === "table_caption" ? block(d, id) : cell ? (cell.content ? cell : firstTextIn(cell)) : undefined;
      if (text) return setCaret(d, { blockId: text.id, offset: 0 });
    }
    return;
  }
  const place = placeOf(view(d), first)!;
  const schema = d.state.schema;
  const textBlock: Block = { id: newBlockId(d), type: schema.defaultBlock, content: [] };
  const parentType = place.parentId === null ? null : block(d, place.parentId).type;
  const itemType = parentType === null ? undefined : schema.listItems.get(parentType);
  const inserted = itemType ? { id: newBlockId(d), type: itemType, children: [textBlock] } : textBlock;
  step(d, { type: "insert_block", parentId: place.parentId, index: place.index, block: inserted });
  removeBlocks(d, roots);
  setCaret(d, { blockId: textBlock.id, offset: 0 });
}

/** What typing does to a blocks selection before the text goes in; the view runs it when a composition starts over one. */
function replaceSelectedBlocksCommand(d: Draft): void {
  if (d.selection?.kind !== "blocks") return notApplicable("replaceSelectedBlocks needs a blocks selection.", "Select whole blocks first.");
  replaceSelectedBlocks(d, d.selection.blockIds);
}

/** True for an inline atom of a type the schema doesn't know. */
function isUnknownAtom(d: Draft, inline: Inline): boolean {
  return !isTextRun(inline) && !d.state.schema.atoms.has(inline.type);
}

/** True when the block's own content holds an inline atom of a type the schema doesn't know. */
function hasUnknownAtom(d: Draft, target: Block): boolean {
  return (target.content ?? []).some((inline) => isUnknownAtom(d, inline));
}

/**
 * Removes `length` of a block's content from `offset`, except inline atoms the schema doesn't
 * know: they stay, in order, at `offset`. Two operations however many atoms there are (remove the
 * range, put the atoms back), so the cost is linear in the block.
 */
function removeInlineKeepingUnknownAtoms(d: Draft, blockId: BlockId, offset: number, length: number): void {
  const end = offset + length;
  const kept: Inline[] = [];
  let position = 0;
  for (const inline of block(d, blockId).content ?? []) {
    const start = position;
    position += inlineLength(inline);
    if (position <= offset) continue;
    if (start >= end) break;
    if (isUnknownAtom(d, inline)) kept.push(inline);
  }
  if (kept.length === length) {
    if (d.suggest) d.suggest.removedCount = 0;
    return; // nothing but atoms to keep
  }
  step(d, { type: "remove_inline", blockId, offset, length });
  // Suggestion mode leaves those atoms alone as part of the one removal; putting them back would duplicate them.
  if (d.suggest) return;
  if (kept.length > 0) step(d, { type: "insert_inline", blockId, offset, inlines: kept });
}

/** True when the range is exactly one inline atom of a type the schema doesn't know. */
function isExactlyUnknownAtom(d: Draft, from: Point, to: Point): boolean {
  if (from.blockId !== to.blockId || to.offset !== from.offset + 1) return false;
  const inline = inlineAt(block(d, from.blockId).content ?? [], from.offset);
  return !!inline && isUnknownAtom(d, inline);
}

/**
 * Deletes a text range. Content the schema doesn't know is never removed by it: unknown blocks and
 * unknown inline atoms stay, and the text around them goes. The caret lands at the start of the
 * range, before any atom kept there. `isExplicit` is Backspace, Delete or deleteSelection: a range
 * that is exactly one unknown atom is removed then; typing, Enter and inserts leave it.
 */
function deleteRange(d: Draft, from: Point, to: Point, isExplicit = true, removesUnknown = false): void {
  const removes = removesUnknown && !d.suggest;
  const removeInline = (blockId: BlockId, offset: number, length: number): void => {
    if (removes) step(d, { type: "remove_inline", blockId, offset, length });
    else removeInlineKeepingUnknownAtoms(d, blockId, offset, length);
  };
  if (from.blockId === to.blockId) {
    const hasRange = to.offset > from.offset;
    if (isExplicit && isExactlyUnknownAtom(d, from, to)) step(d, { type: "remove_inline", blockId: from.blockId, offset: from.offset, length: 1 });
    else if (hasRange) removeInline(from.blockId, from.offset, to.offset - from.offset);
    // A suggested deletion leaves the text in place: the caret goes after it, where a replacement is typed.
    setCaret(d, d.suggest && hasRange ? { blockId: from.blockId, offset: to.offset - d.suggest.removedCount } : from);
    return;
  }
  if (d.suggest) {
    // An end inside a block suggested for removal moves to the text still there: the rest is going already.
    const removedAtStart = removedAround(view(d), from.blockId);
    const removedAtEnd = removedAround(view(d), to.blockId);
    if (removedAtStart || removedAtEnd) {
      const first = removedAtStart ? keptTextNear(view(d), removedAtStart.id, "after") : block(d, from.blockId);
      const last = removedAtEnd ? keptTextNear(view(d), removedAtEnd.id, "before") : block(d, to.blockId);
      if (!first || !last || compareBlocks(view(d), first.id, last.id) > 0) return setCaret(d, from);
      return deleteRange(d, removedAtStart ? { blockId: first.id, offset: 0 } : from, removedAtEnd ? { blockId: last.id, offset: lengthOf(d, last.id) } : to, isExplicit);
    }
  }
  // While suggesting, the whole range is one suggestion: one deletion id, its join, and the text typed in its place.
  const deletion = d.suggest ? startRangeDeletion(d.suggest) : undefined;
  if (to.offset > 0) removeInline(to.blockId, 0, to.offset);
  // While suggesting: how much of the last block's range is still there, struck (the rest was the actor's own text, removed).
  const toStruck = d.suggest && to.offset > 0 ? to.offset - d.suggest.removedCount : 0;
  const fromLength = lengthOf(d, from.blockId);
  if (fromLength > from.offset) removeInline(from.blockId, from.offset, fromLength - from.offset);
  // Tables and columns holding either end keep their rows, cells and columns: covered cells, columns and captions are emptied.
  const isTableOrColumns = (type: string): boolean => type === "table" || type === COLUMNS;
  const partTables = new Set<BlockId>();
  for (const end of [from.blockId, to.blockId]) {
    for (let id: BlockId | null = end; id !== null; id = parentOf(d, id)) if (isTableOrColumns(block(d, id).type)) partTables.add(id);
  }
  const isInPartTable = (id: BlockId): boolean => partTables.has(parentOf(d, id) ?? "");
  // Remove whole blocks between the two ends; descend into blocks that contain the end. Content the
  // schema doesn't know is never removed by a range: unknown blocks stay with everything inside
  // them, and known containers that hold one are kept, with their known blocks removed.
  const between: BlockId[] = [];
  const cleared: BlockId[] = [];
  let keepsUnknown = false;
  let current = nextBlock(view(d), from.blockId);
  while (current && current.id !== to.blockId) {
    if (isWithin(view(d), to.blockId, current.id)) current = nextBlock(view(d), current.id);
    else if (d.suggest && isGone(current)) current = nextBlock(view(d), current.id, true);
    else if (!removes && !specOf(d, current.type)) {
      keepsUnknown = true;
      current = nextBlock(view(d), current.id, true);
    } else if (!removes && (unknownBlockIn(d, current) || hasUnknownAtom(d, current) || holdsUnknownAtom(d, current))) {
      // A table kept for what it holds is a table the range only partly covers: its columns, rows and cells stay, and cells are emptied.
      if (isTableOrColumns(current.type)) partTables.add(current.id);
      // A text block kept for an unknown atom keeps only the atoms.
      if (hasUnknownAtom(d, current)) removeInlineKeepingUnknownAtoms(d, current.id, 0, lengthOf(d, current.id));
      keepsUnknown = true;
      current = nextBlock(view(d), current.id);
    } else if (current.type === "table_row" && isInPartTable(current.id)) current = nextBlock(view(d), current.id);
    else {
      if (((isTableStructureType(current.type) && current.type !== "table") || current.type === COLUMN) && (isInPartTable(current.id) || isInPartTable(parentOf(d, current.id)!))) {
        if (current.type !== "table_column") cleared.push(current.id);
      } else between.push(current.id);
      current = nextBlock(view(d), current.id, true);
    }
  }
  for (const id of between) {
    const parentId = parentOf(d, id);
    step(d, { type: "remove_block", blockId: id });
    removeEmptyAncestors(d, parentId);
  }
  for (const id of cleared) clearRegion(d, id);
  // The two ends don't join across content the schema doesn't know.
  let caretAt = from;
  let seamOffset: number | null = null;
  if (!keepsUnknown && regionOf(d, from.blockId) === regionOf(d, to.blockId)) {
    const seam = joinText(d, to.blockId, from.blockId);
    // The block the range started in was the actor's own suggested empty line, taken back.
    if (seam.blockId !== from.blockId) caretAt = seam;
    else seamOffset = seam.offset;
  }
  if (d.suggest && deletion !== undefined) {
    endRangeDeletion(d.suggest);
    if (caretAt === from) {
      // A suggested deletion leaves the text in place: the caret goes after what was struck, where a
      // replacement typed next joins the same suggestion. That is the end of the first block, unless
      // the join was made for real (an own suggested split taken back), so the block holds text past
      // the seam: then it is after the struck start of the joined text.
      const end = lengthOf(d, from.blockId);
      caretAt = { blockId: from.blockId, offset: seamOffset === null ? end : Math.min(seamOffset + toStruck, end) };
      d.suggest.run = { suggestion: deletion, blockId: from.blockId, offset: caretAt.offset, isInsertion: false };
    }
  }
  setCaret(d, caretAt);
}

/** The outermost block of unknown type that holds `id` (or is it), if any. */
function unknownAround(d: Draft, id: BlockId): BlockId | null {
  let found: BlockId | null = null;
  for (let current: BlockId | null = id; current !== null; current = parentOf(d, current)) {
    if (!specOf(d, block(d, current).type)) found = current;
  }
  return found;
}

/**
 * The nearest text block after (or before) `id`, not inside it, that isn't inside content the schema
 * doesn't know nor, while suggesting, suggested for removal.
 */
function editableTextNear(d: Draft, id: BlockId, side: "after" | "before"): Block | undefined {
  let text = side === "after" ? nextTextBlock(view(d), id) : previousTextBlock(view(d), id);
  while (text) {
    const unknown = unknownAround(d, text.id) ?? (d.suggest ? (removedAround(view(d), text.id)?.id ?? null) : null);
    if (unknown === null) return text;
    text = side === "after" ? nextTextBlock(view(d), unknown) : previousTextBlock(view(d), unknown);
  }
  return undefined;
}

/** The first (side "after") or last cell of a selected table row, which removeBlocks clears and keeps; null for any other block. */
function clearedRowCell(d: Draft, id: BlockId, side: "after" | "before"): BlockId | null {
  const row = block(d, id);
  if (row.type !== "table_row") return null;
  const cells = row.children!.filter((child) => isPane(child.type));
  return (side === "after" ? cells[0] : cells[cells.length - 1])?.id ?? null;
}

/**
 * Removes the selected blocks. Backspace leaves the caret at the start of the editable text after
 * them, where it was before the block was selected, as when Backspace removes an atom block; Delete
 * (and deleteSelection) at the end of the editable text before them. Falls back to the other side.
 */
function removeSelectedBlocks(d: Draft, ids: readonly BlockId[], side: "after" | "before"): void {
  const existing = ids.filter((id) => blockOf(view(d), id));
  const ordered = [...existing].sort((a, b) => compareBlocks(view(d), a, b));
  const after = ordered.length > 0 ? editableTextNear(d, ordered[ordered.length - 1]!, "after") : undefined;
  const before = ordered.length > 0 ? editableTextNear(d, ordered[0]!, "before") : undefined;
  // Blocks removed from inside a cell or caption leave the caret in it: it is never carried across the cell's edge.
  // Selected rows are cleared, not removed: the caret stays in the first cell of the first (Backspace) or the last cell of the last (Delete).
  // Rows come first: a row of a table nested in a cell also lies in that outer cell's region.
  const region = ordered.length > 0 ? (clearedRowCell(d, side === "after" ? ordered[0]! : ordered[ordered.length - 1]!, side) ?? regionOf(d, ordered[0]!)) : null;
  removeBlocks(d, existing);
  const isAllowed = (text: Block | undefined): text is Block => !!text && isKept(d, text.id) && (region === null || regionOf(d, text.id) === region);
  const startOf = (text: Block | undefined): Point | null => (isAllowed(text) ? { blockId: text.id, offset: 0 } : null);
  const endOf = (text: Block | undefined): Point | null => (isAllowed(text) ? { blockId: text.id, offset: lengthOf(d, text.id) } : null);
  let point = side === "after" ? startOf(after) ?? endOf(before) : endOf(before) ?? startOf(after);
  if (!point && region !== null && blockOf(view(d), region)) {
    // Nothing editable on either side within the region: its first or last text (a cell emptied of its blocks gets a new paragraph).
    const own = block(d, region);
    point = side === "after" ? startOf(own.content ? own : keptEdge(d, own, "first")) : endOf(own.content ? own : keptEdge(d, own, "last"));
  }
  if (!point) {
    const live = (text: Block | undefined): text is Block => !!text && isKept(d, text.id);
    point = side === "after" ? (live(after) ? { blockId: after.id, offset: 0 } : null) : live(before) ? { blockId: before.id, offset: lengthOf(d, before.id) } : null;
    point ??= side === "after" ? (live(before) ? { blockId: before.id, offset: lengthOf(d, before.id) } : null) : live(after) ? { blockId: after.id, offset: 0 } : null;
  }
  if (point) setCaret(d, point);
}

function deleteSelectionCommand(d: Draft, side: "after" | "before" = "before", isExplicit = true, removesUnknown = false): void {
  const selection = d.selection;
  if (!selection) return notApplicable("Nothing is selected.");
  if (selection.kind === "blocks") return removeSelectedBlocks(d, selection.blockIds, side);
  if (pointsEqual(selection.anchor, selection.head)) return notApplicable("The selection is empty.");
  const { from, to } = selectedRange(d, selection.anchor, selection.head);
  const isSeveralLines = lineOf(d, from.blockId) !== lineOf(d, to.blockId);
  deleteRange(d, from, to, isExplicit, removesUnknown);
  if (isExplicit && isSeveralLines) startOver(d);
}

/** The text block that starts the line `id` is in: another one only while it is suggested to join that. */
function lineOf(d: Draft, id: BlockId): BlockId {
  return d.suggest ? joinHost(view(d), block(d, id))?.id ?? id : id;
}

/**
 * When deleting several lines left nothing but an empty one, makes that a plain one: what is written next is no title.
 * The block stays the same one, so what someone else types in it stays too.
 */
function startOver(d: Draft): void {
  const line = onlyEmptyLine(d);
  const blockType = d.state.schema.defaultBlock;
  if (!line || (line.type === blockType && !line.attrs)) return;
  // Someone else's suggestion about the line comes first, and so does formatting that a rejection couldn't bring back.
  if (d.suggest && ((line.suggestion && !isOwnSuggestion(line.suggestion, d.suggest.actor)) || !fitsType(d, line.content!, specOf(d, blockType)!))) return;
  step(d, { type: "set_block", blockId: line.id, blockType, attrs: {} });
}

/**
 * The line that is all there is in the document, when that is empty; suggested deletions count as done. None when it is in
 * a list or a quote: it can't be suggested to leave that together with the deletion, and accepting has to give what deleting does.
 */
function onlyEmptyLine(d: Draft): Block | null {
  let line: Block | null = null;
  for (const next of view(d).doc.blocks) {
    if (d.suggest && isGone(next)) continue;
    if (specOf(d, next.type)?.kind !== "text" || (line !== null && !(d.suggest && next.suggestion?.kind === "join"))) return null;
    if (d.suggest ? !next.content!.every(isStruck) : next.content!.length > 0) return null;
    line ??= next;
  }
  return line;
}

/**
 * Before a command puts new content in place of the selection (typing, Enter, a hard break, an
 * atom, a paste, a table): selected blocks are replaced by one empty block where they were, so the
 * content never lands in a neighbouring block's structure; a text range is deleted. Selected blocks
 * that hold content the schema doesn't know are never replaced that way (see replaceSelectedBlocks).
 * Returns true when selected blocks were replaced.
 */
function replaceSelectionWithCaret(d: Draft): boolean {
  if (d.selection?.kind === "blocks") {
    replaceSelectedBlocks(d, d.selection.blockIds);
    return true;
  }
  if (d.selection && !caretOf(d)) deleteSelectionCommand(d, "before", false);
  return false;
}

function refuseUnknownSelected(d: Draft, ids: readonly BlockId[]): void {
  for (const id of ids) {
    const selected = blockOf(view(d), id);
    const unknown = selected && unknownBlockIn(d, selected);
    if (unknown) {
      return abort("read_only_content", `Block "${unknown.id}" is content this editor's schema doesn't know; typing, Enter or an insert doesn't replace it.`, "Delete it with Backspace or Delete first, or edit outside it.", { blockId: unknown.id });
    }
  }
}

function textOf(d: Draft, id: BlockId): string {
  return contentText(block(d, id).content ?? []);
}

// List structure.

/** The attrs of the list that takes the items after the first `itemsBefore` of `list`: a numbered list goes on counting where it left off. */
function tailListAttrs(d: Draft, list: Block, itemsBefore: number): Attrs | undefined {
  if (!specOf(d, list.type)?.attrs?.start) return list.attrs;
  const first = typeof list.attrs?.start === "number" ? list.attrs.start : 1;
  // A list that starts at the default and had no `start` keeps having none.
  return first + itemsBefore === 1 && list.attrs?.start === undefined ? list.attrs : { ...list.attrs, start: first + itemsBefore };
}

/** The attrs of a new list that starts a numbered list over: `list`'s attrs without its `start`. */
function freshListAttrs(d: Draft, list: Block): Attrs | undefined {
  if (!specOf(d, list.type)?.attrs?.start || list.attrs?.start === undefined) return list.attrs;
  const { start: _start, ...rest } = list.attrs;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Moves an item out of its list: one level up when nested, otherwise out of the list as plain blocks. */
function liftItem(d: Draft, itemId: BlockId): void {
  liftItems(d, [itemId]);
}

/**
 * Lifts items in order, with the result of lifting them one at a time. Consecutive items of one list
 * move together, so the list is split once, not once per item (which moved the rest of the list
 * again for every item).
 */
function liftItems(d: Draft, itemIds: readonly BlockId[]): void {
  if (d.suggest) for (const id of itemIds) if (blockOf(view(d), id) && followsJoinedText(d, id)) refuseAroundJoined();
  for (let i = 0; i < itemIds.length; ) {
    const first = placeOf(view(d), itemIds[i]!);
    if (!first) {
      i++;
      continue;
    }
    const listId = first.parentId!;
    const items = itemsOf(d, listId);
    const start = items.indexOf(itemIds[i]!);
    // Suggested for removal: there is nothing left to lift.
    if (start < 0) {
      i++;
      continue;
    }
    let end = start;
    for (i++; i < itemIds.length && items[end + 1] === itemIds[i]; i++) end++;
    if (isItem(d, parentOf(d, listId))) outdentItems(d, listId, items, start, end);
    else moveItemsOutOfList(d, listId, items, start, end);
  }
}

/** The items of a list; while suggesting, those that are still there once the changes suggested are accepted. */
function itemsOf(d: Draft, listId: BlockId): BlockId[] {
  return keptChildren(d, block(d, listId)).map((item) => item.id);
}

/**
 * Moves the blocks of `items` `start`..`end` of a list out to the list's parent, where the items were.
 * A block that sits in the list without being an item (unknown text, say) moves out whole.
 * The items after them stay a list of the same kind, and a numbered one goes on counting.
 */
function moveItemsOutOfList(d: Draft, listId: BlockId, items: readonly BlockId[], start: number, end: number): void {
  const list = block(d, listId);
  const parentId = parentOf(d, listId);
  const tail = items.slice(end + 1);
  const listIndex = placeOf(view(d), listId)!.index;
  const extra = list.extra ? { extra: list.extra } : {};
  let at = listIndex + 1;
  if (tail.length > 0 && start === 0) {
    // Nothing stays before the items: the list keeps the ones after them, and its own attrs.
    at = listIndex;
  } else if (tail.length > 0 && start <= tail.length) {
    // The items before move to a new list ahead of this one, which keeps the items after: there are at least as many of those.
    const headId = newBlockId(d);
    step(d, { type: "insert_block", parentId, index: listIndex, block: { id: headId, type: list.type, ...(list.attrs ? { attrs: list.attrs } : {}), ...extra, children: [] } });
    items.slice(0, start).forEach((id, i) => step(d, { type: "move_block", blockId: id, parentId: headId, index: i }));
    const tailAttrs = tailListAttrs(d, list, start);
    if (!attrsEqual(tailAttrs, list.attrs)) step(d, { type: "set_block", blockId: listId, attrs: tailAttrs ?? {} });
  } else if (tail.length > 0) {
    const tailId = newBlockId(d);
    const tailAttrs = tailListAttrs(d, list, start);
    step(d, { type: "insert_block", parentId, index: listIndex + 1, block: { id: tailId, type: list.type, ...(tailAttrs ? { attrs: tailAttrs } : {}), ...extra, children: [] } });
    tail.forEach((id, i) => step(d, { type: "move_block", blockId: id, parentId: tailId, index: i }));
  }
  const emptied: BlockId[] = [];
  for (const itemId of items.slice(start, end + 1)) {
    const item = peekBlock(view(d), itemId)!;
    const children = item.children ? keptChildren(d, item).map((child) => child.id) : undefined;
    if (children) emptied.push(itemId);
    for (const id of children ?? [itemId]) step(d, { type: "move_block", blockId: id, parentId, index: at++ });
  }
  if (childIdsOf(view(d), listId)!.length === emptied.length) {
    // Only the emptied items are left: the list goes with them.
    // A suggested new item is empty now, and can't stay in a list that keeps its place while the change is pending.
    if (d.suggest) for (const itemId of emptied) step(d, { type: "remove_block", blockId: itemId });
    step(d, { type: "remove_block", blockId: listId });
    removeEmptyAncestors(d, parentId);
    return;
  }
  for (const itemId of emptied) step(d, { type: "remove_block", blockId: itemId });
}

/**
 * Moves `items` `start`..`end` of a nested list one level up, after the item that holds the list.
 * The items after them become the last one's sub-list.
 */
function outdentItems(d: Draft, listId: BlockId, items: readonly BlockId[], start: number, end: number): void {
  const list = block(d, listId);
  const moving = items.slice(start, end + 1);
  const tail = items.slice(end + 1);
  const last = moving[moving.length - 1]!;
  if (tail.length > 0 && !block(d, last).children) return notApplicable("The items after this block can't become its sub-list: it can't hold blocks.", "Move or remove this block first.");
  const parentItemId = parentOf(d, listId)!;
  const outerList = parentOf(d, parentItemId)!;
  const nestedAttrs = freshListAttrs(d, list);
  // While suggesting, the list stays where it is: it keeps the places the items had.
  const listFollows = tail.length > 0 && start === 0 && !d.suggest;
  if (tail.length > 0 && !listFollows) {
    const nestedId = newBlockId(d);
    step(d, { type: "insert_block", parentId: last, index: block(d, last).children!.length, block: { id: nestedId, type: list.type, ...(nestedAttrs ? { attrs: nestedAttrs } : {}), ...(list.extra ? { extra: list.extra } : {}), children: [] } });
    tail.forEach((id, i) => step(d, { type: "move_block", blockId: id, parentId: nestedId, index: i }));
  }
  const itemType = d.state.schema.listItems.get(block(d, outerList).type);
  let at = placeOf(view(d), parentItemId)!.index + 1;
  for (const id of moving) {
    step(d, { type: "move_block", blockId: id, parentId: outerList, index: at++ });
    if (itemType && block(d, id).type !== itemType) step(d, { type: "set_block", blockId: id, blockType: itemType, attrs: {} });
  }
  if (listFollows) {
    // Only the items after are left in the list: it becomes the last moved item's sub-list.
    step(d, { type: "move_block", blockId: listId, parentId: last, index: block(d, last).children!.length });
    if (!attrsEqual(nestedAttrs, list.attrs)) step(d, { type: "set_block", blockId: listId, attrs: nestedAttrs ?? {} });
    return;
  }
  removeEmptyAncestors(d, listId);
}

/** The start of the selection as a point in a text block. */
function focusPoint(d: Draft): Point {
  const selection = d.selection;
  if (!selection) return notApplicable("Nothing is selected.");
  if (selection.kind === "text") return orderedRange(view(d), selection.anchor, selection.head).from;
  const first = blockOf(view(d), selection.blockIds[0]!);
  const text = first ? firstTextIn(first) : undefined;
  if (!text) return notApplicable("The selection holds no text block.");
  return { blockId: text.id, offset: 0 };
}

// The commands.

function insertTextCommand(d: Draft, args: Record<string, unknown>): void {
  const text = args.text;
  if (typeof text !== "string" || text.length === 0) return badArgs("insertText", "text must be a non-empty string.", 'Pass { text: "..." }.');
  if (text.length > MAX_INSERT_TEXT) return tooLarge(`text is longer than ${MAX_INSERT_TEXT} characters.`);
  replaceSelectionWithCaret(d);
  let point = requireCaret(d);
  const target = block(d, point.blockId);
  if (!target.content) return notApplicable("The caret is not in a text block.");
  // As `snapOffset`, but on every keystroke, so without joining the block's whole text.
  if (characterAround(view(d), target, point.offset) !== undefined) point = { blockId: point.blockId, offset: point.offset + 1 };
  const marks = typingMarks(d, point);
  // A caption is one line: pasted line breaks become spaces.
  const lines = specOf(d, target.type)?.code ? [text] : target.type === "table_caption" ? [text.replace(/\r\n|\r|\n/g, " ")] : text.split(/\r\n|\r|\n/);
  if (lines.length > MAX_INSERT_BLOCKS) return tooLarge(`text has more than ${MAX_INSERT_BLOCKS} lines.`);
  if (lines.length > 1 && joinsCode(d, target)) {
    const inlines = lines.flatMap((line, i): Inline[] => [...(i > 0 ? [{ type: "hard_break" }] : []), ...(line.length > 0 ? [textRun(line, marks)] : [])]);
    step(d, { type: "insert_inline", blockId: point.blockId, offset: point.offset, inlines });
    return setCaret(d, { blockId: point.blockId, offset: point.offset + contentLength(inlines) });
  }
  const insertLine = (line: string): void => {
    if (line.length === 0) return;
    step(d, { type: "insert_inline", blockId: point.blockId, offset: point.offset, inlines: [textRun(line, marks)] });
    point = { blockId: point.blockId, offset: point.offset + line.length };
  };
  insertLine(lines[0]!);
  if (lines.length > 1) {
    // Split at the caret once, so the text after it isn't moved again for every line.
    setCaret(d, point);
    splitBlockCommand(d, false);
    const rest = requireCaret(d);
    // Enter at the start of a block puts an empty one above it instead of splitting it.
    const place = placeOf(view(d), rest.blockId)!;
    const above = rest.blockId === point.blockId ? peekSiblings(view(d), place.parentId)[place.index - 1]!.id : point.blockId;
    insertLinesAfter(d, above, block(d, rest.blockId), lines.slice(1, -1), marks);
    point = rest;
    insertLine(lines[lines.length - 1]!);
  }
  setCaret(d, point);
}

/** Whether a text block is suggested to join a code block, where a new line is a line break: accepting the join makes it one. */
function joinsCode(d: Draft, target: Block): boolean {
  const spec = specOf(d, target.type);
  if (target.suggestion?.kind !== "join" || !d.suggest || !spec || spec.code || !d.state.schema.atoms.has("hard_break") || (spec.atoms && !spec.atoms.includes("hard_break"))) return false;
  const host = joinHost(view(d), target);
  return host !== undefined && specOf(d, host.type)?.code === true;
}

/** How much work one replaceText may do, about a second: ranges times the runs of the block they are in. */
const REPLACE_WORK_LIMIT = 20_000_000;
/** How many characters cost as much to go over as one run does. */
const CHARACTERS_PER_RUN = 50;

function replaceTextCommand(d: Draft, args: Record<string, unknown>): void {
  const { ranges, text } = args;
  if (typeof text !== "string" || /[\r\n]/.test(text)) return badArgs("replaceText", "text must be a string without line breaks.", 'Pass { text: "..." }, or an empty string to delete the ranges.');
  if (!Array.isArray(ranges) || ranges.length === 0) return badArgs("replaceText", "ranges must be a non-empty list.", "Pass { ranges: [{ blockId, from, to }, ...] }, as findText returns them.");
  const byBlock = new Map<BlockId, TextRange[]>();
  for (const range of ranges as unknown[]) {
    const { blockId, from, to } = (typeof range === "object" && range !== null ? range : {}) as Partial<TextRange>;
    if (typeof blockId !== "string" || !Number.isInteger(from) || !Number.isInteger(to) || from! < 0 || to! <= from!) return badArgs("replaceText", "each range is { blockId, from, to } with to after from.", "Pass ranges as findText returns them.");
    const inBlock = byBlock.get(blockId);
    if (inBlock) inBlock.push(range as TextRange);
    else byBlock.set(blockId, [range as TextRange]);
  }
  let work = 0;
  for (const [blockId, inBlock] of byBlock) {
    const content = block(d, blockId).content ?? [];
    // While suggesting, each replacement leaves two more runs in the block than there were.
    const runs = content.length + (d.suggest ? 2 * inBlock.length : 0);
    work += inBlock.length * (runs + contentLength(content) / CHARACTERS_PER_RUN);
  }
  if (work > REPLACE_WORK_LIMIT) return abort("too_complex", `This would replace ${ranges.length} ranges in long blocks, more than one command does at once.`, "Replace fewer ranges at a time.");
  for (const [blockId, inBlock] of byBlock) {
    const target = block(d, blockId);
    if (!target.content || specOf(d, target.type)?.kind !== "text") return notApplicable("Only text in a text block can be replaced.");
    const covered = contentText(target.content);
    // From the last to the first, so the offsets of those still to replace stay right.
    inBlock.sort((a, b) => b.from - a.from);
    for (const [i, { from, to }] of inBlock.entries()) {
      if (to > (inBlock[i - 1]?.from ?? covered.length)) return badArgs("replaceText", "the ranges overlap or go past the end of a block.", "Find the text again in the current document.");
      if (splitsPair(covered, from) || splitsPair(covered, to) || covered.slice(from, to).includes("\uFFFC")) return badArgs("replaceText", "a range covers something that is not text, or part of a character.", "Pass ranges as findText returns them.");
      if (covered.slice(from, to) === text) continue;
      const marks = withoutSuggestionMarks(inlineAt(target.content, from)?.marks ?? []);
      step(d, { type: "remove_inline", blockId, offset: from, length: to - from });
      if (text.length === 0) continue;
      // A suggested deletion leaves the text in place: its replacement goes after it.
      const offset = d.suggest ? to - d.suggest.removedCount : from;
      step(d, { type: "insert_inline", blockId, offset, inlines: [marks.length > 0 ? { text, marks } : { text }] });
    }
  }
}

const textRun = (text: string, marks: readonly Mark[]): Inline => (marks.length > 0 ? { text, marks } : { text });

/**
 * Puts each line in a text block of its own after the block `id`, of the type of `like`; in a list, each in an
 * item of its own. Each block is split off the end of the one before, as when the lines are typed, so an undo
 * joins them again with what others typed in them since.
 */
function insertLinesAfter(d: Draft, id: BlockId, like: Block, lines: readonly string[], marks: readonly Mark[]): void {
  if (lines.length === 0) return;
  const { parentId } = placeOf(view(d), id)!;
  const itemId = isItem(d, parentId) ? parentId! : null;
  const itemType = itemId === null ? null : shellOf(view(d), itemId)!.type;
  const listId = itemId === null ? null : parentOf(d, itemId);
  let itemIndex = itemId === null ? 0 : placeOf(view(d), itemId)!.index;
  const added = addLinesAfter(d, id, () => {
    let above = block(d, id);
    let offset = contentLength(above.content!);
    for (const line of lines) {
      const newId = newBlockId(d);
      const typeChange = above.type === like.type && attrsEqual(above.attrs, like.attrs) ? {} : { newBlockType: like.type, newBlockAttrs: like.attrs ?? {} };
      step(d, { type: "split_block", blockId: above.id, offset, newBlockId: newId, ...typeChange });
      if (itemType !== null) {
        const newItemId = newBlockId(d);
        step(d, { type: "insert_block", parentId: listId, index: ++itemIndex, block: { id: newItemId, type: itemType, children: [] } });
        step(d, { type: "move_block", blockId: newId, parentId: newItemId, index: 0 });
      }
      if (line.length > 0) step(d, { type: "insert_inline", blockId: newId, offset: 0, inlines: [textRun(line, marks)] });
      above = { id: newId, type: like.type, ...(like.attrs ? { attrs: like.attrs } : {}) };
      offset = line.length;
    }
    return above.id;
  });
  if (!added.ok) throw new Abort(added.error);
}

function refuseWhileSuggesting(what: string): never {
  throw new Abort(suggestionUnsupported(what).error);
}

function deleteBackwardCommand(d: Draft): void {
  if (d.selection && !caretOf(d)) return deleteSelectionCommand(d, "after");
  let point = requireCaret(d);
  if (d.suggest) {
    // Text suggested to join the line before is part of that line already: Backspace goes on there.
    while (skipDeletedText(block(d, point.blockId).content ?? [], point.offset, -1) === 0) {
      const before = keptTextNear(view(d), point.blockId, "before");
      if (!before || joinedAfter(d, before.id) !== point.blockId) break;
      setCaret(d, (point = { blockId: before.id, offset: lengthOf(d, before.id) }));
    }
  }
  if (point.offset === 0) return joinBackwardCommand(d);
  const text = textOf(d, point.blockId);
  let end = snapOffset(text, point.offset);
  // Suggestion mode leaves struck text in place: Backspace goes on to the text before it, or joins the block before.
  if (d.suggest) end = skipDeletedText(block(d, point.blockId).content ?? [], end, -1);
  if (d.suggest && end === 0) {
    setCaret(d, { blockId: point.blockId, offset: 0 });
    return joinBackwardCommand(d);
  }
  const start = previousBoundary(text, end);
  step(d, { type: "remove_inline", blockId: point.blockId, offset: start, length: end - start });
  setCaret(d, { blockId: point.blockId, offset: start });
}

function deleteForwardCommand(d: Draft): void {
  if (d.selection && !caretOf(d)) return deleteSelectionCommand(d);
  let point = requireCaret(d);
  let text = textOf(d, point.blockId);
  if (d.suggest) {
    // Text suggested to join this line is part of it already: Delete goes on in it.
    while (skipDeletedText(block(d, point.blockId).content ?? [], Math.min(point.offset, text.length), 1) >= text.length) {
      const joined = joinedAfter(d, point.blockId);
      if (joined === undefined) break;
      setCaret(d, (point = { blockId: joined, offset: 0 }));
      text = textOf(d, joined);
    }
  }
  if (point.offset >= text.length) return joinForwardCommand(d);
  let start = snapOffset(text, point.offset);
  if (d.suggest) start = skipDeletedText(block(d, point.blockId).content ?? [], start, 1);
  if (start >= text.length) {
    // Only struck text is left after the caret: Delete joins the block after.
    setCaret(d, { blockId: point.blockId, offset: text.length });
    return joinForwardCommand(d);
  }
  const end = nextBoundary(text, start);
  step(d, { type: "remove_inline", blockId: point.blockId, offset: start, length: end - start });
  // Struck text stays: the caret goes after it, so the next Delete takes the next character.
  setCaret(d, { blockId: point.blockId, offset: d.suggest ? end - d.suggest.removedCount : start });
}

/** Whether a text block is suggested to become one with the line before or after it. */
function isInJoin(d: Draft, line: Block): boolean {
  return line.suggestion?.kind === "join" || joinedAfter(d, line.id) !== undefined;
}

/**
 * Where Enter goes while suggesting, from the start of a line that is suggested to join text elsewhere (a list item, a
 * code block): to the end of that text. Splitting the line where it still is would make another item or line of code.
 */
function enterBeforeJoined(d: Draft, point: Point): Point {
  while (block(d, point.blockId).suggestion?.kind === "join" && skipDeletedText(block(d, point.blockId).content ?? [], point.offset, -1) === 0) {
    const before = keptTextNear(view(d), point.blockId, "before");
    if (!before || joinedAfter(d, before.id) !== point.blockId) break;
    if (parentOf(d, before.id) === parentOf(d, point.blockId) && !specOf(d, before.type)?.code === !specOf(d, block(d, point.blockId).type)?.code) break;
    point = { blockId: before.id, offset: lengthOf(d, before.id) };
  }
  return point;
}

/** The text block right after text block `id` when it is suggested to join it. What is suggested for removal between them is gone already. */
function joinedAfter(d: Draft, id: BlockId): BlockId | undefined {
  let next = nextBlock(view(d), id, true);
  while (next && isGone(next)) next = nextBlock(view(d), next.id, true);
  const text = next && specOf(d, next.type)?.kind !== "atom" ? edgeOf(d, next, "first") : undefined;
  return text?.suggestion?.kind === "join" && specOf(d, text.type) && regionOf(d, text.id) === regionOf(d, id) && keptTextNear(view(d), text.id, "before")?.id === id ? text.id : undefined;
}

/**
 * The text block a join reaches at the first or last edge of `start`, or the outermost block of
 * unknown type met first on the way there. Content this schema doesn't know can't be joined into
 * or out of, and the user can't see what it holds, so the join selects it whole instead; a second
 * Backspace or Delete then removes it.
 */
function edgeOf(d: Draft, start: Block, edge: "first" | "last"): Block | undefined {
  const stack: Block[] = [start];
  while (stack.length > 0) {
    const current = stack.pop()!;
    // While suggesting, a join passes over what is suggested for removal.
    if (d.suggest && current.suggestion?.kind === "remove") continue;
    if (!specOf(d, current.type) || current.content) return current;
    const children = current.children ?? [];
    // Pushed so the child at the edge is visited first.
    if (edge === "first") for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    else for (const child of children) stack.push(child);
  }
  return undefined;
}

/** The first or last text block in `container`; while suggesting, one that isn't suggested for removal. */
function keptEdge(d: Draft, container: Block, edge: "first" | "last"): Block | undefined {
  const found = d.suggest ? edgeOf(d, container, edge) : undefined;
  return found?.content ? found : edge === "first" ? firstTextIn(container) : lastTextIn(container);
}

function selectBlock(d: Draft, id: BlockId): void {
  d.selection = { kind: "blocks", blockIds: [id] };
}

/** Whether all that is left in `child` is text suggested to join a block outside `containerId`. */
function isJoinedOut(d: Draft, child: Block, containerId: BlockId | null): boolean {
  if (containerId === null || isGone(child)) return false;
  const stack: Block[] = [child];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isGone(current)) continue;
    if (current.children) {
      for (const inner of current.children) stack.push(inner);
      continue;
    }
    const host = current.suggestion?.kind === "join" ? joinHost(view(d), current) : undefined;
    if (!host || isWithin(view(d), host.id, containerId)) return false;
  }
  return true;
}

/** Puts everything in a toggle where the toggle is. */
function dissolveToggle(d: Draft, toggleId: BlockId): void {
  const children = keptChildren(d, block(d, toggleId)).map((child) => child.id);
  if (children.length === 0) return notApplicable("Everything in the toggle is suggested to leave it already.");
  refuseJoinedElsewhere(d, children);
  liftOutOf(d, toggleId, [toggleId], new Map());
}

function joinBackwardCommand(d: Draft): void {
  const point = requireCaret(d);
  if (point.offset !== 0) return notApplicable("joinBackward needs the caret at the start of a block.");
  const id = point.blockId;
  const place = placeOf(view(d), id)!;
  let before = place.index - 1;
  if (d.suggest) {
    // What is suggested for removal is gone already: Backspace reaches the block before it, or, with
    // nothing left before the caret's block, does what it does in the first block.
    const siblings = siblingsOf(view(d), place.parentId);
    // So is text suggested to join a block outside this container.
    while (before >= 0 && (isGone(siblings[before]!) || isJoinedOut(d, siblings[before]!, place.parentId))) before--;
  }
  const isFirst = before < 0;
  if (isTextRegion(block(d, id).type) || (isFirst && place.parentId !== null && isPane(block(d, place.parentId).type))) {
    const layoutId = parentOf(d, place.parentId!);
    // Columns nothing is written in go, as an empty list item does.
    if (block(d, place.parentId!).type === COLUMN && layoutId !== null && columnsIn(d, layoutId).every(isEmptyColumn)) return setColumnCount(d, layoutId, 1);
    if (block(d, place.parentId!).type === COLUMN) return stopAtRegion(d, id, null);
    return notApplicable("The caret is at the start of a table cell or column.");
  }
  if (isFirst && isItem(d, place.parentId)) {
    const above = joinsWithTick(d, id, place.parentId!);
    if (above !== null) return setCaret(d, joinText(d, id, above));
    return liftItem(d, place.parentId!);
  }
  if (before >= 0) {
    const previous = siblingsOf(view(d), place.parentId)[before]!;
    if (specOf(d, previous.type)?.kind === "atom") {
      if (isTableStructureType(previous.type)) return notApplicable("The caret is at the start of a table cell.");
      step(d, { type: "remove_block", blockId: previous.id });
      return;
    }
    const target = edgeOf(d, previous, "last");
    if (!target) return notApplicable("There is no text block before the caret to join with.");
    // The cell edge comes first: content past it, known or not, is never selected or joined from here.
    if (regionOf(d, target.id) !== regionOf(d, id)) {
      const text = editableTextNear(d, id, "before");
      return stopAtRegion(d, id, text ? { blockId: text.id, offset: lengthOf(d, text.id) } : null);
    }
    if (!specOf(d, target.type)) return selectBlock(d, target.id);
    setCaret(d, joinText(d, id, target.id));
    return;
  }
  if (place.parentId !== null && block(d, place.parentId).type === TOGGLE) {
    // At the start of a toggle's title: everything comes out of the toggle, so nothing under it becomes a title.
    return dissolveToggle(d, place.parentId);
  }
  if (place.parentId !== null) {
    // First block of a container that is not a list item (e.g. a blockquote): move it out, before the container.
    const containerPlace = placeOf(view(d), place.parentId)!;
    step(d, { type: "move_block", blockId: id, parentId: containerPlace.parentId, index: containerPlace.index });
    removeEmptyAncestors(d, place.parentId);
    return;
  }
  const own = block(d, id);
  const defaultType = d.state.schema.defaultBlock;
  if (own.type === defaultType) return notApplicable("The caret is at the start of the document.");
  conformContent(d, id, defaultType);
  step(d, { type: "set_block", blockId: id, blockType: defaultType, attrs: {} });
}

function joinForwardCommand(d: Draft): void {
  const point = requireCaret(d);
  if (point.offset !== lengthOf(d, point.blockId)) return notApplicable("joinForward needs the caret at the end of a block.");
  let next = nextBlock(view(d), point.blockId, true);
  // What is suggested for removal is gone already: Delete reaches the block after it.
  while (d.suggest && next && isGone(next)) next = nextBlock(view(d), next.id, true);
  if (!next) return notApplicable("The caret is at the end of the document.");
  const region = regionOf(d, point.blockId);
  if (specOf(d, next.type)?.kind === "atom") {
    if (isTableStructureType(next.type) || regionOf(d, next.id) !== region) return notApplicable("The caret is at the end of a table cell.");
    step(d, { type: "remove_block", blockId: next.id });
    return;
  }
  const source = edgeOf(d, next, "first");
  if (!source) return notApplicable("There is no text block after the caret to join with.");
  // The cell edge comes first: content past it, known or not, is never selected or joined from here.
  if (regionOf(d, source.id) !== region) {
    const text = editableTextNear(d, point.blockId, "after");
    return stopAtRegion(d, point.blockId, text ? { blockId: text.id, offset: 0 } : null);
  }
  if (!specOf(d, source.type)) return selectBlock(d, source.id);
  const toggle = toggleTitled(d, source.id, next.id);
  if (toggle !== null) {
    // Joining only the title would make the line under it the title. An empty line before the toggle goes instead;
    // after any other text the toggle comes apart, as with Backspace at its start.
    const isEmptyLineBefore = lengthOf(d, point.blockId) === 0 && placeOf(view(d), point.blockId)!.parentId === placeOf(view(d), next.id)!.parentId;
    if (!isEmptyLineBefore) return dissolveToggle(d, toggle);
    step(d, { type: "remove_block", blockId: point.blockId });
    setCaret(d, { blockId: source.id, offset: 0 });
    return;
  }
  setCaret(d, joinText(d, source.id, point.blockId));
}

/** The outermost toggle, `within` or in it, whose title starts with text block `id`; null when there is none. */
function toggleTitled(d: Draft, id: BlockId, within: BlockId): BlockId | null {
  let outermost: BlockId | null = null;
  for (let current: BlockId | null = id; current !== null; current = placeOf(view(d), current)!.parentId) {
    if (block(d, current).type === TOGGLE) outermost = current;
    if (current === within) break;
  }
  return outermost;
}

/** Enter. With `exitsEmptyItem` false (line breaks in inserted text), an empty list item is split like any other. */
function splitBlockCommand(d: Draft, exitsEmptyItem = true): void {
  // Enter over selected blocks splits the empty block that replaced them, as typing a line break would.
  if (replaceSelectionWithCaret(d)) exitsEmptyItem = false;
  const point = d.suggest ? enterBeforeJoined(d, requireCaret(d)) : requireCaret(d);
  const target = block(d, point.blockId);
  if (target.type === "table_caption") return notApplicable("A caption is one line.");
  const spec = specOf(d, target.type);
  const text = textOf(d, target.id);
  const offset = snapOffset(text, point.offset);
  if (spec?.code) {
    if (offset === text.length && text.endsWith("\n")) {
      // Enter on an empty last line leaves the code block.
      const id = newBlockId(d);
      step(d, { type: "remove_inline", blockId: target.id, offset: text.length - 1, length: 1 });
      step(d, { type: "split_block", blockId: target.id, offset: text.length - 1, newBlockId: id, newBlockType: spec.next ?? d.state.schema.defaultBlock, newBlockAttrs: {} });
      setCaret(d, { blockId: id, offset: 0 });
      return;
    }
    step(d, { type: "insert_inline", blockId: target.id, offset, inlines: [{ text: "\n" }] });
    setCaret(d, { blockId: target.id, offset: offset + 1 });
    return;
  }
  if (joinsCode(d, target)) {
    step(d, { type: "insert_inline", blockId: target.id, offset, inlines: [{ type: "hard_break" }] });
    setCaret(d, { blockId: target.id, offset: offset + 1 });
    return;
  }
  const place = placeOf(view(d), target.id)!;
  // While suggesting, text that is only struck reads as nothing: as the end of the line, or as an empty line.
  const isAtEnd = d.suggest ? skipDeletedText(target.content!, offset, 1) >= text.length && !isJoinedByTextAfter(view(d), target) : offset === text.length;
  const isEmptyLine = d.suggest ? skipDeletedText(target.content!, 0, 1) >= text.length : text.length === 0;
  const newType = isAtEnd ? spec?.next ?? target.type : target.type;
  const typeChange = newType !== target.type ? { newBlockType: newType, newBlockAttrs: {} } : {};
  if (isItem(d, place.parentId)) {
    const itemId = place.parentId!;
    // Without its children: reading those here would copy the whole list again for each line of inserted text.
    const item = shellOf(view(d), itemId)!;
    // Enter in an empty item that holds nothing else leaves the list (or moves up a level).
    if (exitsEmptyItem && isEmptyLine && keptChildren(d, peekBlock(view(d), itemId)!).every((child) => child.id === target.id || isJoinedOut(d, child, itemId))) return liftItem(d, itemId);
    const listId = parentOf(d, itemId)!;
    const isAtStart = d.suggest ? skipDeletedText(target.content!, offset, -1) === 0 && target.suggestion?.kind !== "join" : offset === 0;
    // At the start of a ticked item the tick goes with the text: the item left above is a new, empty one to the reader.
    // Where someone else suggested a change to the item, no other can be suggested, so it stays.
    const isOthers = d.suggest && item.suggestion && !isOwnSuggestion(item.suggestion, d.suggest.actor);
    const movesTick = isAtStart && !isEmptyLine && place.index === 0 && isChecked(item) && !isOthers;
    const newTextId = newBlockId(d);
    step(d, { type: "split_block", blockId: target.id, offset, newBlockId: newTextId, ...typeChange });
    const newItemId = newBlockId(d);
    step(d, { type: "insert_block", parentId: listId, index: placeOf(view(d), itemId)!.index + 1, block: { id: newItemId, type: item.type, ...(movesTick ? { attrs: { checked: true } } : {}), children: [] } });
    if (movesTick) setTicked(d, item, false);
    const moving = childIdsOf(view(d), itemId)!.slice(place.index + 1);
    moveLineEnd(d, moving, newItemId);
    setCaret(d, { blockId: newTextId, offset: 0 });
    return;
  }
  if (exitsEmptyItem && isEmptyLine && place.parentId !== null && leavesColumns(d, place.parentId, target)) return;
  if (exitsEmptyItem && isEmptyLine && place.parentId !== null) {
    // Enter in the empty last block of a quote leaves it, as in an empty list item.
    const parent = block(d, place.parentId);
    const parentPlace = placeOf(view(d), parent.id)!;
    if (keptChildren(d, parent).at(-1)?.id === target.id && wrapperTypes(d).includes(parent.type) && canHold(d, parentPlace.parentId, target.type)) {
      step(d, { type: "move_block", blockId: target.id, parentId: parentPlace.parentId, index: parentPlace.index + 1 });
      removeEmptyAncestors(d, parent.id);
      setCaret(d, { blockId: target.id, offset: 0 });
      return;
    }
  }
  if (offset === 0 && !isEmptyLine) {
    // Enter at the start keeps the block (and its id) and opens an empty one above it.
    const id = newBlockId(d);
    // Above a toggle's title is above the toggle.
    const isTitle = place.parentId !== null && block(d, place.parentId).type === TOGGLE && keptChildren(d, block(d, place.parentId))[0]?.id === target.id;
    const above = isTitle ? placeOf(view(d), place.parentId!)! : place;
    if (isTitle && canHold(d, above.parentId, d.state.schema.defaultBlock)) {
      step(d, { type: "insert_block", parentId: above.parentId, index: above.index, block: { id, type: d.state.schema.defaultBlock, content: [] } });
      setCaret(d, { blockId: target.id, offset: 0 });
      return;
    }
    step(d, { type: "insert_block", parentId: place.parentId, index: place.index, block: { id, type: target.type, ...(target.attrs ? { attrs: target.attrs } : {}), content: [] } });
    setCaret(d, { blockId: target.id, offset: 0 });
    return;
  }
  const id = newBlockId(d);
  step(d, { type: "split_block", blockId: target.id, offset, newBlockId: id, ...typeChange });
  setCaret(d, { blockId: id, offset: 0 });
}

function selectedTextBlocks(d: Draft): BlockId[] {
  return selectedSegments(d).map((segment) => segment.blockId);
}

function setBlockTypeCommand(d: Draft, args: Record<string, unknown>): void {
  const type = args.type;
  const spec = typeof type === "string" ? specOf(d, type) : undefined;
  if (typeof type !== "string" || !spec || spec.kind !== "text" || isTableStructureType(type)) {
    const textTypes = [...d.state.schema.blocks].filter(([name, s]) => s.kind === "text" && !isTableStructureType(name)).map(([name]) => name);
    return badArgs("setBlockType", `${JSON.stringify(type)} is not a text block type.`, `Use one of: ${textTypes.join(", ")}.`);
  }
  const attrs = args.attrs;
  if (!isAttrsArg(attrs)) return badArgs("setBlockType", "attrs must be an object.", "Pass attrs as a JSON object.");
  const blockId = args.blockId;
  if (blockId !== undefined && (typeof blockId !== "string" || specOf(d, blockOf(view(d), blockId)?.type ?? "")?.kind !== "text")) {
    return badArgs("setBlockType", "blockId must be the id of a text block.", "Pass the id of a text block in the document, or leave it out.");
  }
  const ids = (blockId === undefined ? selectedTextBlocks(d) : [blockId]).filter((id) => !isTableStructureType(block(d, id).type));
  if (ids.length === 0) return notApplicable("No text block is selected.");
  // While suggesting, text suggested to join a block takes that block's type, so that is the one to change.
  const hosts = d.suggest ? new Set(ids.map((id) => joinHost(view(d), block(d, id))?.id ?? id)) : ids;
  for (const id of hosts) {
    const current = block(d, id);
    if (current.type === type && attrsEqual(current.attrs, attrs)) continue;
    conformContent(d, id, type);
    step(d, { type: "set_block", blockId: id, blockType: type, attrs: attrs ?? {} });
  }
}

function toggleListCommand(d: Draft, args: Record<string, unknown>): void {
  const type = args.type;
  const itemType = typeof type === "string" ? d.state.schema.listItems.get(type) : undefined;
  if (typeof type !== "string" || !itemType) return badArgs("toggleList", `${JSON.stringify(type)} is not a list type.`, `Use one of: ${[...d.state.schema.listItems.keys()].join(", ")}.`);
  const ids = selectedTextBlocks(d).filter((id) => !isTableStructureType(block(d, id).type) && isKept(d, id));
  if (ids.length === 0) return notApplicable("No text block is selected.");
  refuseJoinedElsewhere(d, ids);
  const owners = ids.map((id) => itemOf(d, id));
  if (owners.every((owner) => owner && owner.list.type === type)) {
    liftItems(d, [...new Set(owners.map((owner) => owner!.item.id))]);
    return;
  }
  if (owners.every((owner) => owner !== null)) {
    for (const id of new Set(owners.map((owner) => owner!.list.id))) {
      step(d, { type: "set_block", blockId: id, blockType: type, attrs: {} });
      for (const item of block(d, id).children!) {
        if (item.type !== itemType) step(d, { type: "set_block", blockId: item.id, blockType: itemType, attrs: {} });
      }
    }
    return;
  }
  // Each cell's blocks are wrapped on their own, so no list reaches across cells.
  const groups = new Map<BlockId | null, BlockId[]>();
  for (const id of ids) {
    const region = regionOf(d, id);
    const group = groups.get(region);
    if (group) group.push(id);
    else groups.set(region, [id]);
  }
  for (const group of groups.values()) wrapInList(d, group, type, itemType);
}

/** Wraps the children of the deepest common container of `ids` in a new list, one item each. */
function wrapInList(d: Draft, ids: readonly BlockId[], type: string, itemType: string): void {
  const first = ids[0]!;
  const last = ids[ids.length - 1]!;
  let container = parentOf(d, first);
  while (container !== null && !isWithin(view(d), last, container)) container = parentOf(d, container);
  const childOf = (id: BlockId): BlockId => {
    let current = id;
    while (parentOf(d, current) !== container) current = parentOf(d, current)!;
    return current;
  };
  const siblings = siblingsOf(view(d), container);
  const start = placeOf(view(d), childOf(first))!.index;
  const end = placeOf(view(d), childOf(last))!.index;
  const wrapped = siblings.slice(start, end + 1).map((child) => child.id);
  const listId = newBlockId(d);
  step(d, { type: "insert_block", parentId: container, index: start, block: { id: listId, type, children: [] } });
  wrapped.forEach((id, i) => {
    const itemId = newBlockId(d);
    step(d, { type: "insert_block", parentId: listId, index: i, block: { id: itemId, type: itemType, children: [] } });
    step(d, { type: "move_block", blockId: id, parentId: itemId, index: 0 });
  });
}

/** Whether blocks of this type can be ticked: the schema gives them a `checked` attr, as it does to-do items. */
function isCheckable(d: Draft, type: string): boolean {
  return ownValue(specOf(d, type)?.attrs, "checked") !== undefined;
}

function isChecked(target: Block): boolean {
  return ownValue(target.attrs, "checked") === true;
}

/** The nearest block around `id`, or itself, that can be ticked. Text in a table cell has none outside its cell. */
function checkableAround(d: Draft, id: BlockId): BlockId | null {
  for (let current: BlockId | null = id; current !== null; current = parentOf(d, current)) {
    const { type } = shellOf(view(d), current)!;
    if (isCheckable(d, type)) return current;
    if (isTextRegion(type)) return null;
  }
  return null;
}

function toggleCheckedCommand(d: Draft, args: Record<string, unknown>): void {
  const { blockId } = args;
  if (blockId !== undefined && typeof blockId !== "string") return badArgs("toggleChecked", "blockId must be a block id.", "Pass { blockId }, or nothing for the selection's items.");
  if (blockId !== undefined && !isCheckable(d, block(d, blockId).type)) return badArgs("toggleChecked", `block "${blockId}" is not a to-do item.`, "Pass the id of a to-do item.");
  const ids = blockId !== undefined ? [blockId] : [...new Set(selectedTextBlocks(d).map((id) => checkableAround(d, id)))].filter((id) => id !== null);
  const items = ids.filter((id) => isKept(d, id)).map((id) => block(d, id));
  if (items.length === 0) return notApplicable("No to-do item is selected.", "Put the caret in a to-do item, or pass blockId.");
  const willBeChecked = !items.every(isChecked);
  for (const item of items) {
    if (isChecked(item) !== willBeChecked) setTicked(d, item, willBeChecked);
  }
}

function setBlockAttrsCommand(d: Draft, args: Record<string, unknown>): void {
  const { blockId, attrs } = args;
  if (typeof blockId !== "string" || !isKept(d, blockId)) return badArgs("setBlockAttrs", "blockId must be the id of a block in the document.", "Pass { blockId, attrs }.");
  if (typeof attrs !== "object" || attrs === null || Array.isArray(attrs)) return badArgs("setBlockAttrs", "attrs must be an object.", "Pass { blockId, attrs: { ... } }.");
  const before = block(d, blockId).attrs ?? {};
  const after = Object.fromEntries(Object.entries({ ...before, ...attrs }).filter(([name, value]) => value !== null || !Object.hasOwn(attrs, name))) as Attrs;
  if (!attrsEqual(before, after)) step(d, { type: "set_block", blockId, attrs: after });
}

/** What is left of a block's suggestion once its suggested type and attrs are taken back: a move, or nothing. */
function withoutChange({ previous: _previous, ...others }: BlockSuggestion): BlockSuggestion | null {
  return others.kind === "move" ? others : null;
}

/** The columns of a layout, while suggesting without those suggested for removal. */
function columnsIn(d: Draft, layoutId: BlockId): Block[] {
  return keptChildren(d, block(d, layoutId)).filter((child) => child.type === COLUMN);
}

/** The columns around a block, or null. They are always at the top level. */
function layoutAround(d: Draft, id: BlockId): BlockId | null {
  const top = childUnder(d, id, null);
  return block(d, top).type === COLUMNS ? top : null;
}

/** Enter on the empty last line of the last column goes on after the columns, as in a quote. A column's only line stays. */
function leavesColumns(d: Draft, columnId: BlockId, line: Block): boolean {
  const layoutId = parentOf(d, columnId);
  if (layoutId === null || block(d, columnId).type !== COLUMN || columnsIn(d, layoutId).at(-1)?.id !== columnId) return false;
  const lines = keptChildren(d, block(d, columnId));
  if (lines.length < 2 || lines.at(-1)!.id !== line.id) return false;
  const place = placeOf(view(d), layoutId)!;
  if (!canHold(d, place.parentId, line.type)) return false;
  const next = siblingsOf(view(d), place.parentId)[place.index + 1];
  if (next?.content?.length === 0 && !d.suggest) {
    // There is an empty line after the columns already.
    step(d, { type: "remove_block", blockId: line.id });
    setCaret(d, { blockId: next.id, offset: 0 });
    return true;
  }
  step(d, { type: "move_block", blockId: line.id, parentId: place.parentId, index: place.index + 1 });
  setCaret(d, { blockId: line.id, offset: 0 });
  return true;
}

/** Gives a layout `count` columns; with 1, takes its blocks out of it. No text is lost. */
function setColumnCount(d: Draft, layoutId: BlockId, count: number): void {
  const columns = columnsIn(d, layoutId);
  for (let missing = count - columns.length; count >= MIN_COLUMNS && missing > 0; missing--) {
    const last = columnsIn(d, layoutId).at(-1);
    const index = last ? placeOf(view(d), last.id)!.index + 1 : block(d, layoutId).children!.length;
    const column: Block = { id: newBlockId(d), type: COLUMN, children: [{ id: newBlockId(d), type: d.state.schema.defaultBlock, content: [] }] };
    step(d, { type: "insert_block", parentId: layoutId, index, block: column });
  }
  if (count >= MIN_COLUMNS && columns.length <= count) return;
  refuseJoinedElsewhere(d, columns.flatMap((column) => keptChildren(d, column).map((child) => child.id)));
  // The column to go to when the caret's own goes.
  const caretColumn = d.selection?.kind === "text" ? columns.findIndex((column) => isWithin(view(d), (d.selection as { head: Point }).head.blockId, column.id)) : -1;
  const empty = new Set<BlockId>();
  for (let i = columns.length - 1; i >= 0 && columns.length - empty.size > count; i--) if (isEmptyColumn(columns[i]!)) empty.add(columns[i]!.id);
  const kept = columns.filter((column) => !empty.has(column.id));
  if (count === 1) {
    let at = placeOf(view(d), layoutId)!.index;
    // Content this schema doesn't know can sit between the columns: it comes out too.
    const leaving = keptChildren(d, block(d, layoutId)).filter((child) => !empty.has(child.id));
    for (const child of leaving) {
      const moved = child.type === COLUMN ? keptChildren(d, child).map((inner) => inner.id) : [child.id];
      for (const id of moved) step(d, { type: "move_block", blockId: id, parentId: null, index: ++at });
    }
    step(d, { type: "remove_block", blockId: layoutId });
  } else {
    for (const id of empty) step(d, { type: "remove_block", blockId: id });
    const last = kept[count - 1];
    for (const extra of kept.slice(count)) {
      for (const child of keptChildren(d, extra)) step(d, { type: "move_block", blockId: child.id, parentId: last!.id, index: block(d, last!.id).children!.length });
      step(d, { type: "remove_block", blockId: extra.id });
    }
  }
  if (caretColumn >= 0 && empty.has(columns[caretColumn]!.id)) {
    const near = columns.slice(0, caretColumn).reverse().find((column) => !empty.has(column.id)) ?? kept[0];
    const text = near && keptChildren(d, near).map((child) => lastTextIn(child)).filter((found) => found !== undefined).at(-1);
    if (text && blockOf(view(d), text.id)) setCaret(d, { blockId: text.id, offset: lengthOf(d, text.id) });
  }
}

function setColumnsCommand(d: Draft, args: Record<string, unknown>): void {
  const { count, columnsId } = args;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_COLUMNS) {
    return badArgs("setColumns", `count must be a whole number from 1 to ${MAX_COLUMNS}.`, "Pass { count: 2 }, or { count: 1 } to take the columns away.");
  }
  if (columnsId !== undefined && (typeof columnsId !== "string" || blockOf(view(d), columnsId)?.type !== COLUMNS || !isKept(d, columnsId))) {
    return badArgs("setColumns", "columnsId must be the id of a columns block.", "Pass the id of one in the document, or leave it out to use the selection.");
  }
  const ids = columnsId === undefined ? selectedBlocks(d).filter((id) => isKept(d, id)) : [columnsId as BlockId];
  if (ids.length === 0) return notApplicable("No block is selected.");
  const layoutId = layoutAround(d, ids[0]!);
  if (layoutId !== null && ids.every((id) => isWithin(view(d), id, layoutId))) return setColumnCount(d, layoutId, count);
  if (count < MIN_COLUMNS) return notApplicable("The selection is not in columns.");
  if (!canHold(d, null, COLUMNS)) return notApplicable("This schema has no columns.");
  const { start, end } = childRange(d, null, ids);
  const wrapped = view(d).doc.blocks.slice(start, end + 1).filter((child) => !(d.suggest && isGone(child)));
  // From inside a list, a quote or a table, a whole block the person isn't in would go in the first column.
  if (wrapped.length === 1 && !ids.includes(wrapped[0]!.id)) return notApplicable("Columns can't go inside another block.", "Put the caret in a block at the top level.");
  if (wrapped.some((child) => !canHold(d, null, child.type) || child.type === COLUMNS)) return notApplicable("Columns can't go inside columns.");
  refuseJoinedElsewhere(d, ids);
  const columns = Array.from({ length: count }, (_, i): Block => ({ id: newBlockId(d), type: COLUMN, children: i === 0 ? [] : [{ id: newBlockId(d), type: d.state.schema.defaultBlock, content: [] }] }));
  const layout: Block = { id: newBlockId(d), type: COLUMNS, children: columns };
  step(d, { type: "insert_block", parentId: null, index: start, block: layout });
  wrapped.forEach((child, i) => step(d, { type: "move_block", blockId: child.id, parentId: columns[0]!.id, index: i }));
  // Something to type into after the columns.
  const place = placeOf(view(d), layout.id)!;
  if (place.index === view(d).doc.blocks.length - 1) step(d, { type: "insert_block", parentId: null, index: place.index + 1, block: { id: newBlockId(d), type: d.state.schema.defaultBlock, content: [] } });
}

/** Most blocks a layout with a wrong number of columns may hold for an edit in it to put it right. */
const MAX_FIXED_BLOCKS = 5_000;

/**
 * Puts right the columns the caret is in when others' edits left one, or more than the most there may be: one is taken out
 * of the layout, and past the most, empty ones go and the others join the last. Part of the edit, so one undo takes both back.
 */
function fixColumnsAround(d: Draft): void {
  const selection = d.selection;
  const id = selection?.kind === "text" ? selection.head.blockId : selection?.blockIds[0];
  if (d.suggest || id === undefined || !blockOf(view(d), id)) return;
  const layoutId = layoutAround(d, id);
  if (layoutId === null) return;
  const columns = columnsIn(d, layoutId);
  if (columns.length >= MIN_COLUMNS && columns.length <= MAX_COLUMNS) return;
  if (columns.reduce((count, column) => count + 1 + (column.children?.length ?? 0), 0) > MAX_FIXED_BLOCKS) return;
  setColumnCount(d, layoutId, columns.length < MIN_COLUMNS ? 1 : MAX_COLUMNS);
}

/** Container types `toggleContainer` takes: containers that are neither lists nor list items (e.g. blockquote). */
function wrapperTypes(d: Draft): string[] {
  const schema = d.state.schema;
  const itemTypes = new Set(schema.listItems.values());
  // Something that holds the container must also be able to hold one of its children, or there is
  // nothing to wrap and nowhere to lift to (a table, its rows and cells).
  const holdersOf = (type: string): (readonly string[])[] => [
    ...(schema.topLevel.has(type) ? [[...schema.topLevel]] : []),
    ...[...schema.blocks.values()].filter((spec) => spec.kind === "container" && spec.children?.includes(type)).map((spec) => spec.children!),
  ];
  return [...schema.blocks]
    .filter(([name, spec]) => spec.kind === "container" && !spec.list && !itemTypes.has(name))
    .filter(([name, spec]) => holdersOf(name).some((held) => spec.children?.some((child) => held.includes(child))))
    .map(([name]) => name);
}

/** While suggesting: refuses a structure command on text suggested to join a block in another container, where it will be once accepted. */
function refuseJoinedElsewhere(d: Draft, ids: readonly BlockId[]): void {
  if (!d.suggest) return;
  for (const id of ids) {
    const joining = block(d, id);
    const host = joining.suggestion?.kind === "join" ? joinHost(view(d), joining) : undefined;
    if ((host && parentOf(d, host.id) !== parentOf(d, id)) || followsJoinedText(d, id)) refuseAroundJoined();
  }
}

function refuseAroundJoined(): never {
  return refuseWhileSuggesting("a change around text that is suggested to join a block in another container");
}

/** Whether a block is in a sub-list that goes with its item's text, which is suggested to join a block outside that item. */
function followsJoinedText(d: Draft, id: BlockId): boolean {
  for (let current = id, parentId = parentOf(d, id); parentId !== null; current = parentId, parentId = parentOf(d, parentId)) {
    if (specOf(d, shellOf(view(d), current)!.type)?.list !== true || !isItem(d, parentId)) continue;
    if (startsJoinedOut(d, peekBlock(view(d), parentId)!, current)) return true;
  }
  return false;
}

/** Whether an item's own text, before `child` when given, is suggested to join a block outside the item. */
function startsJoinedOut(d: Draft, item: Block, child?: BlockId): boolean {
  const first = item.children?.find((inner) => !isGone(inner));
  return first !== undefined && first.id !== child && isJoinedOut(d, first, item.id);
}

/** The blocks a structure command acts on: the selected blocks, or the text blocks a text selection touches. */
function selectedBlocks(d: Draft): BlockId[] {
  const selection = d.selection;
  if (selection?.kind === "blocks") return selection.blockIds.filter((id) => blockOf(view(d), id));
  return selectedTextBlocks(d);
}

/** The block itself or its nearest ancestor of this type, or null. */
function nearestOfType(d: Draft, id: BlockId, type: string): BlockId | null {
  let current: BlockId | null = id;
  while (current !== null && block(d, current).type !== type) current = parentOf(d, current);
  return current;
}

/** The child of `containerId` that is `id` or holds it. */
function childUnder(d: Draft, id: BlockId, containerId: BlockId | null): BlockId {
  let current = id;
  while (parentOf(d, current) !== containerId) current = parentOf(d, current)!;
  return current;
}

/** The first and last index among `containerId`'s children that hold any of `ids` (all of them for the container itself). */
function childRange(d: Draft, containerId: BlockId | null, ids: readonly BlockId[]): { start: number; end: number } {
  let start = Number.POSITIVE_INFINITY;
  let end = -1;
  const count = siblingsOf(view(d), containerId).length;
  for (const id of ids) {
    if (id === containerId) return { start: 0, end: count - 1 };
    if (containerId !== null && !isWithin(view(d), id, containerId)) continue;
    const index = placeOf(view(d), childUnder(d, id, containerId))!.index;
    start = Math.min(start, index);
    end = Math.max(end, index);
  }
  return { start, end };
}

/**
 * Moves the children of a container that hold `ids` out to its parent; the children after them stay
 * in a copy of the container. When the container goes, `replaced` records the blocks that took its place.
 */
function liftOutOf(d: Draft, containerId: BlockId, ids: readonly BlockId[], replaced: Map<BlockId, BlockId[]>): void {
  const container = block(d, containerId);
  // What is gone stays behind.
  const children = keptChildren(d, container).map((child) => child.id);
  const inRange = childRange(d, containerId, ids);
  const kept = new Set(children);
  const range = container.children!.slice(inRange.start, inRange.end + 1).filter((child) => kept.has(child.id));
  const start = children.indexOf(range[0]!.id);
  const end = start + range.length - 1;
  const parentId = parentOf(d, containerId);
  if (end < children.length - 1) {
    const tailId = newBlockId(d);
    const place = placeOf(view(d), containerId)!;
    step(d, { type: "insert_block", parentId, index: place.index + 1, block: { id: tailId, type: container.type, ...(container.attrs ? { attrs: container.attrs } : {}), ...(container.extra ? { extra: container.extra } : {}), children: [] } });
    children.slice(end + 1).forEach((id, i) => step(d, { type: "move_block", blockId: id, parentId: tailId, index: i }));
  }
  const at = placeOf(view(d), containerId)!.index + 1;
  children.slice(start, end + 1).forEach((id, i) => step(d, { type: "move_block", blockId: id, parentId, index: at + i }));
  if (childIdsOf(view(d), containerId)!.length === 0) {
    step(d, { type: "remove_block", blockId: containerId });
    replaced.set(containerId, children.slice(start, end + 1));
  }
}

/** Whether a block has these attrs, its defaults counted. */
function hasAttrs(d: Draft, target: Block, attrs: Attrs): boolean {
  const spec = specOf(d, target.type);
  return Object.entries(attrs).every(([key, value]) => attrsEqual({ v: ownValue(target.attrs, key) ?? ownValue(spec?.attrs, key)?.default ?? null }, { v: value }));
}

function canHold(d: Draft, containerId: BlockId | null, type: string): boolean {
  if (containerId === null) return d.state.schema.topLevel.has(type);
  return specOf(d, shellOf(view(d), containerId)!.type)?.children?.includes(type) ?? false;
}

/**
 * Puts the selected blocks in a container of `type`, or, when every one is already in one, moves
 * them out of it (one level). Wrapping takes the selected children of the deepest container that
 * may hold `type`; a selected container of `type` among them is merged in rather than nested.
 */
function toggleContainerCommand(d: Draft, args: Record<string, unknown>): void {
  const type = args.type;
  const types = wrapperTypes(d);
  if (typeof type !== "string" || !types.includes(type)) {
    return badArgs("toggleContainer", `${JSON.stringify(type)} is not a container type it can wrap blocks in.`, `Use one of: ${types.join(", ")}. Lists use toggleList.`);
  }
  const attrs = args.attrs;
  if (attrs !== undefined && (typeof attrs !== "object" || attrs === null || Array.isArray(attrs))) {
    return badArgs("toggleContainer", "attrs must be an object.", 'Pass { type, attrs: { ... } }, or leave attrs out.');
  }
  const containerId = args.containerId;
  if (containerId !== undefined && (typeof containerId !== "string" || blockOf(view(d), containerId)?.type !== type || !isKept(d, containerId))) {
    return badArgs("toggleContainer", `containerId must be the id of a ${type}.`, "Pass the id of a container of that type in the document, or leave it out.");
  }
  const ids = containerId !== undefined ? [containerId] : selectedBlocks(d).filter((id) => isKept(d, id));
  if (ids.length === 0) return notApplicable("No block is selected.");
  // Every block in it is suggested to go elsewhere: it goes too once that is accepted.
  if (containerId !== undefined && keptChildren(d, block(d, containerId)).length === 0) return notApplicable(`The ${type} holds nothing any more.`);
  refuseJoinedElsewhere(d, containerId === undefined ? ids : keptChildren(d, block(d, containerId)).map((child) => child.id));
  const selected = d.selection?.kind === "blocks" ? d.selection.blockIds : null;
  const replaced = new Map<BlockId, BlockId[]>();
  const owners = ids.map((id) => nearestOfType(d, id, type));
  const nests = args.nests === true && containerId === undefined;
  if (!nests && attrs !== undefined && owners.every((owner) => owner !== null)) {
    const changing = [...new Set(owners as BlockId[])].filter((id) => !hasAttrs(d, block(d, id), attrs as Attrs));
    if (changing.length > 0) {
      for (const id of changing) step(d, { type: "set_block", blockId: id, attrs: { ...block(d, id).attrs, ...(attrs as Attrs) } });
      return;
    }
    // Asked for by id, the container is to have these attrs, and does.
    if (containerId !== undefined) return;
  }
  if (!nests && owners.every((owner) => owner !== null)) {
    // A container inside another one being lifted moves out with it, so each block leaves one level:
    // group the blocks by the outermost lifted container they are in, and lift each group once.
    const lifting = new Set(owners as BlockId[]);
    const groups = new Map<BlockId, BlockId[]>();
    ids.forEach((id, i) => {
      let outermost = owners[i]!;
      for (let current = parentOf(d, outermost); current !== null; current = parentOf(d, current)) if (lifting.has(current)) outermost = current;
      const group = groups.get(outermost);
      if (group) group.push(id);
      else groups.set(outermost, [id]);
    });
    for (const [containerId, group] of groups) liftOutOf(d, containerId, group, replaced);
  } else {
    // The nearest container that holds every selected block and is not one of them: rank the first
    // block's ancestors once, then each block walks up to the nearest of them (blocks × depth).
    const ranks = new Map<BlockId, number>();
    const chain: BlockId[] = [];
    for (let current = parentOf(d, ids[0]!); current !== null; current = parentOf(d, current)) {
      ranks.set(current, chain.length);
      chain.push(current);
    }
    let rank = 0;
    for (const id of ids) {
      let current = parentOf(d, id);
      while (current !== null && !ranks.has(current)) current = parentOf(d, current);
      rank = Math.max(rank, current === null ? chain.length : ranks.get(current)!);
      if (rank === chain.length) break;
    }
    let container: BlockId | null = chain[rank] ?? null;
    while (container !== null && !canHold(d, container, type)) container = parentOf(d, container);
    if (!canHold(d, container, type)) return notApplicable(`A ${type} can't go here.`);
    const { start, end } = childRange(d, container, ids);
    const wrapped = siblingsOf(view(d), container).slice(start, end + 1).filter((child) => !(d.suggest && isGone(child)));
    const wrapperId = newBlockId(d);
    step(d, { type: "insert_block", parentId: container, index: start, block: { id: wrapperId, type, ...(attrs === undefined ? {} : { attrs: attrs as Attrs }), children: [] } });
    let index = 0;
    for (const child of wrapped) {
      // Only a plain container of the same type merges in; one with attrs or unknown fields stays nested, and so does a toggle, for its title.
      const merges = !nests && type !== TOGGLE && child.type === type && attrsEqual(child.attrs, undefined) && child.extra === undefined;
      if (!merges) {
        step(d, { type: "move_block", blockId: child.id, parentId: wrapperId, index: index++ });
        continue;
      }
      const grandchildren = keptChildren(d, block(d, child.id)).map((grandchild) => grandchild.id);
      for (const id of grandchildren) step(d, { type: "move_block", blockId: id, parentId: wrapperId, index: index++ });
      step(d, { type: "remove_block", blockId: child.id });
      replaced.set(child.id, grandchildren);
    }
  }
  // A blocks selection keeps covering the same blocks: a container that went is replaced by what it held.
  if (selected) d.selection = { kind: "blocks", blockIds: [...new Set(selected.flatMap((id) => replaced.get(id) ?? [id]))].filter((id) => blockOf(view(d), id)) };
}

/**
 * The list items Tab and Shift-Tab act on: the item the selection starts in, and every other item
 * of the same list that the selection touches, in list order. Items nested inside them move with
 * them; selected items in other lists or levels are left alone.
 */
function selectedItems(d: Draft): BlockId[] | null {
  const first = itemOf(d, focusPoint(d).blockId);
  if (!first) return null;
  const ids = new Set<BlockId>([first.item.id]);
  for (const textId of selectedTextBlocks(d)) {
    if (!isKept(d, textId)) continue;
    const owner = itemOf(d, textId);
    if (owner && owner.list.id === first.list.id) ids.add(owner.item.id);
  }
  return [...ids].sort((a, b) => placeOf(view(d), a)!.index - placeOf(view(d), b)!.index);
}

/** Nests an item under the item before it. False for the first item of a list. */
function indentItem(d: Draft, itemId: BlockId): boolean {
  const list = peekBlock(view(d), parentOf(d, itemId)!)!;
  const before = indexBefore(d, list.children!, placeOf(view(d), itemId)!.index);
  if (before < 0) return false;
  const previous = list.children![before]!;
  if (d.suggest && startsJoinedOut(d, previous)) refuseAroundJoined();
  const lastChild = keptChildren(d, previous).at(-1);
  if (lastChild && lastChild.type === list.type) {
    step(d, { type: "move_block", blockId: itemId, parentId: lastChild.id, index: lastChild.children!.length });
    return true;
  }
  const nestedId = newBlockId(d);
  step(d, { type: "insert_block", parentId: previous.id, index: previous.children?.length ?? 0, block: { id: nestedId, type: list.type, children: [] } });
  step(d, { type: "move_block", blockId: itemId, parentId: nestedId, index: 0 });
  return true;
}

function indentCommand(d: Draft): void {
  const items = selectedItems(d);
  if (!items) return notApplicable("The caret is not in a list item.");
  refuseJoinedElsewhere(d, selectedTextBlocks(d));
  // In list order, so each item joins the sub-list the one before it just went into. Leading first items stay.
  const moved = items.filter((id) => indentItem(d, id));
  if (moved.length === 0) return notApplicable("The first item of a list cannot be indented.");
}

function outdentCommand(d: Draft): void {
  const items = selectedItems(d);
  if (!items) return notApplicable("The caret is not in a list item.");
  refuseJoinedElsewhere(d, selectedTextBlocks(d));
  // In list order: an item's later siblings, selected or not, follow it out, and a numbered list goes on counting after each.
  liftItems(d, items);
}

function insertHardBreakCommand(d: Draft): void {
  replaceSelectionWithCaret(d);
  const point = requireCaret(d);
  const target = block(d, point.blockId);
  const spec = specOf(d, target.type);
  const offset = snapOffset(textOf(d, target.id), point.offset);
  if (spec?.code) {
    step(d, { type: "insert_inline", blockId: target.id, offset, inlines: [{ text: "\n" }] });
  } else {
    if (!d.state.schema.atoms.has("hard_break") || (spec?.atoms && !spec.atoms.includes("hard_break"))) return notApplicable("Hard breaks are not allowed here.");
    const marks = typingMarks(d, { blockId: target.id, offset });
    step(d, { type: "insert_inline", blockId: target.id, offset, inlines: [marks.length ? { type: "hard_break", marks } : { type: "hard_break" }] });
  }
  setCaret(d, { blockId: target.id, offset: offset + 1 });
}

/** The inline atom of `type` that is all that is selected, or null. */
function selectedAtom(d: Draft, type: string): Inline | null {
  if (d.selection?.kind !== "text") return null;
  const { from, to } = selectedRange(d, d.selection.anchor, d.selection.head);
  if (from.blockId !== to.blockId || to.offset !== from.offset + 1) return null;
  const inline = inlineAt(block(d, from.blockId).content ?? [], from.offset);
  return inline && "type" in inline && inline.type === type ? inline : null;
}

function insertAtomCommand(d: Draft, args: Record<string, unknown>): void {
  const type = args.type;
  const attrs = args.attrs;
  if (!isAttrsArg(attrs)) return badArgs("insertAtom", "attrs must be an object.", "Pass attrs as a JSON object.");
  const schema = d.state.schema;
  const isInlineAtom = typeof type === "string" && schema.atoms.has(type);
  const isBlockAtom = typeof type === "string" && schema.blocks.get(type)?.kind === "atom";
  if (typeof type !== "string" || (!isInlineAtom && !isBlockAtom)) {
    const names = [...schema.atoms.keys(), ...[...schema.blocks].filter(([, s]) => s.kind === "atom").map(([name]) => name)];
    return badArgs("insertAtom", `${JSON.stringify(type)} is not an atom type.`, `Use one of: ${names.join(", ")}.`);
  }
  const attrsField = attrs && Object.keys(attrs).length ? { attrs } : {};
  const replaced = isInlineAtom ? selectedAtom(d, type) : null;
  replaceSelectionWithCaret(d);
  const point = requireCaret(d);
  if (isInlineAtom) {
    const offset = snapOffset(textOf(d, point.blockId), point.offset);
    const marks = replaced ? withoutSuggestionMarks(replaced.marks ?? []) : typingMarks(d, { blockId: point.blockId, offset });
    step(d, { type: "insert_inline", blockId: point.blockId, offset, inlines: [{ type, ...attrsField, ...(marks.length ? { marks } : {}) }] });
    setCaret(d, { blockId: point.blockId, offset: offset + 1 });
    return;
  }
  // A block atom (image, horizontal rule) goes after the caret's block, replacing that block when it is empty.
  const target = block(d, point.blockId);
  if (target.type === "table_caption") return notApplicable("A caption holds only text and inline atoms.");
  const isEmpty = contentLength(target.content!) === 0;
  const itemId = parentOf(d, target.id);
  if (isEmpty && !d.suggest && itemId !== null && isItem(d, itemId) && block(d, itemId).children!.length === 1) {
    // An empty list item becomes the atom: the item leaves its list (splitting it), so no item starts with an atom.
    // While suggesting, the atom stays in the item: removing the line there would put it back in its list.
    const itemPlace = placeOf(view(d), itemId)!;
    const listParent = parentOf(d, itemPlace.parentId!);
    if (canHold(d, listParent, type) && canHold(d, listParent, target.type)) moveItemsOutOfList(d, itemPlace.parentId!, itemsOf(d, itemPlace.parentId!), itemPlace.index, itemPlace.index);
  }
  const place = placeOf(view(d), target.id)!;
  const atomId = newBlockId(d);
  step(d, { type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id: atomId, type, ...attrsField } });
  if (isEmpty) step(d, { type: "remove_block", blockId: target.id });
  const atomPlace = placeOf(view(d), atomId)!;
  const following = siblingsOf(view(d), atomPlace.parentId)[atomPlace.index + 1];
  if (following?.content) {
    setCaret(d, { blockId: following.id, offset: 0 });
    return;
  }
  const id = newBlockId(d);
  step(d, { type: "insert_block", parentId: atomPlace.parentId, index: atomPlace.index + 1, block: { id, type: schema.defaultBlock, content: [] } });
  setCaret(d, { blockId: id, offset: 0 });
}

function insertContentCommand(d: Draft, args: Record<string, unknown>): void {
  const slice: Slice = { ...readSlice(args), isCopied: args.isCopied === true };
  if (slice.blocks.length === 0) return;
  replaceSelectionWithCaret(d);
  const point = requireCaret(d);
  insertContentAt(d, slice, { blockId: point.blockId, offset: snapOffset(textOf(d, point.blockId), point.offset) });
}

function pointArg(d: Draft, args: Record<string, unknown>, name: string): Point {
  const point = args[name] as Partial<Point> | null | undefined;
  const id = typeof point === "object" && point !== null ? point.blockId : undefined;
  const content = typeof id === "string" ? blockOf(view(d), id)?.content : undefined;
  if (!content || !Number.isInteger(point!.offset) || point!.offset! < 0 || point!.offset! > contentLength(content)) return badArgs("moveContent", `${name} is not a point in a text block.`, "Pass { blockId, offset } of a place in the document's text.");
  return { blockId: id!, offset: point!.offset! };
}

function isAtOrBefore(d: Draft, a: Point, b: Point): boolean {
  return a.blockId === b.blockId ? a.offset <= b.offset : compareBlocks(view(d), a.blockId, b.blockId) < 0;
}

/** Blocks as new text, which can't carry another suggestion: what is suggested for removal is left out. */
function withoutStruck(d: Draft, blocks: readonly Block[]): Block[] {
  return blocks
    .filter((part) => pendingSuggestion(part)?.kind !== "remove")
    .map((part) => (part.content ? { ...part, content: copiedTail(d, part.content) } : part.children ? { ...part, children: withoutStruck(d, part.children) } : part));
}

/** The text blocks from one to another, both included, in order. */
function linesBetween(d: Draft, first: BlockId, last: BlockId): BlockId[] {
  const lines = [first];
  for (let id: BlockId | undefined = first; id !== undefined && id !== last; ) {
    id = nextTextBlock(view(d), id)?.id;
    if (id !== undefined) lines.push(id);
  }
  return lines;
}

function moveContentCommand(d: Draft, args: Record<string, unknown>): void {
  const isCopy = args.isCopy === true;
  const { from, to } = selectedRange(d, pointArg(d, args, "anchor"), pointArg(d, args, "head"));
  const target = pointArg(d, args, "to");
  let place: Point = { blockId: target.blockId, offset: snapOffset(textOf(d, target.blockId), target.offset) };
  if (pointsEqual(from, to)) return notApplicable("There is no text to move.");
  if (isAtOrBefore(d, from, place) && isAtOrBefore(d, place, to) && !(isCopy && (pointsEqual(from, place) || pointsEqual(place, to)))) return notApplicable("The text is already there.");
  const covered = contentBetween(view(d).doc.blocks, from, to, d.state.schema);
  if (!covered) return notApplicable("Part of a table can't be moved out of it.", "Move the text of one cell, or the whole table.");
  if (someBlock(covered, (part) => !specOf(d, part.type) || hasUnknownAtom(d, part))) return abort("read_only_content", "The text holds content this editor's schema doesn't know, which stays where it is.", "Move the text around it.");
  if (!isCopy && someBlock(covered, (part) => part.suggestion !== undefined)) return notApplicable("The text holds a block with a suggestion on it.", "Accept or reject the suggestion first.");
  const blocks = isCopy || d.suggest ? withoutStruck(d, covered) : covered;
  const start = d.run.applied.length;
  let leaving: readonly LeavingText[] = [];
  if (!isCopy) {
    leaving = leavingText(d, d.suggest ? linesBetween(d, from.blockId, to.blockId) : [], () => deleteRange(d, from, to));
    for (const applied of d.run.applied.slice(start)) place = mapPoint(place, applied) ?? notApplicable("The place to move the text to went with it.");
  }
  const before = d.run.applied.length;
  if (!isCopy && d.suggest) d.copiedBlocks = new Map();
  const inserted = insertContentAt(d, { ...readSlice({ blocks }), isMoved: !isCopy }, place);
  noteCopies(d, leaving, before);
  if (d.copiedBlocks) noteCopiedBlocks(d, d.copiedBlocks, before);
  const head = caretOf(d);
  let anchor: Point | null = place;
  for (const applied of d.run.applied.slice(before)) anchor = anchor && mapPoint(anchor, applied, -1);
  // The empty block the content went to is gone: the selection starts in the content, not in the text before it.
  if (!blockOf(view(d), place.blockId)) {
    const first = inserted.map(firstTextIn).find((text) => text !== undefined);
    anchor = first ? { blockId: first.id, offset: 0 } : null;
  }
  if (head && anchor && isAtOrBefore(d, anchor, head)) d.selection = { kind: "text", anchor, head };
}

/** In a cell or caption, selects its text first; when that is already selected, the whole document. A column is not a step on the way. */
function selectAllCommand(d: Draft): void {
  const selection = d.selection;
  const headId = selection?.kind === "text" ? selection.head.blockId : null;
  const around = headId === null ? null : regionOf(d, headId);
  const region = around !== null && block(d, around).type === COLUMN ? null : around;
  // Only a selection within one cell or caption grows to that cell first; a range across cells selects the document.
  if (region !== null && selection?.kind === "text" && regionOf(d, selection.anchor.blockId) === region) {
    const first = firstTextIn(block(d, region));
    const last = lastTextIn(block(d, region));
    if (first && last) {
      const anchor = { blockId: first.id, offset: 0 };
      const head = { blockId: last.id, offset: lengthOf(d, last.id) };
      const { from, to } = orderedRange(view(d), selection.anchor, selection.head);
      if (!pointsEqual(from, anchor) || !pointsEqual(to, head)) {
        d.selection = { kind: "text", anchor, head };
        return;
      }
    }
  }
  d.selection = wholeDocSelection(view(d).doc);
}

function toggleMarkCommand(d: Draft, args: Record<string, unknown>): void {
  const mark = markArg(d, "toggleMark", args);
  const point = caretOf(d);
  const isOn = point ? typingMarks(d, point).some((m) => markMatches(m, mark.type, mark.attrs)) : rangeHasMark(d, selectedSegments(d), mark.type, mark.attrs);
  if (isOn) removeMark(d, mark.type, undefined);
  else setMark(d, mark);
}

// Comments and suggestions (see review.ts).

function reviewIdArg(command: string, args: Record<string, unknown>, name: string): string {
  const id = args[name];
  if (!isReviewId(id)) return badArgs(command, `${name} must be an id of 1 to 64 letters, digits, "_" or "-".`, `Pass { ${name}: "<id>" }.`);
  return id;
}

function reviewIdsArg(command: string, args: Record<string, unknown>): string[] {
  const ids = args.suggestions;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(isReviewId)) {
    return badArgs(command, "suggestions must be a non-empty list of suggestion ids.", 'Pass { suggestions: ["<id>", ...] }.');
  }
  return [...new Set(ids)];
}

/** Most ranges one review command changes in one block. Each is its own edit. */
const MAX_REVIEW_EDITS_PER_BLOCK = 5000;

/** Most ranges one review command changes in the whole document. */
const MAX_REVIEW_EDITS = 200_000;

/** Refuses a review command that would change more ranges than one command does at once, so a document full of marks can't stall it. */
function checkReviewWork(d: Draft, opsPerBlock: ReadonlyMap<BlockId, number>, fix: string): void {
  let edits = 0;
  for (const [blockId, ops] of opsPerBlock) {
    if (ops > MAX_REVIEW_EDITS_PER_BLOCK || ops * (block(d, blockId).content?.length ?? 0) > MAX_BLOCK_WORK) {
      abort("too_complex", `This change would edit ${ops} separate ranges in block "${blockId}", more than one command does in a block this long.`, fix, { blockId });
    }
    edits += ops;
  }
  if (edits > MAX_REVIEW_EDITS) abort("too_complex", `This change would edit ${edits} separate ranges, more than the ${MAX_REVIEW_EDITS} one command does.`, fix);
}

/**
 * Accepts or rejects suggestions in one transaction. Accepting keeps inserted text (without its
 * mark) and removes text marked for deletion; rejecting does the opposite. Then the block
 * suggestions of the same ids (see resolveBlockSuggestions).
 */
function resolveSuggestions(d: Draft, ids: readonly string[], accept: boolean): void {
  d.isResolving = true;
  const doc = view(d).doc;
  const insertions = reviewSpans(doc, INSERTION_MARK, "suggestion");
  const deletions = reviewSpans(doc, DELETION_MARK, "suggestion");
  const chosen = new Set(ids);
  const blockSuggestions = findBlockSuggestions(doc).filter((found) => chosen.has(found.suggestion));
  const withBlocks = new Set(blockSuggestions.map((found) => found.suggestion));
  // Count each block's ops in one pass over the chosen ids' spans, and refuse before building any arrays.
  const opsPerBlock = new Map<BlockId, number>();
  for (const id of ids) {
    const inserted = insertions.get(id);
    const deleted = deletions.get(id);
    if (!inserted && !deleted && !withBlocks.has(id)) {
      return abort("suggestion_not_found", `No suggestion with id "${id}".`, "Read the document again (findSuggestions, findBlockSuggestions) and use a current id.", { suggestion: id });
    }
    for (const span of inserted ?? []) opsPerBlock.set(span.blockId, (opsPerBlock.get(span.blockId) ?? 0) + 1);
    for (const span of deleted ?? []) opsPerBlock.set(span.blockId, (opsPerBlock.get(span.blockId) ?? 0) + 1);
  }
  for (const found of blockSuggestions) opsPerBlock.set(found.blockId, (opsPerBlock.get(found.blockId) ?? 0) + 1);
  checkReviewWork(d, opsPerBlock, "Accept or reject fewer suggestions at once.");
  const kept: ReviewSpan[] = [];
  const removed: ReviewSpan[] = [];
  for (const id of ids) {
    // Loops, not spreads: one id can hold more spans than a call accepts as arguments.
    for (const span of (accept ? insertions : deletions).get(id) ?? []) kept.push(span);
    for (const span of (accept ? deletions : insertions).get(id) ?? []) removed.push(span);
  }
  if (accept) for (const blockId of new Set(kept.map((span) => span.blockId))) keepAcceptedText(d, blockId, chosen);
  // Mark removals first: they don't move text, so every range below is still where it was found.
  for (const span of kept) {
    step(d, { type: "remove_mark", blockId: span.blockId, from: span.from, to: span.to, markType: span.mark.type, attrs: span.mark.attrs ?? {} });
  }
  // Then text, from the end of each block back, so earlier offsets stay valid.
  const byBlock = new Map<BlockId, { from: number; to: number }[]>();
  for (const span of removed) {
    let ranges = byBlock.get(span.blockId);
    if (!ranges) byBlock.set(span.blockId, (ranges = []));
    ranges.push({ from: span.from, to: span.to });
  }
  for (const [blockId, ranges] of byBlock) {
    // Overlapping ranges (two suggestions marking the same text) are joined and removed once.
    ranges.sort((a, b) => a.from - b.from);
    const joined: { from: number; to: number }[] = [];
    for (const range of ranges) {
      const last = joined[joined.length - 1];
      if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
      else joined.push({ ...range });
    }
    for (let i = joined.length - 1; i >= 0; i--) step(d, { type: "remove_inline", blockId, offset: joined[i]!.from, length: joined[i]!.to - joined[i]!.from });
  }
  if (blockSuggestions.length > 0) resolveBlockSuggestions(d, blockSuggestions, accept);
  d.isResolving = false;
}

/**
 * Before text suggested in someone's suggested new block is accepted: the rest of that block's text is marked as new
 * with it, so rejecting that block later leaves the accepted text.
 */
function keepAcceptedText(d: Draft, blockId: BlockId, resolving: ReadonlySet<string>): void {
  const inserted = insertedAround(d, blockId);
  if (!inserted || resolving.has(inserted.suggestion!.suggestion)) return;
  const kept = keepText(d, blockId, inserted, []);
  if (!kept.ok) throw new Abort(kept.error);
}

/**
 * Accepts or rejects block suggestions (found in document order). Those that only need their
 * marker cleared, rejected moves and rejected type changes go first; then accepted removals; then joins, rejected splits and rejected
 * inserts from the end of the document back, each against the document as it is by then. A join
 * or split whose partner block is gone or out of reach (a concurrent edit) only loses its marker.
 * One that can't be resolved aborts the command, unless `skipsUnresolvable`: then its block stays where it is, without
 * the suggestion, and the others are resolved.
 */
export function resolveBlockSuggestions(d: Draft, found: readonly SuggestedBlock[], accept: boolean, skipsUnresolvable = false): void {
  const moving: SuggestedBlock[] = [];
  const removals: SuggestedBlock[] = [];
  const resolving = new Set(found.map((suggestion) => suggestion.suggestion));
  // Splits made off a block merged away are re-pointed as they go, so a later reject still finds its origin.
  const splits = splitsByOrigin(d);
  const pending = findBlockSuggestions(view(d).doc);
  chainSplits(d, pending, splits, resolving, accept);
  const rejecting: Rejecting = { resolving, splits, places: new Map(), before: new Map(), emptying: new Set(), hasJoins: pending.some(({ kind }) => kind === "join"), attempt: skipsUnresolvable ? (id, resolve) => resolveOrClear(d, id, resolve) : (_id, resolve) => resolve() };
  const { attempt } = rejecting;
  for (const { blockId, moved } of pending) if (moved !== undefined && !rejecting.places.has(moved)) rejecting.places.set(moved, blockId);
  // Moved blocks go back first, so what else is suggested around them is resolved where it was made.
  if (!accept) {
    for (const { blockId, kind } of found) {
      if (kind !== "insert") continue;
      let last: BlockId | undefined;
      for (const id of keptOf(d, block(d, blockId), resolving)) {
        if (last !== undefined) rejecting.before.set(id, last);
        last = id;
      }
    }
    const moved = new Set<BlockId>();
    for (const { blockId, kind, moved: named } of found) {
      if (kind === "move") moved.add(blockId);
      const block = named === undefined ? undefined : blockOf(view(d), named);
      // It has another's suggestion now, or none: in a new block that goes, it still has to come out.
      if (block && block.suggestion?.kind !== "move" && (block.suggestion !== undefined || goingContainer(d, block.id, resolving))) moved.add(block.id);
    }
    takeOut(d, moved, rejecting);
  }
  /** What a block's suggestion becomes once it is resolved: none, or the pending move it took the place of. */
  const without = (id: BlockId): BlockSuggestion | null => {
    const place = blockOf(view(d), id)?.suggestion?.kind === "move" ? undefined : placeNaming(d, id, rejecting);
    if (!place || resolving.has(place.suggestion!.suggestion)) return null;
    return { kind: "move", suggestion: place.suggestion!.suggestion, author: place.suggestion!.author, from: place.id };
  };
  const settle = (suggestion: SuggestedBlock): void => {
    const { blockId, kind } = suggestion;
    // Gone with a former place or an emptied container, as a moved block went back.
    if (!blockOf(view(d), blockId)) return;
    const spot = kind === "remove" && suggestion.moved !== undefined ? blockOf(view(d), blockId) : undefined;
    if (spot && !isFormerPlace(spot)) {
      // Someone typed where the moved block was: their text stays.
      step(d, { type: "set_block", blockId, suggestion: null });
      return;
    }
    if (!accept && (kind === "move" || (kind === "remove" && suggestion.moved !== undefined))) {
      // What kept the place of a block that is gone, or was moved on, keeps nothing.
      if (kind === "remove") removals.push(suggestion);
      return;
    }
    if (accept && (kind === "move" || kind === "split")) refuseInNewContainer(d, blockId, resolving);
    if (accept && kind === "insert") {
      // Accepted on its own, it stays when a suggested new block around it is rejected later. One accepted with it has lost its suggestion by now.
      const held = holdKept(d, parentOf(d, blockId));
      if (!held.ok) throw new Abort(held.error);
    }
    // An empty line someone has written in since stays, with their text.
    if (accept && kind === "remove" && !wasEmptyWhenMarked(block(d, blockId))) removals.push(suggestion);
    else if (accept ? kind === "join" : kind === "split" || kind === "insert") moving.push(suggestion);
    else if (!accept && kind === "set" && suggestion.previous && !keepsItemType(d, blockId, suggestion.previous.blockType, resolving)) {
      // Formatting the old type can't hold (added since the change was suggested) goes, as in a direct type change.
      conformContent(d, blockId, suggestion.previous.blockType);
      step(d, { type: "set_block", blockId, blockType: suggestion.previous.blockType, attrs: suggestion.previous.attrs ?? {}, suggestion: without(blockId) });
      const fitted = fitItems(d, blockId);
      if (!fitted.ok) throw new Abort(fitted.error);
    } else step(d, { type: "set_block", blockId, suggestion: without(blockId) });
  };
  for (const suggestion of found) attempt(suggestion.blockId, () => settle(suggestion));
  // Accepted removals go before the joins, so a join reaches the block before what is removed.
  for (const { blockId } of removals) {
    // Gone with a container removed before it.
    if (!blockOf(view(d), blockId)) continue;
    const parentId = parentOf(d, blockId);
    step(d, { type: "remove_block", blockId });
    removeEmptyAncestors(d, parentId, true);
  }
  const isStillNew = (id: BlockId): boolean => {
    const suggestion = peekBlock(view(d), id)?.suggestion;
    return suggestion?.kind === "insert" && resolving.has(suggestion.suggestion);
  };
  const settleMoving = (suggestion: SuggestedBlock): void => {
    const current = blockOf(view(d), suggestion.blockId);
    // Gone with a block resolved before it.
    if (!current) return;
    const parentId = parentOf(d, current.id);
    if (suggestion.kind === "insert") {
      // Goes with the new block around it, once that has been looked through as a whole.
      if (goingContainer(d, current.id, resolving)) return;
      if (leaveToOtherAuthor(d, current, resolving)) return;
      takeOut(d, keptOf(d, current, resolving), rejecting);
      if (blockOf(view(d), current.id) && keptOf(d, block(d, current.id), resolving).length > 0) liftHolders(d, current.id, found, resolving);
      const emptied = blockOf(view(d), current.id);
      if (!emptied) return;
      if (keptOf(d, emptied, resolving).length > 0) {
        // Nowhere else to put what isn't new with it: it stays for that block's sake, without what is new in it.
        keepHolder(d, current.id, found, resolving);
        return;
      }
      // What it still holds goes first when a block came out of it: someone who is typing in that block may be
      // splitting it at this moment, and a container that is empty when it goes comes back with the new half (see sync's LAYOUT.md).
      if (rejecting.emptying.has(current.id)) for (const id of leavesIn(emptied)) step(d, { type: "remove_block", blockId: id });
      step(d, { type: "remove_block", blockId: current.id });
      removeEmptyAncestors(d, parentId, true);
      return;
    }
    // A split's origin as it is now: merges resolved before it may have re-pointed it.
    const live = current.suggestion;
    const into = suggestion.kind === "split" ? splitOrigin(d, current, live?.kind === "split" ? live.from : suggestion.from, resolving) : joinTarget(d, current);
    if (!into) {
      step(d, { type: "set_block", blockId: current.id, suggestion: without(current.id) });
      return;
    }
    const emptiedItem = suggestion.kind === "join" ? itemStartingWith(d, current.id) : null;
    if (suggestion.kind === "join") refuseToEmptyChanged(d, current.id, resolving);
    mergeText(d, current.id, into.id, splits, resolving);
    removeEmptyAncestors(d, parentId, true);
    if (emptiedItem !== null && blockOf(view(d), emptiedItem)) placeSubListsOfEmptiedItem(d, emptiedItem, into.id);
  };
  // From the end back. What is new in a container that goes waits for that, and is looked at again when it came out with what stays.
  for (let left = moving.reverse(), count = Infinity; left.length < count; ) {
    count = left.length;
    for (const suggestion of left) attempt(suggestion.blockId, () => settleMoving(suggestion));
    left = left.filter(({ blockId, kind }) => kind === "insert" && isStillNew(blockId));
  }
  ensureDocNotEmpty(d);
}

/**
 * Whether an item keeps the type a rejected change gave it, because its list holds no other: that change was accepted.
 * Refuses while the list's own type change is still pending in another suggestion, which happens once the list has moved.
 */
function keepsItemType(d: Draft, itemId: BlockId, previousType: string, resolving: ReadonlySet<string>): boolean {
  const { listItems } = d.state.schema;
  if (!isItem(d, itemId) || ![...listItems.values()].includes(previousType)) return false;
  const list = shellOf(view(d), parentOf(d, itemId)!)!;
  if (listItems.get(list.type) === previousType) return false;
  const pending = pendingSuggestion(list);
  // An export settles what it can.
  if (d.origin === "remote" || !pending?.previous || listItems.get(pending.previous.blockType) !== previousType || resolving.has(pending.suggestion)) return true;
  return abort(
    "command_not_applicable",
    `Block "${itemId}" is in a block with a suggested change ("${list.id}"): it can only be a ${previousType} again once that list is what it was.`,
    "Accept or reject that suggestion first, or reject both at once with rejectSuggestions.",
    { blockId: itemId, suggestion: pending.suggestion },
  );
}

/** What rejecting suggestions keeps track of. */
interface Rejecting {
  /** The suggestion ids being rejected. */
  readonly resolving: ReadonlySet<string>;
  /** Splits by the block each was made off. Merges re-point them as they go, so a later reject still finds its origin. */
  readonly splits: SplitsByOrigin;
  /** Former places by the block each names, as found at the start: someone else's suggestion may have replaced the move of that block. */
  readonly places: Map<BlockId, BlockId>;
  /** For each block that is taken out of a new container, the one taken out before it, which it stays after. */
  readonly before: Map<BlockId, BlockId>;
  /** The new containers that blocks were taken out of. */
  readonly emptying: Set<BlockId>;
  /** Whether a join is suggested anywhere. Without one, no move back has to look past the former places beside it for one. */
  readonly hasJoins: boolean;
  /** Resolves the suggestion on a block; what happens when that can't be done is up to the caller of resolveBlockSuggestions. */
  readonly attempt: (id: BlockId, resolve: () => void) => void;
}

/** Runs `resolve`; when it aborts, the block it was for keeps its place and only loses its suggestion. */
function resolveOrClear(d: Draft, id: BlockId, resolve: () => void): void {
  try {
    resolve();
  } catch (error) {
    if (!(error instanceof Abort)) throw error;
    if (blockOf(view(d), id)?.suggestion !== undefined) step(d, { type: "set_block", blockId: id, suggestion: null });
  }
}

/** The former place that names a block, while it is still there. */
function placeNaming(d: Draft, id: BlockId, { places }: Rejecting): Block | undefined {
  const spot = blockOf(view(d), places.get(id) ?? "");
  return spot?.suggestion?.moved === id ? spot : undefined;
}

/** The new block that holds `id` and goes now that its suggestion is rejected, if any. */
function goingContainer(d: Draft, id: BlockId, resolving: ReadonlySet<string>): BlockShell | undefined {
  const parentId = parentOf(d, id);
  const around = parentId === null ? undefined : insertedAround(d, parentId);
  return around && resolving.has(around.suggestion!.suggestion) ? around : undefined;
}

/**
 * The blocks to take out of a suggested new container before it goes: what is not new with it, but no empty
 * line someone made in it directly, which would be left behind without anything around it.
 */
function keptOf(d: Draft, container: Block, resolving: ReadonlySet<string>): BlockId[] {
  return notNewIn(d, container, resolving).filter((kept) => !isBlank(kept)).map(({ id }) => id);
}

/** The blocks among `found` that are suggested new inside `container`, as they are now, in document order. */
function newIn(d: Draft, container: BlockId, found: readonly SuggestedBlock[]): Block[] {
  return found.flatMap(({ blockId, kind }) => {
    const inner = kind === "insert" && blockId !== container ? blockOf(view(d), blockId) : undefined;
    return inner && isWithin(view(d), blockId, container) ? [inner] : [];
  });
}

/**
 * Takes the innermost new blocks that hold something to keep out of a new container that goes, where the
 * kept block can't stand without them: someone else's item keeps the new list it is in, but not the quote or table around that.
 */
function liftHolders(d: Draft, container: BlockId, found: readonly SuggestedBlock[], resolving: ReadonlySet<string>): void {
  const holders = newIn(d, container, found).filter(({ id, type }) => d.state.schema.topLevel.has(type) && keptOf(d, block(d, id), resolving).length > 0);
  const outer = new Set<BlockId>();
  for (const { id } of holders) for (let around = parentOf(d, id); around !== null && around !== container && !outer.has(around); around = parentOf(d, around)) outer.add(around);
  for (const { id } of holders) {
    if (outer.has(id)) continue;
    const from = parentOf(d, id);
    const lifted = liftOut(d, id, container);
    if (!lifted.ok) throw new Abort(lifted.error);
    if (!lifted.value) continue;
    keepHolder(d, id, found, resolving);
    removeEmptyAncestors(d, from, true);
  }
}

/** Keeps a new block whose suggestion is rejected for what it holds, without what is new in it. */
function keepHolder(d: Draft, holder: BlockId, found: readonly SuggestedBlock[], resolving: ReadonlySet<string>): void {
  // From the end back, so a container is looked at once what is new in it is gone.
  for (const { id } of newIn(d, holder, found).reverse()) {
    const inner = blockOf(view(d), id);
    if (!inner || leaveToOtherAuthor(d, inner, resolving)) continue;
    const around = parentOf(d, id);
    if (keptOf(d, inner, resolving).length > 0) step(d, { type: "set_block", blockId: id, suggestion: null });
    else {
      step(d, { type: "remove_block", blockId: id });
      removeEmptyAncestors(d, around, true);
    }
  }
  step(d, { type: "set_block", blockId: holder, suggestion: null });
}

/** Whether a block and all in it hold no text, no atom and no suggestion. */
function isBlank(block: Block): boolean {
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.suggestion !== undefined || (current.children ? false : current.content?.length !== 0)) return false;
    for (const child of current.children ?? []) stack.push(child);
  }
  return true;
}

/** The blocks in `container` that hold no other blocks. */
function leavesIn(container: Block): BlockId[] {
  const found: BlockId[] = [];
  const stack: Block[] = [container];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.children) for (const child of current.children) stack.push(child);
    else found.push(current.id);
  }
  return found;
}

/**
 * A suggested new text block that someone else has suggested text in is theirs once its own suggestion is
 * rejected: the rest of its text goes, and it stays as part of their suggestion. False when it has no such text.
 */
function leaveToOtherAuthor(d: Draft, current: Block, resolving: ReadonlySet<string>): boolean {
  const isOther = (id: unknown) => typeof id === "string" && !resolving.has(id);
  const mark = otherInsertionIn(current, isOther);
  if (!mark) return false;
  let at = lengthOf(d, current.id);
  for (const inline of [...current.content!].reverse()) {
    const length = inlineLength(inline);
    at -= length;
    if (!inline.marks?.some((own) => own.type === INSERTION_MARK)) step(d, { type: "remove_inline", blockId: current.id, offset: at, length });
  }
  step(d, { type: "set_block", blockId: current.id, suggestion: { kind: "insert", suggestion: mark.attrs!.suggestion as string, author: mark.attrs!.author as unknown as Actor } });
  return true;
}

/**
 * Rejects a suggested move: the block goes back to its former place, and a container it leaves empty goes.
 * A block whose move was replaced by another's suggestion goes back with that suggestion.
 */
function takeMoveBack(d: Draft, id: BlockId, rejecting: Rejecting): void {
  const moved = blockOf(view(d), id);
  if (!moved) return;
  const isMove = moved.suggestion?.kind === "move";
  const parentId = parentOf(d, id);
  const named = isMove ? undefined : placeNaming(d, id, rejecting);
  const from = isMove ? moved.suggestion!.from : named?.id;
  const previous = isMove ? moved.suggestion!.previous : undefined;
  if (previous) conformContent(d, id, previous.blockType);
  // A join suggested at either place is to the block that is before it now; with another one there, it only loses its marker.
  const first = firstTextIn(moved);
  const besides = !rejecting.hasJoins ? [] : [first, keptTextNear(view(d), id, "after"), from !== undefined && blockOf(view(d), from) ? keptTextNear(view(d), from, "after") : undefined];
  const joins = besides.filter((text): text is Block => text?.suggestion?.kind === "join" && text.id !== id).map((text) => ({ id: text.id, target: keptTextNear(view(d), text.id, "before")?.id }));
  const result = putBack(d, block(d, id), isMove ? {} : { suggestion: moved.suggestion ?? null, keepsType: true, spot: named });
  if (!result.ok) throw new Abort(result.error);
  for (const join of joins) {
    if (keptTextNear(view(d), join.id, "before")?.id !== join.target) step(d, { type: "set_block", blockId: join.id, suggestion: null });
  }
  removeEmptyAncestors(d, parentId, true);
}

/** Refuses to accept a move or split into a suggested new container on its own: rejecting the container later would remove the block. */
function refuseInNewContainer(d: Draft, id: BlockId, resolving: ReadonlySet<string>): void {
  const parentId = parentOf(d, id);
  const container = parentId === null ? undefined : insertedAround(d, parentId);
  if (!container || resolving.has(container.suggestion!.suggestion)) return;
  abort(
    "command_not_applicable",
    `Block "${id}" is inside a suggested new block ("${container.id}"): it would be removed if that suggestion were rejected.`,
    "Accept that suggestion first, or both at once with acceptSuggestions.",
    { blockId: id, suggestion: container.suggestion!.suggestion },
  );
}

/**
 * Refuses to accept a join on its own when it takes the last block out of a container with a pending change:
 * the container would go, and that change with it. A new container's suggestion goes on with its text (see `mergeText`).
 */
function refuseToEmptyChanged(d: Draft, id: BlockId, resolving: ReadonlySet<string>): void {
  for (let parentId = parentOf(d, id); parentId !== null; parentId = parentOf(d, parentId)) {
    const container = peekBlock(view(d), parentId)!;
    if (container.children!.length > 1) return;
    if (container.suggestion?.kind !== "insert") refuseToRemoveChanged(d, container, resolving);
  }
}

function refuseToRemoveChanged(d: Draft, container: Block, resolving: ReadonlySet<string>): void {
  const { id, suggestion } = container;
  // An export settles what it can, and nothing can be resolved first there.
  if (!suggestion || resolving.has(suggestion.suggestion) || d.origin === "remote") return;
  abort(
    "command_not_applicable",
    `The text to join is in a block with a suggested change ("${id}"), which would go with that change once the text has joined the block before.`,
    "Accept or reject that suggestion first, or accept both at once with acceptSuggestions.",
    { blockId: id, suggestion: suggestion.suggestion },
  );
}

/**
 * Takes blocks out of the suggested new containers that are rejected: those moved into them go back, text
 * split off a block outside joins that block again, and what has no place to go back to stays where the
 * container was.
 */
function takeOut(d: Draft, ids: Iterable<BlockId>, rejecting: Rejecting): void {
  const { resolving, splits, before, emptying, attempt } = rejecting;
  const kept: { readonly id: BlockId; readonly isOthersText: boolean }[] = [];
  for (const id of ids) {
    const place = placeOf(view(d), id);
    if (!place) continue;
    for (let around = place.parentId; around !== null; around = parentOf(d, around)) if (shellOf(view(d), around)!.suggestion?.kind === "insert") emptying.add(around);
    kept.push({ id, isOthersText: shellOf(view(d), id)!.suggestion?.kind !== "insert" && insertedAround(d, id) !== undefined });
  }
  // All moves first: one block may go back into another that is still to go back itself.
  for (const { id } of kept) if (blockOf(view(d), id)?.suggestion?.kind === "move" || placeNaming(d, id, rejecting)) attempt(id, () => takeMoveBack(d, id, rejecting));
  for (const { id } of kept) {
    const current = blockOf(view(d), id);
    const origin = current?.suggestion?.kind === "split" ? splitOrigin(d, current, current.suggestion.from, resolving) : undefined;
    if (!origin) continue;
    const parentId = parentOf(d, id);
    attempt(id, () => {
      mergeText(d, id, origin.id, splits, resolving);
      removeEmptyAncestors(d, parentId, true);
    });
  }
  for (const { id, isOthersText } of kept) {
    const current = blockOf(view(d), id);
    if (!current) continue;
    attempt(id, () => {
      // One new container may be in another.
      for (let around = goingContainer(d, id, resolving); around; around = goingContainer(d, id, resolving)) {
        // A line someone made directly in a new list stays an item, when what it follows went back to a list.
        const itemId = parentOf(d, id)!;
        const isOwnItem = isItem(d, itemId) && isWithin(view(d), itemId, around.id) && shellOf(view(d), itemId)!.suggestion === undefined;
        const follows = isOwnItem ? itemToFollow(d, itemId, around.id, before.get(id)) : null;
        const lifting = follows === null ? id : itemId;
        const from = parentOf(d, lifting);
        const lifted = liftOut(d, lifting, around.id, follows ?? before.get(id));
        if (!lifted.ok) throw new Abort(lifted.error);
        if (!lifted.value) break;
        removeEmptyAncestors(d, from, true);
      }
    });
    if (isOthersText) leaveToOtherAuthor(d, block(d, id), resolving);
    // What it was split off is gone, so there is nothing left to join it to.
    else if (blockOf(view(d), id)?.suggestion?.kind === "split") step(d, { type: "set_block", blockId: id, suggestion: null });
  }
}

/** The item that `after` is or is right in, when it is in a list outside `containerId` that can hold the item `itemId` too. */
function itemToFollow(d: Draft, itemId: BlockId, containerId: BlockId, after: BlockId | undefined): BlockId | null {
  if (after === undefined) return null;
  const item = isItem(d, after) ? after : parentOf(d, after);
  if (item === null || !isItem(d, item) || isWithin(view(d), item, containerId)) return null;
  const list = shellOf(view(d), parentOf(d, item)!)!;
  return d.state.schema.listItems.get(list.type) === shellOf(view(d), itemId)!.type ? item : null;
}

/** The text block a suggested split came from, when it is still a text block, and isn't a new one that goes too. */
function splitOrigin(d: Draft, split: Block, from: BlockId | undefined, resolving: ReadonlySet<string>): Block | undefined {
  if (!split.content || !specOf(d, split.type) || from === undefined || from === split.id) return undefined;
  const origin = blockOf(view(d), from);
  if (!origin?.content || !specOf(d, origin.type)) return undefined;
  const inserted = insertedAround(d, from);
  return inserted && resolving.has(inserted.suggestion!.suggestion) ? undefined : origin;
}

/** The text block a suggested join joins: the one before it that isn't suggested for removal, in the same table cell or caption. */
function joinTarget(d: Draft, joining: Block): Block | undefined {
  if (!joining.content || !specOf(d, joining.type)) return undefined;
  const target = keptTextNear(view(d), joining.id, "before");
  if (!target || !specOf(d, target.type) || regionOf(d, target.id) !== regionOf(d, joining.id)) return undefined;
  return target;
}

function addCommentCommand(d: Draft, args: Record<string, unknown>): void {
  const thread = reviewIdArg("addComment", args, "thread");
  if (caretOf(d)) return notApplicable("addComment needs selected text.", "Select the text to comment on.");
  setMark(d, { type: COMMENT_MARK, attrs: { thread } });
}

function removeCommentCommand(d: Draft, args: Record<string, unknown>): void {
  const thread = reviewIdArg("removeComment", args, "thread");
  const spans = reviewSpans(view(d).doc, COMMENT_MARK, "thread").get(thread);
  if (!spans) return abort("thread_not_found", `No comment thread "${thread}" is anchored in the document.`, "Read the document again (findCommentThreads) and use a current thread id.", { thread });
  const opsPerBlock = new Map<BlockId, number>();
  for (const span of spans) opsPerBlock.set(span.blockId, (opsPerBlock.get(span.blockId) ?? 0) + 1);
  checkReviewWork(d, opsPerBlock, "Remove the comment from part of the text at a time with removeMark { type: \"comment\", attrs: { thread } } on a selection (unlike removeComment, undo records that).");
  for (const span of spans) step(d, { type: "remove_mark", blockId: span.blockId, from: span.from, to: span.to, markType: COMMENT_MARK, attrs: span.mark.attrs ?? {} });
}

/** Commands whose changes undo never reverts: a comment anchor follows its thread, not the text history. */
const outsideHistory: ReadonlySet<string> = new Set<CommandName>(["addComment", "removeComment"]);

type CommandBody = (d: Draft, args: Record<string, unknown>) => void;

const bodies: Record<Exclude<CommandName, "undo" | "redo" | "setSuggesting">, CommandBody> = {
  insertText: insertTextCommand,
  replaceText: replaceTextCommand,
  deleteBackward: deleteBackwardCommand,
  deleteForward: deleteForwardCommand,
  deleteSelection: (d: Draft, args: Record<string, unknown>) => deleteSelectionCommand(d, "before", true, args.removesUnknown === true),
  replaceSelectedBlocks: replaceSelectedBlocksCommand,
  splitBlock: (d) => splitBlockCommand(d),
  joinBackward: joinBackwardCommand,
  joinForward: joinForwardCommand,
  toggleMark: toggleMarkCommand,
  setMark: (d, args) => setMark(d, markArg(d, "setMark", args)),
  removeMark: (d, args) => {
    const mark = markArg(d, "removeMark", args);
    removeMark(d, mark.type, mark.attrs);
  },
  setBlockType: setBlockTypeCommand,
  toggleList: toggleListCommand,
  toggleContainer: toggleContainerCommand,
  setColumns: setColumnsCommand,
  toggleChecked: toggleCheckedCommand,
  setBlockAttrs: setBlockAttrsCommand,
  indent: indentCommand,
  outdent: outdentCommand,
  insertHardBreak: insertHardBreakCommand,
  insertAtom: insertAtomCommand,
  insertContent: insertContentCommand,
  moveContent: moveContentCommand,
  selectAll: selectAllCommand,
  insertTable: (d, args) => {
    replaceSelectionWithCaret(d);
    insertTableCommand(d, args, requireCaret(d));
  },
  acceptSuggestion: (d, args) => resolveSuggestions(d, [reviewIdArg("acceptSuggestion", args, "suggestion")], true),
  rejectSuggestion: (d, args) => resolveSuggestions(d, [reviewIdArg("rejectSuggestion", args, "suggestion")], false),
  acceptSuggestions: (d, args) => resolveSuggestions(d, reviewIdsArg("acceptSuggestions", args), true),
  rejectSuggestions: (d, args) => resolveSuggestions(d, reviewIdsArg("rejectSuggestions", args), false),
  addComment: addCommentCommand,
  removeComment: removeCommentCommand,
  ...tableCommands,
};

/** Names of every built-in command. */
export const commandNames: readonly CommandName[] = [...(Object.keys(bodies) as CommandName[]), "undo", "redo", "setSuggesting"];

export function isCommandName(name: string): name is CommandName {
  return (commandNames as readonly string[]).includes(name);
}

/** Undoes the actor's last step, leaving other actors' changes in place. */
export function undo(state: EditorState, actor: Actor, options: ApplyOptions = {}): Result<AppliedTransaction> {
  return replay(state, actor, "undo", options);
}

/** Redoes the actor's last undone step. */
export function redo(state: EditorState, actor: Actor, options: ApplyOptions = {}): Result<AppliedTransaction> {
  return replay(state, actor, "redo", options);
}

/**
 * The ops of a step that say of a suggested new block that it `holdsKept`, with those right before them that mark
 * what is new in it (see `holdKept`), where that is still suggested. Undo doesn't take them back: someone else can
 * have put a block in there that hasn't arrived here yet, and rejecting the suggestion must not
 * remove what was there before (#1303).
 */
function holdingIn(draft: Draft, own: readonly ChainLink[], mode: "undo" | "redo"): ReadonlySet<Operation> {
  const holding = new Set<Operation>();
  if (mode === "redo") return holding;
  let suggestion: string | null = null;
  for (let i = own.length - 1; i >= 0; i--) {
    const { op } = own[i]!.applied;
    const isInsert = op.type === "set_block" && op.suggestion?.kind === "insert" && op.blockType === undefined && op.attrs === undefined;
    if (isInsert && op.suggestion!.holdsKept) {
      const now = peekBlock(view(draft), op.blockId)?.suggestion;
      const isAdded = op.previous?.suggestion?.kind === "insert" && now?.holdsKept && now.suggestion === op.suggestion!.suggestion;
      suggestion = isAdded ? now.suggestion : null;
    } else if (!isInsert || op.previous?.suggestion !== undefined || op.suggestion!.suggestion !== suggestion) suggestion = null;
    if (suggestion !== null) holding.add(op);
  }
  return holding;
}

/**
 * Undo or redo when nothing logged after the step touches its blocks (the usual case: undo right
 * after an edit, redo right after undo, others editing elsewhere). The inverses apply as they are,
 * last op first, in time linear in the step.
 */
function replayUnmapped(
  state: EditorState,
  actor: Actor,
  mode: "undo" | "redo",
  options: ApplyOptions,
  step: HistoryStep,
  own: readonly ChainLink[],
  later: readonly ChainLink[],
  conflict: (cause: MolatError) => Result<never>,
): Result<AppliedTransaction> {
  const draft = startDraft(state, actor);
  draft.origin = "restore";
  const mirrors: (number | undefined)[] = [];
  const undone: ChainLink[] = [];
  const holding = holdingIn(draft, own, mode);
  for (let i = own.length - 1; i >= 0; i--) {
    const inverse = holding.has(own[i]!.applied.op) ? ok([]) : invertOperation(own[i]!.applied.op);
    if (!inverse.ok) return conflict(inverse.error);
    for (const op of inverse.value) {
      const applied = addOperation(draft, op);
      if (!applied.ok) return conflict(applied.error);
      undone.push({ id: state.history.length + undone.length, applied: applied.value, mirror: own[i]!.id });
      mirrors.push(own[i]!.id);
    }
  }
  if (later.length > 0) {
    const held = withReplayLimits(new Set(), REPLAY_WORK_LIMIT, () => holdKeptAgain(draft, own, later, undone));
    if (!held) return tooComplex(conflict);
    if (!held.ok) return conflict(held.error);
    for (const _ of held.value) mirrors.push(undefined);
  }
  // The step and its inverses cancel out, so the selection before the step only needs to follow
  // the later edits. Only recoveries for later links that are themselves undone or redone later on
  // can be used, and the work is bounded: past it the caret goes where finishing the draft puts it.
  const before = step.selection;
  const willReturn = new Set<number>();
  for (const link of later) if (link.mirror !== undefined) willReturn.add(link.mirror);
  const mapped = before.kind === "text" ? withReplayLimits(willReturn, REPLAY_WORK_LIMIT, () => [before.anchor, before.head].map((point) => new PointRebase(point).through(later).result()), loggedIn(state.history)) : null;
  const [anchor, head] = mapped ?? [];
  const selection: Selection | null = step.selection.kind === "text" ? (anchor && head ? { kind: "text", anchor, head } : null) : step.selection;
  return finishDraft(draft, { ...options, mode, mirrors, ...(selection ? { preferredSelection: selection } : {}) });
}

/**
 * Undo or redo. `path` "mapped" always maps the step's inverses through everything logged since,
 * skipping the direct path for untouched steps, and "shortened" always takes what cancels out from
 * between others' edits; tests use them to check that all give the same result.
 */
export function replay(state: EditorState, actor: Actor, mode: "undo" | "redo", options: ApplyOptions, path: "auto" | "mapped" | "shortened" = "auto"): Result<AppliedTransaction> {
  const history = state.history;
  const step = nextStep(history, actor, mode);
  if (!step) return fail(mode === "undo" ? "nothing_to_undo" : "nothing_to_redo", `There is nothing to ${mode} for this actor.`, `Check can("${mode}") first.`);
  const conflict = (cause: MolatError) =>
    fail(`${mode}_conflict`, `The last ${mode} step no longer applies: later changes replaced what it would restore.`, `${cause.code === "too_complex" ? "Set the step aside with setHistoryStepAside" : "Drop the step with discardHistoryStep"} and ${mode} again.`, { cause });

  const own = logRange(history, step.start, step.end);
  const logged = logRange(history, step.end);
  // Steps undone and redone since are as if they never happened. Mapped around, each would cost more the more there are (#833).
  // The caret goes around the same changes on every path, or it could end up beside different text (#1100).
  const later = withoutCancelled(logged, false);
  if (path === "auto" && !isAffectedByLater(own, logged)) return replayUnmapped(state, actor, mode, options, step, own, later, conflict);
  const replayed = replayBothWays(REPLAY_WORK_LIMIT, () => replayAffected(state, actor, mode, options, step, own, later, conflict, path), (plain, kept) => kept.ok && (!plain.ok || takesMoreOfOwnText(state.doc, plain.value.state.doc, kept.value.state.doc, own)));
  // Text that went with a whole block can be back without the log saying what it was.
  const isTextKnown = own.every(({ applied: { op } }) => op.type === "insert_inline") && later.every(({ applied: { op } }) => op.type !== "insert_block" && op.type !== "remove_block");
  return replayed.ok && isTextKnown ? takingOwnText(state, actor, { ...options, mode }, own, later, replayed.value, conflict) : replayed;
}

/**
 * Taking back a step that only put text in: `replayed`, unless that takes other letters than the step's. Following places can go
 * wrong where text came back beside other text than it was removed from, but the log says which letters they are (#1321).
 */
function takingOwnText(state: EditorState, actor: Actor, options: ApplyOptions & { readonly mode: "undo" | "redo" }, own: readonly ChainLink[], later: readonly ChainLink[], replayed: AppliedTransaction, conflict: (cause: MolatError) => Result<never>): Result<AppliedTransaction> {
  const ranges = withReplayLimits(new Set(), REPLAY_WORK_LIMIT, () => {
    const origin = new TextOrigin(own, later);
    return origin.isGuess || later.some((link) => link.isInferred) ? null : origin.stepRanges();
  });
  if (!ranges) return ok(replayed);
  const draft = startDraft(state, actor);
  draft.origin = "restore";
  const mirrors: number[] = [];
  // From the end of each line, so that none moves the next.
  for (const { blockId, offset, length, by } of ranges.reverse()) {
    if (!addOperation(draft, { type: "remove_inline", blockId, offset, length }).ok) return ok(replayed);
    mirrors.push(by);
  }
  const lines = new Set<BlockId>(ranges.map(({ blockId }) => blockId));
  for (const op of replayed.transaction.ops) if (op.type !== "insert_block") lines.add(op.blockId);
  const textIn = (doc: DocView, id: BlockId) => contentText(peekBlock(doc, id)?.content ?? []);
  if ([...lines].every((id) => textIn(view(draft), id) === textIn(viewOf(replayed.state.doc), id))) return ok(replayed);
  const first = ranges[ranges.length - 1];
  if (!first) return conflict(allGone(state.doc, own, later));
  // The caret goes where the text was.
  const caret = { blockId: first.blockId, offset: first.offset };
  return finishDraft(draft, { ...options, mirrors, preferredSelection: { kind: "text", anchor: caret, head: caret } });
}

/**
 * Whether one result of taking a step back is the other with more of the step's own text gone,
 * and nothing else changed: the same lines in the same order, and in each the same letters in the
 * same order, except for letters that the step put in and that the first result hadn't taken yet.
 */
function takesMoreOfOwnText(before: Doc, plain: Doc, kept: Doc, own: readonly ChainLink[]): boolean {
  const lines = [...textBlocks(plain)];
  const keptLines = [...textBlocks(kept)];
  if (lines.length !== keptLines.length) return false;
  const letters = lettersOf(own);
  const count = (doc: Doc, sign: 1 | -1) => {
    for (const { content } of textBlocks(doc)) for (const letter of contentText(content ?? [])) if (letters.has(letter)) letters.set(letter, letters.get(letter)! + sign);
  };
  // What the first result took out already can't be taken out again.
  count(before, -1);
  count(plain, 1);
  let isLess = false;
  for (const [i, line] of lines.entries()) {
    if (line.id !== keptLines[i]!.id) return false;
    const text = contentText(line.content ?? []);
    const left = contentText(keptLines[i]!.content ?? []);
    if (text === left) continue;
    let at = 0;
    for (const letter of text) {
      if (left.startsWith(letter, at)) at += letter.length;
      else {
        const own = letters.get(letter) ?? 0;
        if (own <= 0) return false;
        letters.set(letter, own - 1);
        isLess = true;
      }
    }
    if (at !== left.length) return false;
  }
  return isLess;
}

/** Undoes or redoes a step that later changes touched. */
function replayAffected(
  state: EditorState,
  actor: Actor,
  mode: "undo" | "redo",
  options: ApplyOptions,
  step: HistoryStep,
  own: readonly ChainLink[],
  later: readonly ChainLink[],
  conflict: (cause: MolatError) => Result<never>,
  path: "auto" | "mapped" | "shortened",
): Result<AppliedTransaction> {
  if (path === "mapped") return replayThrough(state, actor, mode, options, step, own, later, conflict, path);
  if (path === "shortened") return replayThrough(state, actor, mode, options, step, own, withoutCancelled(later, true), conflict, "auto");
  const isLong = later.reduce((count, link) => count + (link.mirror === undefined ? 0 : 1), 0) > MAPPED_RETURNS_LIMIT;
  const replayed = isLong ? null : replayThrough(state, actor, mode, options, step, own, later, conflict, path);
  if (replayed && (replayed.ok || causeOf(replayed.error) !== "too_complex")) return replayed;
  const shortened = withoutCancelled(later, true);
  return replayed && shortened.length === later.length ? replayed : replayThrough(state, actor, mode, options, step, own, shortened, conflict, path);
}

/** How many undone or redone changes since a step are mapped around before those that cancel out are taken from between others' edits. */
const MAPPED_RETURNS_LIMIT = 200;

/** Takes a step back around what is left of the changes since. */
function replayThrough(
  state: EditorState,
  actor: Actor,
  mode: "undo" | "redo",
  options: ApplyOptions,
  step: HistoryStep,
  own: readonly ChainLink[],
  later: readonly ChainLink[],
  conflict: (cause: MolatError) => Result<never>,
  path: "auto" | "mapped",
): Result<AppliedTransaction> {
  const history = state.history;
  if (path === "auto" && !isAffectedByLater(own, later)) return replayUnmapped(state, actor, mode, options, step, own, later, conflict);
  // Some steps swap lines themselves, like outdenting an item with text after its list. Taking those back may put them back in the order they had.
  let swapped: Doc | null | undefined;
  const keepsOrder = (applied: AppliedTransaction, withBlank: boolean) => {
    if (keepsLineOrder(state.doc, own, applied, withBlank)) return true;
    if (swapped === undefined) swapped = withReplayLimits(new Set(), REPLAY_WORK_LIMIT, () => docBeforeSwap(state, actor, own, later));
    return swapped !== null && isInSameOrder(swapped, applied.state.doc, withBlank) && hasNoOtherLines(swapped, applied.state.doc);
  };
  const linear = path === "auto" ? replayAroundLater(state, actor, mode, options, step, own, later, conflict) : null;
  if (linear && (!linear.ok || keepsOrder(linear.value, true))) return linear;

  // Mapping takes several times as long as finding out that nothing the step typed or marked is left (#1287).
  // A line that it put in can still be there, empty. And once anyone undid or redid something since, only mapping knows
  // for sure where the step's text went.
  if (path === "auto" && later.every(({ mirror }) => mirror === undefined) && own.every(({ applied: { op } }) => op.type === "insert_inline" || op.type === "add_mark" || op.type === "remove_mark")) {
    const gone = allGone(state.doc, own, later);
    if (gone.details?.isNothingLeft === true) return conflict(gone);
  }

  // Only the step's own ops and those that later links revert get undone in the chains below.
  const willReturn = new Set<number>();
  for (const link of own) willReturn.add(link.id);
  for (const link of later) if (link.mirror !== undefined) willReturn.add(link.mirror);
  const joined = joinsIntoOwnLines(own, later);
  for (const { id } of joined) willReturn.add(id);
  // A line that turns out to stay must not be moved back either, so the replay starts over
  // knowing it. That can part more lines, but a few rounds settle it.
  const found: Found = { staying: new Set(), isGuess: false, comparesLeft: COMPARED_LIMIT };
  let replayed: Result<AppliedTransaction> | null = null;
  for (let round = 0; round < 3; round++) {
    const known = found.staying.size;
    replayed = withReplayLimits(willReturn, REPLAY_WORK_LIMIT, () => replayMapped(state, actor, mode, options, step, later, joined, found, false, conflict), loggedIn(history));
    if (found.staying.size === known) break;
  }
  if (!replayed || later.length === 0) return replayed ?? tooComplex(conflict);
  const isTextOnly = own.every((link) => !blockOps.has(link.applied.op.type));
  // Text put back where mapping by place alone finds no place for it is likelier to be wrong than right.
  if (replayed.ok ? !found.isGuess && keepsOrder(replayed.value, true) : !isTextOnly && causeOf(replayed.error) !== "text_moved") return replayed;
  // Where text and lines went was worked out wrong. By their places alone they may still come out right.
  const first = replayed;
  // When only empty lines changed places, that is still better than refusing.
  const orRefused = first.ok && keepsOrder(first.value, false) ? first : conflict({ code: "target_moved", message: "Taking the step back would swap lines that others moved since." });
  replayed = withReplayLimits(willReturn, REPLAY_WORK_LIMIT, () => replayMapped(state, actor, mode, options, step, later.map(stated), joined, found, true, conflict), (id) => {
    const link = loggedIn(history)(id);
    return link && stated(link);
  });
  if (found.isGuess && first.ok && keepsOrder(first.value, true)) return replayed?.ok === false ? replayed : first;
  if (replayed?.ok && !keepsOrder(replayed.value, false)) return orRefused;
  // Nor may what others put in the step's blocks go with them.
  if (replayed?.ok && insertionsAddedTo(own, later).size > 0) {
    const inserted = new Set<BlockId>();
    for (const { applied: { op } } of own) if (op.type === "insert_block") subtreeIds(op.block, inserted);
    const movedIn = blocksMovedIn(later, step.start);
    const takesOthers = ({ transaction }: AppliedTransaction) => {
      const origin = new TextOrigin(own, later);
      for (const op of transaction.ops) {
        if (op.type === "remove_block" && op.removed && [...subtreeIds(op.removed.block, new Set())].some((id) => !inserted.has(id) && movedIn.has(id))) return true;
        if (op.type === "remove_block" && op.removed && [...leavesOf([op.removed.block])].some((leaf) => (leaf.content ? !origin.isStepText(leaf) : !inserted.has(leaf.id)))) return true;
        origin.add(op);
      }
      return false;
    };
    const { value } = replayed;
    if (withReplayLimits(new Set(), REPLAY_WORK_LIMIT, () => takesOthers(value), loggedIn(history)) !== false) return orRefused;
  }
  return replayed ?? tooComplex(conflict);
}

function isInTable(doc: Doc, parentId: BlockId | null): boolean {
  const parent = parentId === null ? undefined : findBlock(doc, parentId);
  return parent !== undefined && isTableStructureType(parent.type);
}

/** Why a step couldn't be taken back. */
function causeOf(error: MolatError): unknown {
  return (error.details?.cause as MolatError | undefined)?.code;
}

/**
 * Whether an op that takes back one that put `texts` in takes out only text from there, or from
 * the rest of its step: what is typed letter by letter can be found one letter off.
 */
function takesOwnText(op: Operation, texts: ReadonlyMap<BlockId, string>, stepLetters: () => ReadonlyMap<string, number>): boolean {
  if (op.type !== "remove_inline" || !op.removed || texts.size === 0) return true;
  const taken = contentText(op.removed);
  // Usually it is still in the block it was put in.
  const there = texts.get(op.blockId);
  if (there !== undefined && isPartOf(taken, there)) return true;
  for (const text of texts.values()) if (isPartOf(taken, text)) return true;
  const left = new Map<string, number>();
  for (const letter of taken) {
    const count = left.get(letter) ?? stepLetters().get(letter) ?? 0;
    if (count === 0) return false;
    left.set(letter, count - 1);
  }
  return true;
}

/** How often each letter is in the text a step put in. */
function lettersOf(own: readonly ChainLink[]): Map<string, number> {
  const letters = new Map<string, number>();
  for (const { applied: { op } } of own) {
    for (const text of textsIn(op).values()) {
      spendWork(1 + (text.length >> 6));
      for (const letter of text) letters.set(letter, (letters.get(letter) ?? 0) + 1);
    }
  }
  return letters;
}

/** Whether `text` has these letters in this order, with others between them or not. */
function isPartOf(letters: string, text: string): boolean {
  spendWork(1 + (text.length >> 6));
  if (letters.length > text.length) return false;
  let at = 0;
  for (let i = 0; i < text.length && at < letters.length; i++) if (text[i] === letters[at]) at++;
  return at === letters.length;
}

/** The lines, images, rules and the like in these blocks, in order. */
function* leavesOf(blocks: readonly Block[]): Generator<Block> {
  const stack = [...blocks].reverse();
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (!next.children) yield next;
    for (let i = (next.children?.length ?? 0) - 1; i >= 0; i--) stack.push(next.children![i]!);
  }
}

function holdsText(root: Block): boolean {
  for (const { content } of leavesOf([root])) if (content?.length) return true;
  return false;
}

/** Whether a block holds no text and nothing else to see. */
function showsNothing(root: Block): boolean {
  return !holdsMore(root, 0, new Set());
}

/** Whether an op moves a block, or only notes a move as a suggestion. */
function isPartOfMove(op: Operation): boolean {
  const block = op.type === "insert_block" ? op.block : op.type === "remove_block" ? op.removed?.block : undefined;
  if (block) return isFormerPlace(block);
  return op.type === "move_block" || (op.type === "set_block" && op.suggestion !== undefined && op.blockType === undefined && op.attrs === undefined);
}

/**
 * Whether the lines a replay kept are still in the order they were in. Making a list or a quote,
 * or taking lines out of one, never swaps lines, so taking that back may not either. Steps that
 * only move blocks, or that move them between table cells, can be there to swap them. Lines that never had text count only with `withBlank`.
 */
function keepsLineOrder(before: Doc, own: readonly ChainLink[], { state, transaction }: AppliedTransaction, withBlank: boolean): boolean {
  if (!transaction.ops.some((op) => op.type === "move_block") || own.every((link) => isPartOfMove(link.applied.op))) return true;
  if (own.some(({ applied: { op } }) => op.type === "move_block" && (isInTable(state.doc, op.parentId) || isInTable(state.doc, op.from?.parentId ?? null)))) return true;
  // What went with a block and was put back by others can have been shown anywhere since.
  const back = new Set<BlockId>();
  for (const { applied: { op } } of own) {
    if (op.type !== "remove_block" || !op.removed) continue;
    for (const id of subtreeIds(op.removed.block, new Set())) {
      const block = back.has(id) || !findBlock(before, id) ? undefined : findBlock(state.doc, id);
      if (block) subtreeIds(block, back);
    }
  }
  return isInSameOrder(before, state.doc, withBlank, back);
}

/** How many changes since a step are taken back to see what the step did. */
const SWAP_CHECK_LIMIT = 1000;

/** The document before a step, if the step swapped lines with something in them. Takes back what came since, then the step. */
function docBeforeSwap(state: EditorState, actor: Actor, own: readonly ChainLink[], later: readonly ChainLink[]): Doc | null {
  if (later.length > SWAP_CHECK_LIMIT) return null;
  const draft = startDraft(state, actor);
  draft.origin = "restore";
  // Each of these edits can copy a list of lines.
  const perEdit = 1 + ([...leavesOf(state.doc.blocks)].length >> 6);
  const docs = [later, own].map((links) => {
    for (let i = links.length - 1; i >= 0; i--) {
      spendWork(perEdit);
      const inverse = invertOperation(links[i]!.applied.op);
      if (!inverse.ok || !inverse.value.every((op) => addOperation(draft, op).ok)) return null;
    }
    return view(draft).doc;
  });
  const [after, before] = docs;
  return after && before && !isInSameOrder(after, before, false) ? before : null;
}

/** Whether every line with something in it was there `before`: the order tells nothing about where others belong. */
function hasNoOtherLines(before: Doc, after: Doc): boolean {
  const known = new Set<BlockId>();
  for (const { id } of leavesOf(before.blocks)) known.add(id);
  for (const { id, content } of leavesOf(after.blocks)) if (content?.length !== 0 && !known.has(id)) return false;
  return true;
}

/** Whether the lines in both documents, except those in `skipped`, are in the same order in each. Lines that never had text count only with `withBlank`. */
function isInSameOrder(before: Doc, after: Doc, withBlank: boolean, skipped: ReadonlySet<BlockId> = new Set()): boolean {
  const places = new Map<BlockId, number>();
  const blank = new Set<BlockId>();
  for (const block of leavesOf(before.blocks)) {
    places.set(block.id, places.size);
    if (block.content?.length === 0) blank.add(block.id);
  }
  let last = -1;
  for (const { id, content } of leavesOf(after.blocks)) {
    const place = places.get(id);
    if (place === undefined || skipped.has(id) || (!withBlank && content?.length === 0 && blank.has(id))) continue;
    if (place < last) return false;
    last = place;
  }
  return true;
}

/** Finds a link in the history's log by id; undefined once trimmed away or not logged yet. */
function loggedIn(history: History): (id: number) => ChainLink | undefined {
  return (id) => (id >= history.log.base && id < history.length ? logEntry(history, id) : undefined);
}

function tooComplex(conflict: (cause: MolatError) => Result<never>): Result<never> {
  return conflict({
    code: "too_complex",
    message: `Restoring this step around the changes made since would take more than ${REPLAY_WORK_LIMIT} position updates.`,
    fix: "Discard the step, or make the change again by hand.",
  });
}

/**
 * Undo or redo when later changes edited text in the step's blocks, in time linear in the step
 * times those edits. Going from the step's last op to its first, each op's inverse moves past
 * the later edits, applies, and the edits move back past its plain inverse. Null when a later
 * change is not an inline edit (see LaterTextEdits): the caller maps through everything instead.
 */
export function replayAroundLater(
  state: EditorState,
  actor: Actor,
  mode: "undo" | "redo",
  options: ApplyOptions,
  step: HistoryStep,
  own: readonly ChainLink[],
  later: readonly ChainLink[],
  conflict: (cause: MolatError) => Result<never>,
): Result<AppliedTransaction> | null {
  const edits = LaterTextEdits.of(own, later);
  if (!edits) return null;
  const addedTo = insertionsAddedTo(own, later);
  const settings = new LaterSettings(later, actorKey(actor));
  let movedBlocks: Set<BlockId> | null = null;
  const movedIn = () => (movedBlocks ??= blocksMovedIn(later, step.start));
  let isBlockKept = false;
  let letters: Map<string, number> | null = null;
  const stepLetters = () => (letters ??= lettersOf(own));
  let followed: TextOrigin | null = null;
  const origin = () => (followed ??= new TextOrigin(own, later)).follow(undone);
  const draft = startDraft(state, actor);
  draft.origin = "restore";
  const mirrors: (number | undefined)[] = [];
  const undone: ChainLink[] = [];
  // Leaving some of what the step copied is left to mapping.
  if (lastBlockCopies(own, viewOf(state.doc)).size > 0) return null;
  const copies = copiesIn(own);
  if (copies.length > 0 && withReplayLimits(new Set(), REPLAY_WORK_LIMIT, () => new TextOrigin(own, later, copies).leaveLastCopies()) !== false) return null;
  const mirrored = new Set<number>();
  for (const link of later) if (link.mirror !== undefined) mirrored.add(link.mirror);
  // Bounded like mapping, for steps that are long and edited many times since.
  const done = withReplayLimits(mirrored, REPLAY_WORK_LIMIT, (): Result<never> | "applied" | "unsupported" => {
    const holding = holdingIn(draft, own, mode);
    for (let i = own.length - 1; i >= 0; i--) {
      const reverted = own[i]!.applied.op;
      const inverse = holding.has(reverted) ? ok([]) : invertOperation(reverted);
      if (!inverse.ok) return conflict(inverse.error);
      // Where blocks go back next to one that stays takes counting it in: left to mapping. An
      // inserted block is taken out wherever it is.
      if (isBlockKept && reverted.type !== "insert_block" && blockOps.has(reverted.type)) return "unsupported";
      let ops: readonly Operation[] = new Rebase(inverse.value, own[i]).through(edits.links(inverse.value)).result();
      if (reverted.type === "insert_block" && addedTo.has(own[i]!.id)) {
        // The text goes first, then the block, so that only text others added is left in between.
        const removals = textRemovals(reverted.block);
        const text = new Rebase(removals).through(edits.links(removals)).result();
        ops = ops.flatMap((op) => keepOthersText(draft, op, reverted, text, origin, movedIn));
        if (ops.every((op) => op.type !== "remove_block")) {
          // What the step moved into a container that stays would have to stay there too.
          if (reverted.block.children) return "unsupported";
          isBlockKept = true;
        }
      }
      const texts = textsIn(reverted);
      for (const op of ops) {
        const applied = addOperation(draft, op.type === "set_block" ? settings.keepIn(op, reverted, peekBlock(view(draft), op.blockId), state.schema) : op);
        if (!applied.ok) return conflict(applied.error);
        if (!takesOwnText(applied.value.op, texts, stepLetters)) return "unsupported";
        undone.push({ id: state.history.length + undone.length, applied: applied.value, mirror: own[i]!.id });
        mirrors.push(own[i]!.id);
      }
      if (!edits.moveBefore(inverse.value, own[i])) return "unsupported";
    }
    return "applied";
  }, loggedIn(state.history));
  // Out of work, or not exact: mapping decides (and is bounded itself).
  if (done === null || done === "unsupported") return null;
  if (done !== "applied") return done;
  if (mirrors.length === 0) return conflict(allGone(state.doc, own, later));
  const held = holdKeptAgain(draft, own, later, undone);
  if (!held.ok) return conflict(held.error);
  for (const applied of held.value) {
    undone.push({ id: state.history.length + undone.length, applied });
    mirrors.push(undefined);
  }
  const retyped = matchItemTypes(draft, undone.map((link) => link.applied.op));
  if (!retyped.ok) return conflict(retyped.error);
  for (const applied of retyped.value) {
    undone.push({ id: state.history.length + undone.length, applied });
    mirrors.push(undefined);
  }
  // The selection before the step follows the step, the later changes and the inverses just
  // applied, as mapping carries it. The later edits moved back before the step can't stand in for
  // the step and its inverses here: text the step put between the point and a later insertion is
  // gone there, so the two would meet at one offset and the point could land on the wrong side (#220).
  const before = step.selection;
  const willReturn = new Set(mirrored);
  for (const link of own) willReturn.add(link.id);
  // Each removal that collapses the point adds work to every link after it, so a long step can
  // run out of budget. Then the point follows the later changes with the edits in the step's
  // blocks moved back before the step: linear, and exact unless #220's case meets a long step.
  const follow = (chain: readonly (readonly ChainLink[])[], returning: ReadonlySet<number>) =>
    withReplayLimits(returning, REPLAY_WORK_LIMIT, () =>
      before.kind === "text" ? [before.anchor, before.head].map((point) => chain.reduce((rebase, links) => rebase.through(links), new PointRebase(point)).result()) : [],
    loggedIn(state.history));
  let points: ReturnType<typeof follow> = null;
  if (before.kind === "text") {
    points = follow([own, later, undone], willReturn);
    if (!points) {
      const moved = new Map(edits.links().map((link) => [link.id, link]));
      points = follow([later.map((link) => moved.get(link.id) ?? link)], mirrored);
    }
  }
  const [anchor, head] = points ?? [];
  const selection: Selection | null = before.kind === "text" ? (anchor && head ? { kind: "text", anchor, head } : null) : before;
  return finishDraft(draft, { ...options, mode, mirrors, ...(selection ? { preferredSelection: selection } : {}) });
}

/** The ops that take out the text of a block and the blocks in it. */
function textRemovals(root: Block): Operation[] {
  const ops: Operation[] = [];
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const length = next.content ? contentLength(next.content) : 0;
    if (length > 0) ops.push({ type: "remove_inline", blockId: next.id, offset: 0, length });
    for (const child of next.children ?? []) stack.push(child);
  }
  return ops;
}

/**
 * An op of an undo or redo, changed so that it takes nothing along that the step didn't bring (#741).
 * `text` are the ops that take out the text `brought`, an inserted block, came with, where others
 * added to it: when it holds more than that by now, only that text goes and the block stays. So it
 * does when it holds one of the blocks `movedIn` by others, even an empty one (#780), or of `lastBlocks`.
 */
function keepOthersText(draft: Draft, op: Operation, brought: Operation, text: readonly Operation[] | undefined, origin: () => TextOrigin, movedIn: () => ReadonlySet<BlockId>, lastBlocks: ReadonlySet<BlockId> = new Set()): readonly Operation[] {
  const root = op.type === "remove_block" && brought.type === "insert_block" && text ? peekBlock(view(draft), op.blockId) : undefined;
  if (!root || brought.type !== "insert_block") return [op];
  const ids = subtreeIds(root, new Set());
  const texts = textsIn(brought);
  let ownLength = 0;
  const own = text!.filter((removal) => {
    if (removal.type !== "remove_inline" || !ids.has(removal.blockId)) return false;
    // Text typed over the step's own can end up where that was.
    const { content } = peekBlock(view(draft), removal.blockId)!;
    const found = contentText(sliceContent(content ?? [], removal.offset, removal.offset + removal.length));
    if (!isPartOf(found, texts.get(removal.blockId) ?? "") && ![...texts.values()].some((text) => isPartOf(found, text))) return false;
    ownLength += removal.length;
    return true;
  });
  const ownIds = subtreeIds(brought.block, new Set());
  const isHeld = [...ids].some((id) => lastBlocks.has(id) || (!ownIds.has(id) && movedIn().has(id)));
  if (!isHeld && !holdsMore(root, ownLength, ownIds)) return [op];
  // Text the step moved here can come back after others removed it. It is still the step's.
  if (!isHeld && holdsOnlyStepText(root, own, origin())) return [op];
  // Each of these edits copies its parent's list of children.
  for (const removal of own) if (removal.type === "remove_inline") spendWork(1 + (peekSiblings(view(draft), parentOf(draft, removal.blockId)).length >> 6));
  // It stays only for the pictures and the like that are the last of what was copied: the rest in it goes.
  const isForLastOnly = !holdsMore(root, ownLength, ownIds) && [...ids].every((id) => ownIds.has(id));
  return isForLastOnly ? withoutRest(draft, root, own, lastBlocks) : own;
}

/** The ops that leave only `kept` in a block, with what they are in. A table keeps its cells. `removals` take out its text. */
function withoutRest(draft: Draft, root: Block, removals: readonly Operation[], kept: ReadonlySet<BlockId>): readonly Operation[] {
  const holding = new Set<BlockId>();
  for (const id of kept) for (let at: BlockId | null = id; at !== null && !holding.has(at) && peekBlock(view(draft), at); at = parentOf(draft, at)) holding.add(at);
  const going = new Set<BlockId>();
  const ops: Operation[] = [];
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    for (const child of next.children ?? []) {
      if (holding.has(child.id) || isTableStructureType(child.type) || child.type === COLUMN) stack.push(child);
      else {
        subtreeIds(child, going);
        ops.push({ type: "remove_block", blockId: child.id });
      }
    }
  }
  return [...removals.filter((op) => op.type !== "remove_inline" || !going.has(op.blockId)), ...ops];
}

/** Whether a block holds more text than `length`, or an image, rule or the like that isn't one of `own`. */
function holdsMore(root: Block, length: number, own: ReadonlySet<BlockId>): boolean {
  let total = 0;
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next.content) total += contentLength(next.content);
    else if (!next.children && !own.has(next.id)) return true;
    for (const child of next.children ?? []) stack.push(child);
  }
  return total > length;
}

/** How many blocks with something in them there are up to a place, and how many of those were added since, stay when the step is taken back, or were there and never moved. */
interface Filled {
  readonly all: number;
  readonly added: number;
  readonly kept: number;
  readonly others: number;
}

/** The lines of a document in order, to tell whether something lies between two of them: text, or an image, rule or the like. Reads the document once. */
class LineOrder {
  private readonly places = new Map<BlockId, { readonly index: number; readonly before: Filled; readonly after: Filled }>();

  /** `added` are the blocks added since, `putIn` those the step put in, and `placed` those that someone moved, with what is in them. */
  constructor(doc: Doc, added: ReadonlySet<BlockId>, putIn: ReadonlySet<BlockId>, placed: ReadonlySet<BlockId>) {
    const aside = new Set<BlockId>([...putIn, ...placed]);
    let filled: Filled = { all: 0, added: 0, kept: 0, others: 0 };
    const stack = [...doc.blocks].reverse();
    for (let next = stack.pop(); next; next = stack.pop()) {
      spendWork(1);
      const before = filled;
      if (next.content ? next.content.length > 0 : !next.children) filled = { all: filled.all + 1, added: filled.added + (added.has(next.id) ? 1 : 0), kept: filled.kept + (putIn.has(next.id) && !added.has(next.id) ? 0 : 1), others: filled.others + (aside.has(next.id) && !added.has(next.id) ? 0 : 1) };
      if (next.content) this.places.set(next.id, { index: this.places.size, before, after: filled });
      for (let i = (next.children?.length ?? 0) - 1; i >= 0; i--) {
        stack.push(next.children![i]!);
        if (placed.has(next.id) || (aside.has(next.id) && !putIn.has(next.id))) aside.add(next.children![i]!.id);
      }
    }
  }

  isEmpty(id: BlockId): boolean {
    const place = this.places.get(id);
    return place !== undefined && place.before.all === place.after.all;
  }

  /** Whether `second` comes after `first` with no text between them, or with `kept`, none that stays when the step is taken back. */
  isNext(first: BlockId, second: BlockId, which: "all" | "kept" = "all"): boolean {
    return this.between(which, first, second) === 0;
  }

  /** Whether text that was added since is between two lines. */
  isParted(first: BlockId, second: BlockId): boolean {
    return (this.between("added", first, second) ?? this.between("added", second, first) ?? 0) > 0;
  }

  /** Whether joining `second` to `first` would take it past text that was there and that nobody moved. */
  isApart(first: BlockId, second: BlockId): boolean {
    const above = this.between("others", second, first);
    return above === null ? (this.between("others", first, second) ?? 0) > 0 : above > 0 || !this.isEmpty(first);
  }

  /** How many filled blocks are between two lines; null when the second doesn't come after the first. */
  private between(which: keyof Filled, first: BlockId, second: BlockId): number | null {
    const from = this.places.get(first);
    const to = this.places.get(second);
    return !from || !to || to.index <= from.index ? null : to.before[which] - from.after[which];
  }
}

/**
 * The join that undoes a split, on the line whose text comes right before (#741). None when text
 * was put in between that would end up on the wrong side: both lines stay. `lines` is the document
 * before the undo, `doc` the one so far, and `origin` the block that was split.
 */
function joinInOrder(doc: DocView, lines: LineOrder, op: Extract<Operation, { type: "merge_block" }>, origin: BlockId, isMoved: boolean, isRejoined: boolean): readonly Operation[] {
  // Without text, the line can go from anywhere. The step can have taken its text out just now.
  if (lines.isEmpty(op.blockId) || contentLength(peekBlock(doc, op.blockId)?.content ?? []) === 0) return [op];
  // Someone who moved a line past text meant to. Otherwise, undos and an empty line that left its list can have put it there (#771).
  if (op.intoBlockId === origin) return lines.isParted(origin, op.blockId) || (!isMoved && lines.isApart(origin, op.blockId)) ? [] : [op];
  // When undoing an Enter put the line back into the one above, the two are one line, whatever the step put below it.
  // An Enter in a list can have put the line above in an item of its own: the line goes back into the item it came from.
  if (lines.isNext(op.intoBlockId, op.blockId, isRejoined ? "kept" : "all")) return [placeOf(doc, op.intoBlockId)?.parentId !== placeOf(doc, origin)?.parentId && lines.isNext(origin, op.blockId) ? { ...op, intoBlockId: origin } : op];
  // The line that followed the split went elsewhere, but the one it was split from may still be next to it.
  return lines.isNext(origin, op.blockId) ? [{ ...op, intoBlockId: origin }] : [];
}

/** What the step put in that is a copy of text it struck. */
function copiesIn(own: readonly ChainLink[]): readonly StepCopy[] {
  return stepCopies(own.filter(({ applied: { op } }) => op.type === "insert_inline" || op.type === "insert_block"), own[0]?.id).filter(({ isTakenOut }) => !isTakenOut);
}

/** The texts that the step put what it took out in, by the op that took it. */
function movedBy(own: readonly ChainLink[]): ReadonlyMap<number, readonly string[]> {
  const moved = new Map<number, string[]>();
  for (const { id, applied: { op, copies } } of own) {
    if (!copies?.some(({ isTakenOut }) => isTakenOut)) continue;
    const texts = textsIn(op);
    for (const { blockId, opsBack, isTakenOut } of copies) {
      const text = texts.get(blockId);
      if (!isTakenOut || text === undefined) continue;
      const others = moved.get(id - opsBack);
      if (!others) moved.set(id - opsBack, [text]);
      else if (others.at(-1) !== text) others.push(text);
    }
  }
  return moved;
}

/** The change that a link takes back or makes again, however often it was undone and redone: the link itself when it is neither. */
function startOf(link: ChainLink, logged: (id: number) => ChainLink | undefined): ChainLink {
  let start = link;
  for (let next: ChainLink | undefined = link; next; next = start.mirror === undefined ? undefined : logged(start.mirror)) {
    spendWork(1);
    start = next;
  }
  return start;
}

/** The blocks that changes since `start` in the log added, not counting those an undo or redo put back that were there at `start`. */
function blocksAddedIn(links: readonly ChainLink[], start: number): Set<BlockId> {
  const added = new Set<BlockId>();
  for (const { applied, mirror } of links) {
    if (mirror !== undefined && mirror >= start) continue;
    if (applied.op.type === "insert_block") subtreeIds(applied.op.block, added);
    else if (applied.op.type === "split_block") added.add(applied.op.newBlockId);
  }
  return added;
}

/**
 * The blocks that changes since `start` in the log moved to another place with what they held. A move
 * and its undo cancel out, but undoing a move from before `start` does move the block, unless it goes
 * back into a list or quote it had left: that isn't someone's choice of a new place. Moves into a
 * block that the same change put in don't count, nor do those of a line that was empty then. `doc` is
 * the document after the changes: what a line held is worked out from there, last change first.
 */
function blocksPlacedIn(links: readonly ChainLink[], start: number, doc: DocView): Set<BlockId> {
  const lengths = new Map<BlockId, number>();
  const lengthOf = (id: BlockId): number | undefined => {
    const known = lengths.get(id);
    if (known !== undefined) return known;
    const content = peekBlock(doc, id)?.content;
    if (content) lengths.set(id, contentLength(content));
    return lengths.get(id);
  };
  const grow = (id: BlockId, by: number) => lengths.set(id, (lengthOf(id) ?? 0) + by);
  const placed = new Set<BlockId>();
  const movedBack = new Set<number>();
  const parentsPutIn = new Map<number, Set<BlockId>>();
  for (const { applied: { op }, change } of links) {
    if (op.type !== "insert_block" || change === undefined) continue;
    const putIn = parentsPutIn.get(change) ?? new Set<BlockId>();
    parentsPutIn.set(change, subtreeIds(op.block, putIn));
  }
  spendWork(links.length);
  for (let i = links.length - 1; i >= 0; i--) {
    const { id, mirror, change, applied: { op } } = links[i]!;
    if (mirror !== undefined) movedBack.add(mirror);
    if (op.type === "insert_inline") grow(op.blockId, -contentLength(op.inlines));
    else if (op.type === "remove_inline") grow(op.blockId, op.length);
    else if (op.type === "split_block") grow(op.blockId, lengthOf(op.newBlockId) ?? 0);
    else if (op.type === "merge_block") {
      const at = op.joinOffset ?? 0;
      lengths.set(op.blockId, (lengthOf(op.intoBlockId) ?? 0) - at);
      lengths.set(op.intoBlockId, at);
    } else if (op.type === "remove_block" && op.removed) {
      for (const leaf of leavesOf([op.removed.block])) if (leaf.content) lengths.set(leaf.id, contentLength(leaf.content));
    } else if (op.type === "move_block" && (mirror === undefined || (mirror < start && op.from?.parentId === op.parentId)) && !movedBack.has(id) && !isMoveToSamePlace(op) && lengthOf(op.blockId) !== 0) {
      if (op.parentId === null || !parentsPutIn.get(change ?? -1)?.has(op.parentId)) placed.add(op.blockId);
    }
  }
  return placed;
}

/** A redo can log a move to where the block already was: taking it back leaves the block where it is by then. */
function isMoveToSamePlace(op: Operation): boolean {
  return op.type === "move_block" && op.from?.parentId === op.parentId && op.from.index === op.index;
}

/**
 * The move that puts a line back where it was before it was joined to the one above it, `origin`.
 * Blocks around them may have come and gone since, so it stays right after `origin` unless empty
 * lines were between them, and also when the place it had is past other text by now.
 */
function moveBelow(draft: Draft, op: Extract<Operation, { type: "move_block" }>, origin: BlockId, emptyBetween: number, pastedBlocks: ReadonlySet<BlockId>): Operation {
  // Someone may have put what they pasted in a quote or list since: then that holds the place.
  const pasted = withContainers(draft, pastedBlocks);
  // Text that follows in the same container by now would end up above the line.
  let isPassing = false;
  for (let id: BlockId | null = origin; id !== null; ) {
    const place: { parentId: BlockId | null; index: number } = placeOf(view(draft), id)!;
    if (place.parentId === op.parentId) {
      if (isPassing) return { ...op, ...placeOf(view(draft), op.blockId) };
      const siblings = peekSiblings(view(draft), place.parentId);
      for (let i = place.index + 1; i <= op.index; i++) {
        spendWork(1);
        // The line itself is still among them.
        const passed = siblings[i];
        // What was pasted there moved the text after it down: the line goes after that too.
        if (passed && passed.id !== op.blockId && pasted.has(passed.id)) return op;
        if (passed && passed.id !== op.blockId && (!passed.content || contentLength(passed.content) > 0)) return { ...op, index: place.index + 1 };
      }
      return op.index > place.index && emptyBetween > 0 ? op : { ...op, index: place.index + 1 };
    }
    const after = peekSiblings(view(draft), place.parentId).slice(place.index + 1);
    spendWork(after.length);
    if (after.some((block) => pasted.has(block.id))) return op;
    isPassing ||= after.some((block) => block.id !== op.blockId && holdsText(block));
    id = place.parentId;
  }
  return op;
}

/** The blocks that others moved since `start` and that were there before, not counting moves an undo or redo made. */
function blocksMovedIn(links: readonly ChainLink[], start: number): Set<BlockId> {
  const moved = new Set<BlockId>();
  for (const { applied, mirror } of links) if (applied.op.type === "move_block" && mirror === undefined) moved.add(applied.op.blockId);
  if (moved.size > 0) for (const id of blocksAddedIn(links, start)) moved.delete(id);
  return moved;
}

/**
 * Puts a removed block back in the block it was in, when that went since. A quote goes with its last line,
 * and is there again once someone puts a line back. When it isn't, it comes back with this block alone (#1180).
 */
function intoParentAgain(doc: DocView, reverted: Operation, later: readonly ChainLink[], undone: readonly ChainLink[]): readonly Operation[] {
  if (reverted.type !== "remove_block" || !reverted.removed) return [];
  let { parentId, index, block } = reverted.removed;
  const isBack = peekBlock(doc, block.id) !== undefined;
  // Each round goes further up: what a block was in can have gone after it.
  while (parentId !== null) {
    if (peekBlock(doc, parentId)) {
      return [{ type: "insert_block", parentId, index: Math.min(index, peekSiblings(doc, parentId).length), block }];
    }
    if (isBack) return [];
    spendWork(later.length);
    const at = later.findLastIndex(({ applied }) => applied.op.type === "remove_block" && applied.removedIds?.has(parentId!));
    const removal = later[at]?.applied.op;
    if (removal?.type !== "remove_block" || !removal.removed) return [];
    const { removed } = removal;
    const around = pathTo(removed.block, parentId);
    if (!around) return [];
    // A table is none without its columns.
    block = around.reduceRight((inner, shell) => ({ ...shell, children: [...(shell.children ?? []).filter(({ type, id }) => type === "table_column" && !peekBlock(doc, id)), inner] }), block);
    const [placed] = new Rebase([{ type: "insert_block", parentId: removed.parentId, index: removed.index, block }], later[at]).through([...later.slice(at + 1), ...undone]).result();
    if (placed) return [placed];
    ({ parentId, index } = removed);
  }
  return [];
}

/** For each block a step removed, and each block in one: where the removed one was among those the step removed from the same block. */
type RemovedOrder = ReadonlyMap<BlockId, { readonly parentId: BlockId | null; readonly rank: number }>;

/** The ops that leave every block where it is. */
const placeKeepingOps: ReadonlySet<Operation["type"]> = new Set(["insert_inline", "remove_inline", "add_mark", "remove_mark", "set_block"]);

/** Null when the step also put blocks somewhere, or nothing of what it removed is in the document: mapping knows the order then. */
function removedOrder(doc: DocView, own: readonly ChainLink[]): RemovedOrder | null {
  const inParent = new Map<BlockId | null, { index: number; readonly ids: ReadonlySet<BlockId> }[]>();
  // From the last removal to the first: each one shifts those that were after it.
  for (const { applied: { op } } of [...own].reverse()) {
    if (placeKeepingOps.has(op.type)) continue;
    // A join takes a line away too.
    if ((op.type !== "remove_block" && op.type !== "merge_block") || !op.removed) return null;
    const { parentId, index } = op.removed;
    const removed = inParent.get(parentId) ?? [];
    spendWork(1 + (removed.length >> 6));
    for (const each of removed) if (each.index >= index) each.index++;
    removed.push({ index, ids: "block" in op.removed ? subtreeIds(op.removed.block, new Set()) : new Set([op.blockId]) });
    inParent.set(parentId, removed);
  }
  const order = new Map<BlockId, { parentId: BlockId | null; rank: number }>();
  for (const [parentId, removed] of inParent) {
    for (const { index: rank, ids } of removed) for (const id of ids) order.set(id, { parentId, rank });
  }
  spendWork(order.size >> 6);
  return [...order.keys()].some((id) => peekBlock(doc, id)) ? order : null;
}

/**
 * The index for a removed block that goes back next to others of its step: after those that were before it, and before
 * those that were after it. Some can be there already, for what someone typed in them. As mapped when someone
 * moved one since, or put them in another order.
 */
function indexInOrder(doc: DocView, order: RemovedOrder, { parentId, index, block }: Extract<Operation, { type: "insert_block" }>, isMoved: (id: BlockId) => boolean): number {
  const own = order.get(block.id);
  if (!own || own.parentId !== parentId) return index;
  const siblings = peekSiblings(doc, parentId);
  spendWork(1 + (siblings.length >> 6));
  let from = 0;
  let to = siblings.length;
  for (const [i, { id }] of siblings.entries()) {
    const other = order.get(id);
    if (!other || other.parentId !== parentId || isMoved(id)) continue;
    if (other.rank < own.rank) from = i + 1;
    if (other.rank > own.rank) to = Math.min(to, i);
  }
  return from > to ? index : Math.max(from, Math.min(index, to));
}

/** Whether text to put back is right there already, because someone else put it there. */
function isTextBack(doc: DocView, { blockId, offset, inlines }: Extract<Operation, { type: "insert_inline" }>, later: readonly ChainLink[]): boolean {
  const text = contentText(inlines);
  const line = contentText(peekBlock(doc, blockId)?.content ?? []);
  spendWork(1 + later.length + ((line.length + text.length) >> 6));
  if (!line.startsWith(text, offset) && !line.startsWith(text, offset - text.length)) return false;
  return later.some(({ applied: { op } }) => {
    if (op.type === "insert_inline") return op.blockId === blockId && contentText(op.inlines).includes(text);
    return op.type === "insert_block" && [...leavesOf([op.block])].some(({ id, content }) => id === blockId && contentText(content ?? []).includes(text));
  });
}

/**
 * Undoes a join when someone else put the joined line back already: what the other line still has of its
 * text goes from there. Null when that has text the line is without.
 */
function leaveToReturned(doc: DocView, { blockId, offset, newBlockId }: Extract<Operation, { type: "split_block" }>): readonly Operation[] | null {
  // Mapped to the returned line itself: all the text there is its own.
  if (blockId === newBlockId) return null;
  const content = peekBlock(doc, blockId)?.content ?? [];
  const length = contentLength(content) - offset;
  if (length <= 0) return [];
  const isThere = contentText(peekBlock(doc, newBlockId)?.content ?? []).includes(contentText(content).slice(offset));
  return isThere ? [{ type: "remove_inline", blockId, offset, length }] : null;
}

/** The blocks from `root` down to the one with an id. */
function pathTo(root: Block, id: BlockId): readonly Block[] | null {
  if (root.id === id) return [root];
  for (const child of root.children ?? []) {
    const path = pathTo(child, id);
    if (path) return [root, ...path];
  }
  return null;
}

/**
 * The ops that put a removed block back when others have put some of what it held in the document
 * again: those blocks go back in as they are now, unless someone moved them after that. Text that they had
 * when they were removed and came back without goes back in them, but not what was taken out of them after
 * that. The block itself can be there too, without all it held, or with all of it: no ops then. Null when none
 * of them is there: the op then applies as it is.
 */
function putBackAround(doc: DocView, schema: Schema, op: Extract<Operation, { type: "insert_block" }>, later: readonly ChainLink[], budget: Pick<Found, "comparesLeft">): readonly Operation[] | null {
  const ids = subtreeIds(op.block, new Set());
  spendWork(1 + (ids.size >> 6));
  if (![...ids].some((id) => peekBlock(doc, id))) return null;
  const movedSince = new Set<BlockId>();
  spendWork(later.length);
  for (const { applied: { op: change } } of later) {
    if (change.type === "move_block") movedSince.add(change.blockId);
    if (change.type === "insert_block") for (const id of subtreeIds(change.block, new Set())) movedSince.delete(id);
  }
  const cameBackEmpty = new Set<BlockId>();
  const cameBack = textsSinceBack(later, op.block, budget, cameBackEmpty);
  // The blocks that are there, and those that held one.
  const around = new Set<BlockId>();
  const look = (block: Block): boolean => {
    let isAround = peekBlock(doc, block.id) !== undefined;
    for (const child of block.children ?? []) if (look(child)) isAround = true;
    if (isAround) around.add(block.id);
    return isAround;
  };
  look(op.block);
  const ops: Operation[] = [];
  /** Goes last: a container isn't there for the sake of text alone. */
  const texts: Operation[] = [];
  const putTextBack = ({ id, type, content }: Block): void => {
    const current = peekBlock(doc, id);
    if (!content || !current?.content) return;
    // Another type can refuse the marks and atoms it had.
    const inlines = (from: number, to: number): readonly Inline[] => {
      const piece = sliceContent(content, from, to);
      return type === current.type ? piece : [{ text: contentText(piece.filter(isTextRun)) }];
    };
    const now = contentText(current.content);
    let since = cameBack.get(id) ?? [];
    // This undo can have changed it already.
    if (since.filter(({ isThere }) => isThere).map(({ unit }) => unit).join("") !== now) since = unitsOf(now);
    const held = contentText(content);
    // It came back without any of its text: what it has is someone else's, and goes after that (#1302).
    if (cameBackEmpty.has(id) && !since.map(({ unit }) => unit).join("").includes(held)) return void texts.push({ type: "insert_inline", blockId: id, offset: 0, inlines: inlines(0, contentLength(content)) });
    const pieces = missingPieces(held, since.map(({ unit }) => unit).join(""), budget);
    // Someone typed over it before others got it back: what it was put back with is text of its own.
    const shared = held.length - pieces.reduce((length, { from, to }) => length + to - from, 0);
    if (shared < Math.min(SHARED_LENGTH, held.length, since.length) && since.some(({ isFirst, isThere }) => isFirst && isThere)) return;
    // From the last to the first, so that none shifts the next.
    for (const { at, from, to } of pieces.reverse()) {
      const back = inlines(from, to);
      const offset = since.slice(0, at).filter(({ isThere }) => isThere).length;
      if (contentLength(back) > 0) texts.push({ type: "insert_inline", blockId: id, offset, inlines: back });
    }
  };
  /** Whether the block is in its place then. */
  const putBack = (block: Block, parent: Block | null, parentId: BlockId | null, index: number): boolean => {
    const place = placeOf(doc, block.id);
    const isInPlace = place !== undefined && place.parentId === parentId;
    const isMoved = place !== undefined && !isInPlace && !movedSince.has(block.id);
    const added = (block.children ?? []).filter((child) => !around.has(child.id));
    if (isMoved) {
      // Outside a list or table, an item or row can have been shown as another block.
      const current = peekBlock(doc, block.id)!;
      const allowed = parent && schema.blocks.get(parent.type)?.children;
      const isOther = allowed ? !allowed.includes(current.type) : false;
      if (isOther && !schema.blocks.has(current.type)) {
        // One of an unknown type can only be moved or removed as a whole.
        const { attrs: _shown, ...rest } = current;
        ops.push({ type: "remove_block", blockId: block.id }, { type: "insert_block", parentId, index, block: { ...rest, type: block.type, ...(block.attrs ? { attrs: block.attrs } : {}) } });
      } else {
        ops.push({ type: "move_block", blockId: block.id, parentId, index });
        if (isOther) ops.push({ type: "set_block", blockId: block.id, blockType: block.type, attrs: block.attrs ?? {} });
      }
    }
    if (place) putTextBack(block);
    if (!place) ops.push({ type: "insert_block", parentId, index, block: block.children ? { ...block, children: added } : block });
    const before = ops.length;
    const children = (place ? peekSiblings(doc, block.id) : added).map(({ id }) => id);
    let next = 0;
    for (const child of block.children ?? []) {
      const at = children.indexOf(child.id, next);
      if (at >= 0) {
        next = at + 1;
        if (around.has(child.id)) putBack(child, block, block.id, at);
      } else if (placeOf(doc, child.id)?.parentId === block.id) {
        // Someone put it before one it came after.
        putBack(child, block, block.id, next);
      } else if (putBack(child, block, block.id, next)) children.splice(next++, 0, child.id);
    }
    // All it held is somewhere else now.
    if (!place && block.children?.length && added.length === 0 && ops.length === before) {
      ops.pop();
      return false;
    }
    return !place || isInPlace || isMoved;
  };
  const place = placeOf(doc, op.block.id);
  putBack(op.block, null, place ? place.parentId : op.parentId, place ? place.index : op.index);
  // With all of it there, nothing is left for this op to do. The step's others can still have something.
  return ops.length + texts.length > 0 || place ? [...ops, ...texts] : null;
}

/**
 * Text a step took out of a line before it removed that line, such as that of a line someone else had joined to it.
 * Mapping loses it when the line is there again with only what someone else typed in it: it goes back where it was.
 */
function intoReturnedLine(doc: DocView, link: ChainLink, own: readonly ChainLink[], later: readonly ChainLink[], budget: Pick<Found, "comparesLeft">): readonly Operation[] {
  const { op } = link.applied;
  if (op.type !== "remove_inline" || !op.removed) return [];
  const line = peekBlock(doc, op.blockId);
  if (!line?.content) return [];
  // The line as the step left it before it went.
  let text: string | null = null;
  for (const { id, applied } of [...own].reverse()) {
    if (id <= link.id) break;
    spendWork(1);
    const next = applied.op;
    if (text === null) {
      if (next.type !== "remove_block" || !next.removed || !applied.removedIds?.has(op.blockId)) continue;
      const cameBackEmpty = new Set<BlockId>();
      textsSinceBack(later, next.removed.block, budget, cameBackEmpty);
      if (!cameBackEmpty.has(op.blockId)) return [];
      text = contentText(pathTo(next.removed.block, op.blockId)?.at(-1)?.content ?? []);
    } else if ("blockId" in next && next.blockId === op.blockId) {
      if (next.type !== "remove_inline" || !next.removed) return [];
      text = text.slice(0, next.offset) + contentText(next.removed) + text.slice(next.offset);
    }
  }
  if (text === null) return [];
  const at = contentText(line.content).indexOf(text);
  spendWork((contentText(line.content).length + text.length) >> 6);
  return at < 0 ? [] : [{ type: "insert_inline", blockId: op.blockId, offset: at + op.offset, inlines: op.removed }];
}

/** A UTF-16 unit (or atom) that a line has or had, and whether it still does. */
interface Unit {
  readonly unit: string;
  isThere: boolean;
  /** The line was put back with it. */
  readonly isFirst?: boolean;
}

const unitsOf = (text: string): Unit[] => text.split("").map((unit) => ({ unit, isThere: true }));

/**
 * The text each line of a removed block has had since it came back, also what was taken out again. Except
 * text it didn't hold when it was removed: a line can come back with another's, which then goes on to that one.
 * Adds to `cameBackEmpty` the lines that came back as an empty line with what someone typed in it. What an empty
 * line gets in a later change can be its own text, as someone else's undo puts it back.
 */
function textsSinceBack(later: readonly ChainLink[], removed: Block, budget: Pick<Found, "comparesLeft">, cameBackEmpty: Set<BlockId>): Map<BlockId, Unit[]> {
  const held = new Map<BlockId, string>();
  for (const { id, content } of leavesOf([removed])) held.set(id, contentText(content ?? []));
  const texts = new Map<BlockId, Unit[]>();
  /** Takes the units out of the line's text. */
  const take = (id: BlockId, units: Unit[], taken: readonly Unit[]): void => {
    const text = taken.map(({ unit }) => unit).join("");
    spendWork(held.get(id)!.length >> 6);
    for (const unit of taken) unit.isThere = false;
    if (held.get(id)!.includes(text)) return;
    const gone = new Set(missingPieces(text, held.get(id)!, budget).flatMap(({ from, to }) => taken.slice(from, to)));
    texts.set(id, units.filter((unit) => !gone.has(unit)));
  };
  const indexAt = (units: readonly Unit[], offset: number): number => {
    let left = offset;
    for (let i = 0; i < units.length; i++) if (units[i]!.isThere && left-- === 0) return i;
    return units.length;
  };
  for (const [i, { applied: { op }, change }] of later.entries()) {
    if (op.type === "insert_block") {
      const typedIn = new Set<BlockId>();
      for (let n = i + 1; later[n]?.change === change; n++) {
        const next = later[n]!.applied.op;
        if (next.type !== "insert_inline") break;
        typedIn.add(next.blockId);
      }
      for (const { id, content } of leavesOf([op.block])) {
        if (!content || !held.has(id)) continue;
        texts.set(id, unitsOf(contentText(content)).map((unit) => ({ ...unit, isFirst: true })));
        if (content.length === 0 && typedIn.has(id)) cameBackEmpty.add(id);
        else cameBackEmpty.delete(id);
      }
      continue;
    }
    const units = "blockId" in op ? texts.get(op.blockId) : undefined;
    if (op.type === "merge_block") texts.delete(op.intoBlockId);
    if (!units) continue;
    spendWork(1 + (units.length >> 6));
    if (op.type === "insert_inline") units.splice(indexAt(units, op.offset), 0, ...unitsOf(contentText(op.inlines)));
    if (op.type === "remove_inline") {
      take(op.blockId, units, units.slice(indexAt(units, op.offset)).filter(({ isThere }) => isThere).slice(0, op.length));
    }
    if (op.type === "split_block") {
      const tail = units.slice(indexAt(units, op.offset)).filter(({ isThere }) => isThere);
      if (held.has(op.newBlockId)) texts.set(op.newBlockId, tail.map(({ unit }) => ({ unit, isThere: true })));
      cameBackEmpty.delete(op.newBlockId);
      take(op.blockId, units, tail);
    }
  }
  return texts;
}

/** How many pairs of characters one undo compares to find what lines share with what they were. */
const COMPARED_LIMIT = 1_000_000;
/** Shorter runs of text can be the same by chance. */
const SHARED_LENGTH = 3;

/**
 * The pieces of `held` that `there` is without, in order, with where in `there` each goes: right `after` what
 * came before it, or `at` where what comes next is, which differ when `there` has other text in between. When
 * it takes too long to tell, all that may differ counts.
 */
function missingPieces(held: string, there: string, budget: Pick<Found, "comparesLeft">): { readonly after: number; readonly at: number; readonly from: number; readonly to: number }[] {
  const pieces: { after: number; at: number; from: number; to: number }[] = [];
  const compare = (from: number, to: number, start: number, end: number): void => {
    while (from < to && start < end && held[from] === there[start]) (from++, start++);
    if (splitsPair(held, from) || splitsPair(there, start)) (from--, start--);
    while (from < to && start < end && held[to - 1] === there[end - 1]) (to--, end--);
    if (splitsPair(held, to) || splitsPair(there, end)) (to++, end++);
    if (from === to) return;
    const shared = start === end ? null : longestShared(from, to, start, end);
    if (!shared) return void pieces.push({ after: start, at: end, from, to });
    compare(from, shared.from, start, shared.start);
    compare(shared.from + shared.length, to, shared.start + shared.length, end);
  };
  const longestShared = (from: number, to: number, start: number, end: number) => {
    const size = (to - from) * (end - start);
    if (size > budget.comparesLeft) return null;
    budget.comparesLeft -= size;
    spendWork(size >> 6);
    let best = { from, start, length: 0 };
    let previous = new Uint32Array(end - start + 1);
    for (let i = from; i < to; i++) {
      const row = new Uint32Array(end - start + 1);
      for (let j = start; j < end; j++) {
        if (held[i] !== there[j]) continue;
        const length = (row[j - start + 1] = previous[j - start]! + 1);
        if (length > best.length) best = { from: i + 1 - length, start: j + 1 - length, length };
      }
      previous = row;
    }
    // Whole characters only.
    if (splitsPair(held, best.from)) best = { from: best.from + 1, start: best.start + 1, length: best.length - 1 };
    if (splitsPair(held, best.from + best.length)) best.length--;
    return best.length >= Math.min(SHARED_LENGTH, to - from, end - start) && best.length > 0 ? best : null;
  };
  compare(0, held.length, 0, there.length);
  return pieces;
}

/** The blocks that are still there, and every block they are in. */
function withContainers(draft: Draft, ids: ReadonlySet<BlockId>): Set<BlockId> {
  const all = new Set<BlockId>();
  for (const start of ids) {
    for (let id: BlockId | null = start; id !== null && !all.has(id); ) {
      spendWork(1);
      const place = placeOf(view(draft), id);
      if (!place) break;
      all.add(id);
      id = place.parentId;
    }
  }
  return all;
}

function takesText(op: Operation): boolean {
  return op.type === "remove_inline" || (op.type === "remove_block" && op.removed !== undefined && !isBlank(op.removed.block));
}

/** Whether all the text a block still holds, once the ops in `removals` take theirs out, is the step's too. */
function holdsOnlyStepText(root: Block, removals: readonly Operation[], origin: TextOrigin): boolean {
  const byLine = new Map<BlockId, Extract<Operation, { type: "remove_inline" }>[]>();
  for (const op of removals) if (op.type === "remove_inline") byLine.set(op.blockId, [...(byLine.get(op.blockId) ?? []), op]);
  for (const leaf of leavesOf([root])) {
    spendWork(1);
    if (!leaf.content || !origin.isStepText(leaf, byLine.get(leaf.id))) return false;
  }
  return true;
}

/** Whether one of the step's own texts is still in the document as it was. */
function isStillThere(doc: Doc, texts: readonly string[], origin: TextOrigin): boolean {
  for (const block of textBlocks(doc)) {
    for (const piece of origin.stepTexts(block)) {
      spendWork(1 + texts.length * (piece.length >> 6));
      if (texts.some((text) => piece.includes(text))) return true;
    }
  }
  return false;
}

/** Whether one of the texts ends with `end`. */
function endsOneOf(texts: readonly string[], end: string): boolean {
  spendWork(texts.length);
  return texts.some((text) => text.endsWith(end));
}

/** What an op put in, as text, by block. */
function textsIn(op: Operation): Map<BlockId, string> {
  const texts = new Map<BlockId, string>();
  if (op.type === "insert_inline") texts.set(op.blockId, contentText(op.inlines));
  if (op.type !== "insert_block") return texts;
  const stack = [op.block];
  for (let next = stack.pop(); next; next = stack.pop()) {
    spendWork(1);
    if (next.content?.length) texts.set(next.id, contentText(next.content));
    for (const child of next.children ?? []) stack.push(child);
  }
  return texts;
}

/** The step's moves that took a block from right below a container the step had just put in, by id, with that container. */
function wrapsOf(own: readonly ChainLink[]): ReadonlyMap<number, BlockId> {
  const wraps = new Map<number, BlockId>();
  // The latest container put in each parent, while nothing else has changed there.
  const latest = new Map<BlockId | null, { readonly id: BlockId; readonly index: number }>();
  for (const { id, applied: { op, insertedAt } } of own) {
    if (op.type === "insert_block") {
      if (op.block.children) latest.set(op.parentId, { id: op.block.id, index: op.index });
      else latest.delete(op.parentId);
    } else if (op.type === "move_block") {
      const wrap = op.from && latest.get(op.from.parentId);
      if (wrap && op.from?.index === wrap.index + 1 && op.parentId !== op.from.parentId) wraps.set(id, wrap.id);
      else if (op.from) latest.delete(op.from.parentId);
      latest.delete(op.parentId);
    } else if (op.type === "remove_block" || op.type === "merge_block") {
      if (op.removed) latest.delete(op.removed.parentId);
    } else if (insertedAt) latest.delete(insertedAt.parentId);
  }
  return wraps;
}

/**
 * The blocks others pasted into a line at or before `offset`. Pasting moves the rest of the line
 * below them, so what belongs after `offset` belongs below them too.
 */
function pastedBefore(later: readonly ChainLink[], line: BlockId, offset: number): ReadonlySet<BlockId> {
  const pasted = new Set<BlockId>();
  let rest: string | null = null;
  let put: BlockId[] = [];
  // Sync tells of the new blocks first, in any order, one of them with the rest of the line in it already.
  let arrived = { change: -1 as number | undefined, ids: [] as BlockId[], texts: [] as string[] };
  for (const { applied: { op }, change } of later) {
    if (op.type === "insert_block") {
      if (arrived.change !== change) arrived = { change, ids: [], texts: [] };
      arrived.ids.push(op.block.id);
      for (const text of textsIn(op).values()) arrived.texts.push(text);
    }
    if (op.type === "remove_inline") {
      const taken = op.removed ? contentText(op.removed) : "";
      if (arrived.change === change && op.blockId === line && op.offset <= offset && taken !== "" && endsOneOf(arrived.texts, taken)) {
        for (const id of arrived.ids) pasted.add(id);
        arrived = { change, ids: [], texts: [] };
      }
      rest = op.blockId === line && op.offset <= offset && op.removed ? contentText(op.removed) : null;
      put = [];
    }
    if (rest === null) continue;
    if (op.type === "insert_block") put.push(op.block.id);
    else if (op.type !== "insert_inline" && op.type !== "remove_inline") rest = null;
    if (rest === null || put.length === 0 || ![...textsIn(op).values()].includes(rest)) continue;
    for (const id of put) pasted.add(id);
    rest = null;
  }
  return pasted;
}

/**
 * Where a block goes that a step wrapped: right below the new container, as it was, wherever
 * that is now and whatever others put below it. When it isn't in there any more, it goes where it was mapped.
 */
function moveOutBelow(doc: DocView, op: Extract<Operation, { type: "move_block" }>, wrap: BlockId | undefined): typeof op {
  const place = wrap === undefined ? undefined : placeOf(doc, wrap);
  if (!place || place.parentId !== op.parentId || !isWithin(doc, op.blockId, wrap!)) return op;
  return { ...op, index: place.index + 1 };
}

/** The ids of a block that is in the document and of all in it; none when it is gone. */
function idsWithin(doc: DocView, id: BlockId): Set<BlockId> {
  const block = blockOf(doc, id);
  return block ? subtreeIds(block, new Set()) : new Set();
}

/** The container an op took a block out of, or put back empty. */
function emptiedBy(op: Operation): BlockId | null {
  if (op.type === "insert_block") return op.block.id;
  if (op.type === "move_block") return op.from?.parentId ?? null;
  return op.type === "remove_block" || op.type === "merge_block" ? op.removed?.parentId ?? null : null;
}

/**
 * Taking a step back can make a block a suggestion again (undoing an accept or a rejection), or leave one that no longer says that
 * it `holdsKept`. Rejecting it would then remove what others wrote, put or accepted in it since, and
 * what was there before the step. Keeps that apart from the suggestion, as a direct edit in it does. Returns the ops that took.
 */
function holdKeptAgain(draft: Draft, own: readonly ChainLink[], later: readonly ChainLink[], undone: readonly ChainLink[]): Result<AppliedOperation[]> {
  const again = new Set<BlockId>();
  const suggestions = new Set<string>();
  const look = (block: BlockWithSuggestion | undefined) => {
    if (block?.suggestion?.kind !== "insert") return;
    again.add(block.id);
    suggestions.add(block.suggestion.suggestion);
  };
  for (const { applied: { op } } of undone) {
    if (op.type === "set_block" && op.suggestion !== undefined) look(peekBlock(view(draft), op.blockId));
    else if (op.type === "insert_block") for (const id of subtreeIds(op.block, new Set())) look(peekBlock(view(draft), id));
    // Others can have written in what goes back there since.
    else if (op.type === "merge_block") look(insertedAround(draft, op.intoBlockId));
    else if (op.type === "move_block") look(insertedAround(draft, op.blockId));
  }
  if (again.size === 0) return ok([]);
  const before = startDraft(draft.state, draft.actor);
  const since = new KeptSince(own, later, undone, suggestions, (id) => suggestions.has(insertedAround(before, id)?.suggestion!.suggestion ?? ""), (id) => placeOf(view(draft), id)?.parentId ?? null);
  const keptBlocks = new Set<BlockId>();
  // New ones that were put into something that is kept, with the suggested block they are new with.
  const newInKept = new Map<BlockId, BlockId>();
  const keptTexts = new Map<BlockId, KeptRange[]>();
  // Blocks suggested to move, with the suggested block they are in.
  const movedIn = new Map<BlockId, BlockWithSuggestion>();
  for (const id of again) {
    const container = peekBlock(view(draft), id)!;
    const stack = [{ block: container as Block, isInKept: false }];
    for (let next = stack.pop(); next; next = stack.pop()) {
      const { block } = next;
      let { isInKept } = next;
      if (block !== container) {
        const kind = block.suggestion?.kind;
        // Whatever is suggested on its own in there is told apart already. A suggested move isn't: rejecting it leaves
        // the block here, as part of the container, when its former place is gone.
        if (kind === "insert" || kind === "split") continue;
        if (kind === "move") movedIn.set(block.id, container);
        const isNew = since.isNewWith(block.id, id);
        if (!isNew && !isInKept) keptBlocks.add(block.id);
        else if (isNew && isInKept) newInKept.set(block.id, id);
        isInKept = !isNew;
      }
      if (!block.content) {
        if (!block.suggestion?.holdsKept) for (const child of block.children ?? []) stack.push({ block: child, isInKept });
      } else if (!isInKept) keptTexts.set(block.id, since.keptText(block, id));
    }
  }
  const count = draft.run.applied.length;
  for (const [id, container] of newInKept) {
    const marked = markAsNew(draft, [peekBlock(view(draft), id)!], peekBlock(view(draft), container)!.suggestion!, (blockId) => keptBlocks.has(blockId));
    if (!marked.ok) return marked;
  }
  for (const id of keptBlocks) {
    const held = holdKept(draft, placeOf(view(draft), id)!.parentId, (blockId) => keptBlocks.has(blockId));
    if (!held.ok) return held;
  }
  for (const [id, ranges] of keptTexts) {
    const inserted = movedIn.get(id) ?? insertedAround(draft, id);
    // Text that is a suggestion itself stays one.
    if (!inserted || !hasPlainText(peekBlock(view(draft), id)!, ranges)) continue;
    const kept = keepText(draft, id, inserted, ranges);
    if (!kept.ok) return kept;
  }
  return ok(draft.run.applied.slice(count));
}

/** Whether any text at `ranges` (in order) isn't marked as inserted. */
function hasPlainText(line: Block, ranges: readonly KeptRange[]): boolean {
  let at = 0;
  let next = 0;
  for (const inline of line.content ?? []) {
    const end = at + inlineLength(inline);
    while (next < ranges.length && ranges[next]!.to <= at) next++;
    if (next < ranges.length && ranges[next]!.from < end && !inline.marks?.some((mark) => mark.type === INSERTION_MARK)) return true;
    at = end;
  }
  return false;
}

/**
 * Gives the items of a list whose type a replay changed the type that list takes, and an item whose
 * type it changed the one its list takes: others can have added or moved items since (#755).
 */
function matchItemTypes(draft: Draft, undone: readonly Operation[]): Result<AppliedOperation[]> {
  const { listItems } = draft.state.schema;
  const itemTypes = new Set(listItems.values());
  const lists = new Set<BlockId>();
  for (const op of undone) {
    if (op.type === "set_block" && op.blockType !== undefined && listItems.has(op.blockType)) lists.add(op.blockId);
    // The item itself, given its type back or put back itself.
    const id = op.type === "insert_block" ? op.block.id : op.type === "set_block" || op.type === "move_block" ? op.blockId : null;
    const item = id === null ? undefined : peekBlock(view(draft), id);
    if (!item || !itemTypes.has(item.type)) continue;
    const parentId = placeOf(view(draft), item.id)?.parentId;
    if (parentId) lists.add(parentId);
  }
  const applied: AppliedOperation[] = [];
  for (const id of lists) {
    const list = peekBlock(view(draft), id);
    const itemType = list && listItems.get(list.type);
    if (!itemType) continue;
    for (const item of list.children ?? []) {
      if (item.type === itemType || !itemTypes.has(item.type)) continue;
      const result = addOperation(draft, { type: "set_block", blockId: item.id, blockType: itemType, attrs: {} });
      if (!result.ok) return result;
      applied.push(result.value);
    }
  }
  return ok(applied);
}

/** How many texts of a step that weren't found are looked for in the document. */
const LOST_TEXT_LIMIT = 8;
/** How many different texts that an undo put back are counted to see whether any was gone. */
const COMPARED_TEXT_LIMIT = 50;

/**
 * The joins that brought a line the step split off into a line the step put in. That line goes with
 * the step, so the join is taken back first: then the text it brought is a line again, and can go
 * back where the step split it off (#811).
 */
function joinsIntoOwnLines(own: readonly ChainLink[], later: readonly ChainLink[]): readonly ChainLink[] {
  const splitOff = new Set<BlockId>();
  const putIn = new Set<BlockId>();
  for (const { applied: { op } } of own) {
    if (op.type === "split_block") splitOff.add(op.newBlockId);
    else if (op.type === "insert_block") subtreeIds(op.block, putIn);
  }
  if (splitOff.size === 0 || putIn.size === 0) return [];
  const joins = new Map<BlockId, ChainLink>();
  for (const link of later) {
    const { op } = link.applied;
    if (op.type === "merge_block" && splitOff.has(op.blockId) && putIn.has(op.intoBlockId)) joins.set(op.blockId, link);
    else if (op.type === "split_block") joins.delete(op.newBlockId);
  }
  return [...joins.values()].reverse();
}

/** Counts how many more times a text is in the document after these ops than before them. */
function gainsOf(links: readonly ChainLink[]): { readonly put: ReadonlySet<string>; readonly gainOf: (text: string) => number } {
  const put: string[] = [];
  const taken: string[] = [];
  for (const { applied: { op } } of links) {
    for (const text of textsIn(op).values()) put.push(text);
    if (op.type !== "remove_inline" && op.type !== "remove_block") continue;
    const inverse = invertOperation(op);
    if (inverse.ok) for (const back of inverse.value) for (const text of textsIn(back).values()) taken.push(text);
  }
  const timesIn = (texts: readonly string[], text: string) =>
    texts.reduce((times, other) => {
      spendWork(1 + (other.length >> 6));
      return times + other.split(text).length - 1;
    }, 0);
  return { put: new Set(put), gainOf: (text) => timesIn(put, text) - timesIn(taken, text) };
}

/** Whether an undo brings back none of what the step removed, and some of these texts are gone for good. */
function losesText(own: readonly ChainLink[], later: readonly ChainLink[], undone: readonly ChainLink[], texts: readonly string[]): boolean {
  const back = gainsOf(undone);
  // With so many different texts put back, comparing them all is too much work, so the undo goes on.
  if (back.put.size > COMPARED_TEXT_LIMIT || [...back.put].some((text) => text !== "" && back.gainOf(text) > 0)) return false;
  const step = gainsOf(own);
  // What someone's undo put back counts, but not the same word typed elsewhere, or taken out and put back since.
  const undoneSince = new Set(later.map(({ mirror }) => mirror));
  const since = gainsOf(later.filter(({ id, mirror }) => mirror !== undefined || undoneSince.has(id)));
  // Text the step only moved is not gone either.
  return texts.some((text) => step.gainOf(text) + back.gainOf(text) + Math.max(0, since.gainOf(text)) < 0);
}

/** What replaying a step finds out on the way. */
interface Found {
  readonly staying: Set<BlockId>;
  isGuess: boolean;
  /** Whether some of what the step copied stays, as the last of it. Mapping by place alone can't leave it. */
  leavesCopies?: boolean;
  /** How many more pairs of characters may be compared (see `missingPieces`). */
  comparesLeft: number;
}

/**
 * Replays a step by mapping the inverse of each of its ops through everything since. `staying` are
 * the lines a split of the step made that can't be joined back, and the containers it made that
 * others put something in: they are left with what the step moved there, and the ones found on the
 * way are added. With `isPlain`, every block goes by its mapped place alone.
 */
function replayMapped(state: EditorState, actor: Actor, mode: "undo" | "redo", options: ApplyOptions, step: HistoryStep, later: readonly ChainLink[], joined: readonly ChainLink[], found: Found, isPlain: boolean, conflict: (cause: MolatError) => Result<never>): Result<AppliedTransaction> {
  const { staying } = found;
  const history = state.history;
  const own = logRange(history, step.start, step.end);
  // The step's own later ops count too: they may have moved text in that can't go back now.
  const addedTo = isPlain ? new Set<number>() : insertionsAddedTo(own, later);
  // The inverse of the step's k-th op applies right after that op. It is mapped through
  // everything since: the step's later ops, the log after the step (one pass shared by all of
  // the step's inverses), then the inverses already applied here. Those mirror the step's later
  // ops, so positions the later ops collapsed come back exactly.
  const pending: Rebase[] = [];
  const copies = copiesIn(own);
  // Pictures and the like that the step dragged and whose original others took away since stay too (#1305).
  const lastBlocks = lastBlockCopies(own, viewOf(state.doc));
  // For blocks the step inserted that others added to: the text they came with, so that only it goes.
  const ownText = new Map<number, Rebase>();
  const draft = startDraft(state, actor);
  draft.origin = "restore";
  const holding = holdingIn(draft, own, mode);
  const ownChain = new LongChain(own);
  for (let k = step.end - 1; k >= step.start; k--) {
    const op = logEntry(history, k).applied.op;
    const inverse = holding.has(op) ? ok([]) : invertOperation(op);
    if (!inverse.ok) return conflict(inverse.error);
    const rest = ownChain.from(k + 1 - step.start);
    pending.push(new Rebase(inverse.value, logEntry(history, k)).through(rest));
    if (op.type === "insert_block" && (addedTo.has(k) || copies.length > 0 || lastBlocks.size > 0)) ownText.set(k, new Rebase(textRemovals(op.block)).through(rest));
  }
  // The selection before the step comes back too, carried through the same changes.
  const selected = step.selection.kind === "text" ? [new PointRebase(step.selection.anchor), new PointRebase(step.selection.head)] : [];
  for (const point of selected) point.through(logRange(history, step.start, step.end));
  followTogether([...pending, ...ownText.values()], selected, later);
  // Enter in a list moves the new line into an item of its own, with what followed it.
  const settings = new LaterSettings(later, actorKey(actor));
  const stayingIn = new Set<BlockId | null>(staying);
  const ownLines = new Set<BlockId>();
  const putIn = new Set<BlockId>();
  const holdsOwnLine = new Set<BlockId | null>();
  // The lines that the step itself can have moved past others, as redoing an Enter or undoing a join can:
  // they go back past them.
  const passedOn = new Set<BlockId>();
  const unjoined = new Set<BlockId>();
  for (const link of own) {
    const { op } = link.applied;
    if (op.type === "split_block") {
      if (startOf(link, loggedIn(history)).applied.op.type === "merge_block") unjoined.add(op.newBlockId);
      ownLines.add(op.newBlockId);
      putIn.add(op.newBlockId);
    } else if (op.type === "insert_block") subtreeIds(op.block, putIn);
    if (op.type !== "move_block") continue;
    if (staying.has(op.blockId)) stayingIn.add(op.parentId);
    if (ownLines.has(op.blockId)) holdsOwnLine.add(op.parentId);
    const isShifted = op.from?.parentId === op.parentId && op.from.index !== op.index;
    if (isShifted || unjoined.has(op.blockId)) passedOn.add(op.blockId);
  }
  // Read only when a line is joined or a block stays: most steps do neither.
  let known: Set<BlockId> | null = null;
  const added = () => (known ??= blocksAddedIn(later, step.start));
  let movedBlocks: Set<BlockId> | null = null;
  const movedIn = () => (movedBlocks ??= blocksMovedIn(later, step.start));
  let lines: LineOrder | null = null;
  let letters: Map<string, number> | null = null;
  const stepLetters = () => (letters ??= lettersOf(own));
  let followed: TextOrigin | null = null;
  const origin = () => (followed ??= new TextOrigin(own, later)).follow(undone);
  const wraps = wrapsOf(own);
  // Copies of text whose original others took away since stay: they are the last of it (#1120).
  const copied = copies.length > 0 ? new TextOrigin(own, later, copies) : null;
  const leavesCopies = copied?.leaveLastCopies() ?? false;
  if (leavesCopies) followed = copied;
  if (leavesCopies || lastBlocks.size > 0) {
    found.leavesCopies = true;
    if (isPlain) return conflict({ code: "text_moved", message: "What is left of what the step copied can't be told from the rest." });
  }
  const withoutLastCopies = (ops: readonly Operation[]) => (leavesCopies ? ops.flatMap((op) => (op.type === "remove_inline" ? origin().withoutLastCopies(op) : [op])) : ops);
  let movedLines: Set<BlockId> | null = null;
  const movedSince = () => (movedLines ??= new Set(later.flatMap(({ applied: { op } }, i) => {
    // A join taken back parts the lines and then moves the second home: that isn't moving it. Nor is
    // joining them again, which is logged with a move to where the line already is (#1154).
    const before = later[i - 1]?.applied.op;
    return op.type === "move_block" && !isMoveToSamePlace(op) && !(before?.type === "split_block" && before.newBlockId === op.blockId) ? [op.blockId] : [];
  })));
  // Whether someone moved the line, or a list item or quote it is in, somewhere else. Splitting a list moves its items to a new one: that isn't it.
  let placedBlocks: Set<BlockId> | null = null;
  const placed = () => (placedBlocks ??= blocksPlacedIn(later, step.end, viewOf(state.doc)));
  const isMovedSince = (id: BlockId) => {
    for (let at: BlockId | null = id; at !== null; at = parentOf(draft, at)) if (placed().has(at)) return true;
    return false;
  };
  // The lines that undoing an Enter joined to the one above.
  let rejoinedBlocks: Set<BlockId> | null = null;
  const rejoined = () => (rejoinedBlocks ??= new Set(later.flatMap(({ mirror, applied: { op } }) => (op.type === "merge_block" && mirror !== undefined ? [op.blockId] : []))));
  const isSuggested = own.some(({ applied: { op } }) => op.type === "add_mark" && op.mark.type === "deletion");
  // The texts the step put in that weren't found.
  const lost: string[] = [];
  // The texts the step moved that were taken out of where it put them.
  const takenOut = new Set<string>();
  const moved = movedBy(own);
  const undone: ChainLink[] = [];
  // Whether a text the step moved was in a block that was removed: others can have joined it to a line there (#826).
  const wentAlong = (text: string) => text !== "" && own.some(({ applied: { op } }) => [...textsIn(op).values()].includes(text)) && undone.some(({ applied: { op } }) => {
    if (op.type !== "remove_block" || !op.removed) return false;
    const removed = [...leavesOf([op.removed.block])].map(({ content }) => contentText(content ?? []));
    spendWork(1 + removed.length + (text.length >> 6));
    return removed.some((line) => line.includes(text));
  });
  // Text the step removed whose line is gone. When nothing comes back, the undo says so.
  const lineless: string[] = [];
  let isReplacementBack = false;
  // Others put some of what the step removed in the document again: then its text can be there again as well.
  const isPartlyBack = own.some(({ applied: { op } }) => (op.type === "remove_block" || op.type === "merge_block") && peekBlock(view(draft), op.blockId));
  const order = removedOrder(view(draft), own);
  /** Lines the step joined to others that someone else put back already. */
  const returned = new Set<BlockId>();
  const mirrors: (number | undefined)[] = [];
  for (const join of joined) {
    const inverse = invertOperation(join.applied.op);
    if (!inverse.ok) return conflict(inverse.error);
    for (const op of new Rebase(inverse.value, join).through(later.slice(later.findIndex(({ id }) => id === join.id) + 1)).through(undone).result()) {
      // A line that is gone by now has nothing to part.
      const applied = addOperation(draft, op);
      if (!applied.ok) break;
      undone.push({ id: history.length + undone.length, applied: applied.value, mirror: join.id });
      mirrors.push(join.id);
    }
  }
  const undoneChain = new LongChain(undone);
  for (const [i, rebase] of pending.entries()) {
    const k = step.end - 1 - i;
    const followedText = leavesCopies || lastBlocks.size > 0 || addedTo.has(k) ? ownText.get(k)?.through(undoneChain).result() : undefined;
    const text = followedText && withoutLastCopies(followedText);
    const { op: reverted, emptyBetween } = logEntry(history, k).applied;
    if (!isPlain && reverted.type === "move_block" && (staying.has(reverted.blockId) || (reverted.parentId !== null && stayingIn.has(reverted.parentId)))) continue;
    // Text of an inserted block that was joined to other lines since goes from there.
    // A suggested paste copies the rest of the line and marks the first one deleted: others may have kept only the copy.
    const inside = text && !isSuggested && reverted.type === "insert_block" ? idsWithin(view(draft), reverted.block.id) : null;
    const elsewhere = inside ? text!.filter((op) => op.type === "remove_inline" && !inside.has(op.blockId)) : [];
    const followedOps = rebase.through(undoneChain).result();
    const mapped = followedOps.length === 0 ? [...intoParentAgain(view(draft), reverted, later, undone), ...intoReturnedLine(view(draft), logEntry(history, k), own, later, found)] : followedOps;
    const ops = withoutLastCopies([...elsewhere, ...mapped].flatMap((op) => {
      if (op.type === "set_block") return [settings.keepIn(op, reverted, peekBlock(view(draft), op.blockId), state.schema)];
      if (op.type === "insert_block" && reverted.type === "remove_block") {
        // Its place can be counted from more siblings than there are, when the parent came back without some.
        const fitting = { ...op, index: Math.min(op.index, peekSiblings(view(draft), op.parentId).length) };
        if (order) fitting.index = indexInOrder(view(draft), order, fitting, (id) => movedSince().has(id));
        return putBackAround(view(draft), state.schema, fitting, later, found) ?? [fitting];
      }
      if (op.type === "split_block" && reverted.type === "merge_block" && peekBlock(view(draft), op.newBlockId)) {
        const ops = leaveToReturned(view(draft), op);
        if (ops) returned.add(op.newBlockId);
        return ops ?? [op];
      }
      if (op.type === "insert_inline" && reverted.type === "remove_inline" && returned.size > 0 && (returned.has(reverted.blockId) || op.blockId !== reverted.blockId) && peekBlock(view(draft), reverted.blockId)) {
        // The line can have some of the text, and mapping can still have it go to the line that this one was joined to.
        const line = contentText(peekBlock(view(draft), reverted.blockId)?.content ?? []);
        const { inlines } = op;
        const { offset } = op.blockId === reverted.blockId ? op : reverted;
        const text = contentText(inlines);
        if (line.includes(text)) return [];
        // From the last to the first, so that none shifts the next.
        const pieces = missingPieces(text, line, found).reverse();
        return pieces.map(({ after, from, to }): Operation => ({ type: "insert_inline", blockId: reverted.blockId, offset: to - from === text.length ? Math.min(offset, line.length) : after, inlines: sliceContent(inlines, from, to) }));
      }
      if (isPartlyBack && op.type === "insert_inline" && reverted.type === "remove_inline" && isTextBack(view(draft), op, later)) return [];
      if (isPlain) return [op];
      if (op.type === "move_block" && reverted.type === "move_block") op = moveOutBelow(view(draft), op, wraps.get(k));
      if (op.type === "move_block" && isMoveToSamePlace(reverted)) return [{ ...op, ...placeOf(view(draft), op.blockId) }];
      if (op.type !== "merge_block" || reverted.type !== "split_block") return keepOthersText(draft, op, reverted, text, origin, movedIn, lastBlocks);
      lines ??= new LineOrder(state.doc, added(), putIn, placed());
      return joinInOrder(view(draft), lines, op, reverted.blockId, passedOn.has(op.blockId) || isMovedSince(op.blockId) || (!lines.isEmpty(reverted.blockId) && isMovedSince(reverted.blockId)), rejoined().has(reverted.blockId));
    }));
    if (rebase.isGuess) found.isGuess = true;
    // Without a line to join it to, the line can still go back to where that was.
    if (reverted.type === "split_block" && mapped.length > 0 && ops.length === 0) staying.add(reverted.newBlockId);
    if (reverted.type === "insert_block" && text && !ops.some((op) => op.type === "remove_block" && op.blockId === reverted.block.id) && peekBlock(view(draft), reverted.block.id)) {
      // The step's own block stays for what others put in it: from here on it is one of theirs.
      for (const id of subtreeIds(reverted.block, new Set())) added().add(id);
      lines = null;
      // A list the step split off stays with the items it moved there: theirs come after those.
      if (reverted.block.children && !holdsOwnLine.has(reverted.block.id)) staying.add(reverted.block.id);
    }
    // Lines the step removed go back between the two lines it joined: then mapping knows the order.
    // Nor does right below the first line do once someone moved that line.
    const goesByMapping = reverted.type === "merge_block" && (own.some((link) => link.id < k && link.applied.op.type === "remove_block") || movedSince().has(reverted.intoBlockId));
    // Text the step moved away can't be taken from there when the line it came from is gone.
    if (reverted.type === "remove_inline" && ops.length === 0 && reverted.removed && (takenOut.has(contentText(reverted.removed)) || moved.get(k)?.some((text) => takenOut.has(text)) || wentAlong(contentText(reverted.removed)))) return conflict({ code: "target_gone", message: "The line that the step took text from was removed since." });
    // What replaced a text can hold it as well ("Acme" by "Acme Inc"), so counting wouldn't show that it is back.
    const next = k + 1 < step.end ? logEntry(history, k + 1).applied.op : null;
    if (reverted.type === "remove_inline" && ops.length > 0 && next?.type === "insert_inline" && next.blockId === reverted.blockId) isReplacementBack = true;
    if (reverted.type === "remove_inline" && mapped.length === 0 && !moved.has(k) && lineless.length < LOST_TEXT_LIMIT && reverted.removed?.length && !peekBlock(view(draft), reverted.blockId)) lineless.push(contentText(reverted.removed));
    const texts = textsIn(reverted);
    if (reverted.type === "insert_inline" && ops.length === 0 && !isPlain && lost.length < LOST_TEXT_LIMIT) for (const text of texts.values()) lost.push(text);
    let hasTakenText = false;
    for (const [n, op] of ops.entries()) {
      const split = ops[n - 1];
      const applied = addOperation(draft, !isPlain && emptyBetween !== undefined && !goesByMapping && op.type === "move_block" && split?.type === "split_block" ? moveBelow(draft, op, split.blockId, emptyBetween, pastedBefore(later, split.blockId, split.offset)) : op);
      if (!applied.ok) return conflict(applied.error);
      if (!takesOwnText(applied.value.op, texts, stepLetters)) return conflict({ code: "text_moved", message: "The text the step put in can't be told from text around it." });
      if (!hasTakenText && takesText(applied.value.op)) {
        hasTakenText = true;
        for (const text of texts.values()) takenOut.add(text);
      }
      undone.push({ id: history.length + undone.length, applied: applied.value, mirror: k });
      mirrors.push(k);
    }
  }
  if (lineless.length > 0 && !isReplacementBack && losesText(own, later, undone, lineless)) return conflict({ code: "target_gone", message: "The lines that the step removed text from are gone." });
  // Blocks that only hold other blocks and lost the last one, or never got theirs back, go too.
  for (const link of [...undone].reverse()) {
    for (let id = emptiedBy(link.applied.op); id !== null; ) {
      const container = peekBlock(view(draft), id);
      if (container?.children?.length !== 0) break;
      const parentId = placeOf(view(draft), id)!.parentId;
      const applied = addOperation(draft, { type: "remove_block", blockId: id });
      if (!applied.ok) return conflict(applied.error);
      undone.push({ id: history.length + undone.length, applied: applied.value });
      mirrors.push(undefined);
      id = parentId;
    }
  }
  if (undone.length === 0) return conflict(allGone(state.doc, own, later));
  // Everything else was removed since, by others: an empty line is left, as when someone removes the last block.
  if (siblingsOf(view(draft), null).length === 0) {
    const applied = addOperation(draft, { type: "insert_block", parentId: null, index: 0, block: { id: newBlockId(draft), type: state.schema.defaultBlock, content: [] } });
    if (!applied.ok) return conflict(applied.error);
    undone.push({ id: history.length + undone.length, applied: applied.value });
    mirrors.push(undefined);
  }
  const held = holdKeptAgain(draft, own, later, undone);
  if (!held.ok) return conflict(held.error);
  for (const applied of held.value) {
    undone.push({ id: history.length + undone.length, applied });
    mirrors.push(undefined);
  }
  const retyped = matchItemTypes(draft, undone.map((link) => link.applied.op));
  if (!retyped.ok) return conflict(retyped.error);
  for (const applied of retyped.value) {
    undone.push({ id: history.length + undone.length, applied });
    mirrors.push(undefined);
  }
  const [anchor, head] = selected.map((point) => point.through(undone).result());
  const selection: Selection | null = step.selection.kind === "text" ? (anchor && head ? { kind: "text", anchor, head } : null) : step.selection;
  const finished = finishDraft(draft, { ...options, mode, mirrors, ...(selection ? { preferredSelection: selection } : {}) });
  if (lost.length > 0 && finished.ok && isStillThere(finished.value.state.doc, lost, origin())) return conflict({ code: "text_moved", message: "The text the step put in was lost track of." });
  // What is left of the step makes no valid document: it no longer applies.
  return finished.ok || finished.error.code !== "schema_violation" ? finished : conflict(finished.error);
}

/**
 * Says that nothing the step changed can be undone any more. `details.isNothingLeft` says that it is all gone, too. That
 * takes proof: of everything the step did, it must be known on which text it was, and none of that may be anywhere in the
 * document. Text it took away or moved, a block's type, and blocks without text leave none to look for.
 */
function allGone(doc: Doc, own: readonly ChainLink[], later: readonly ChainLink[]): MolatError {
  const isNothingLeft = withReplayLimits(new Set(), REPLAY_WORK_LIMIT, () => {
    const traced: ChainLink[] = [];
    const marks: Mark[] = [];
    for (const link of own) {
      const { op } = link.applied;
      if (op.type === "insert_inline" || (op.type === "insert_block" && [...leavesOf([op.block])].every(({ content }) => content?.length))) traced.push(link);
      else if ((op.type === "add_mark" && op.mark.type !== "deletion") || op.type === "remove_mark") {
        // The text a mark was put on or taken off counts as the step's: followed as if it had been put in again.
        const { blockId, from, to } = op;
        if (op.type === "add_mark") marks.push(op.mark);
        for (const again of [{ type: "remove_inline", blockId, offset: from, length: to - from }, { type: "insert_inline", blockId, offset: from, inlines: [{ text: " ".repeat(to - from) }] }] as const) traced.push({ ...link, applied: { op: again } });
      } else return false;
    }
    return !new TextOrigin(traced, later).isStepLeftIn(doc, traced.flatMap(({ applied: { op } }) => [...textsIn(op).values()]), marks);
  });
  return { code: "target_gone", message: "Everything the step changed was removed since.", ...(isNothingLeft ? { details: { isNothingLeft } } : {}) };
}

/**
 * Drops the step the actor's undo or redo takes next, e.g. after it failed with undo_conflict. When the error's
 * `details.cause.details.isNothingLeft` is true, an editor goes on to the step before it at once.
 */
export function discardHistoryStep(state: EditorState, actor: Actor, stack: "undo" | "redo"): EditorState {
  return { ...state, history: dropNext(state.history, actor, stack) };
}

/**
 * Lets the steps before the one the actor's undo or redo takes next go first, after it failed only
 * because it was too much work. The step stays, and is tried again once the others are done and something changed.
 */
export function setHistoryStepAside(state: EditorState, actor: Actor, stack: "undo" | "redo"): EditorState {
  return { ...state, history: setNextAside(state.history, actor, stack) };
}

/**
 * Runs a built-in command against a state. Returns the next state and the filled-in transaction,
 * or an error: "command_not_applicable" when the command does not apply here, "invalid_arguments",
 * "unknown_command", or an operation or schema error.
 */
export function runCommand<N extends CommandName>(state: EditorState, name: N, args: CommandArgs[N], actor: Actor, options?: ApplyOptions & RunOptions): Result<AppliedTransaction>;
export function runCommand(state: EditorState, name: string, args: Readonly<Record<string, unknown>> | undefined, actor: Actor, options?: ApplyOptions & RunOptions): Result<AppliedTransaction>;
export function runCommand(state: EditorState, name: string, args: unknown, actor: Actor, options: ApplyOptions & RunOptions = {}): Result<AppliedTransaction> {
  const { before, suggesting, ...apply } = options;
  // Commands outside undo can't carry ops that belong in it.
  if (before !== undefined && (name === "undo" || name === "redo" || outsideHistory.has(name))) return fail("invalid_arguments", `${name} can't apply ops before it.`, `Apply the ops with apply(), then run ${name}.`, { command: name });
  if (name === "setSuggesting") return fail("command_not_applicable", "setSuggesting turns on suggestion mode of an editor; a bare state has no mode.", "Run it on an editor from createEditor().");
  if (name === "undo") return undo(state, actor, apply);
  if (name === "redo") return redo(state, actor, apply);
  const body = Object.prototype.hasOwnProperty.call(bodies, name) ? bodies[name as keyof typeof bodies] : undefined;
  if (!body) return fail("unknown_command", `Unknown command "${name}".`, `Use one of: ${commandNames.join(", ")}.`, { command: name });
  const draft = startDraft(state, actor);
  const isDirect = directCommands.has(name);
  if (suggesting && !isDirect) draft.suggest = suggesting;
  if (before !== undefined) {
    // While suggesting, ops ahead of a review command stay direct like it, so they may only swap the suggested text it resolves.
    const ids = suggesting && isDirect ? resolvedSuggestionIds(args) : null;
    const applied = applyBefore(draft, before, ids ? (op) => checkReviewedTextEdit(draft, op, ids) : undefined);
    if (!applied.ok) return applied;
  }
  try {
    body(draft, (args ?? {}) as Record<string, unknown>);
    // Undo can't take back what a command outside it changes, so those leave the columns as they are.
    if (draft.run.applied.length > 0 && !outsideHistory.has(name)) fixColumnsAround(draft);
  } catch (error) {
    if (error instanceof Abort) return { ok: false, error: error.error };
    throw error;
  }
  return finishDraft(draft, outsideHistory.has(name) ? { ...apply, transaction: { actor, addToHistory: false } } : apply);
}

/** The suggestion ids a review command's args name (`suggestion`, or `suggestions`); the command checks them itself. */
function resolvedSuggestionIds(args: unknown): Set<string> {
  const ids = new Set<string>();
  if (typeof args !== "object" || args === null) return ids;
  const { suggestion, suggestions } = args as { suggestion?: unknown; suggestions?: unknown };
  if (typeof suggestion === "string") ids.add(suggestion);
  if (Array.isArray(suggestions)) for (const id of suggestions) if (typeof id === "string") ids.add(id);
  return ids;
}

/**
 * Applies `RunOptions.before` to a command's draft, so the command starts from the doc after it.
 * `check`, when given, must pass for each op before it is applied.
 */
export function applyBefore(draft: Draft, before: RunOptions["before"], check?: (op: Operation) => Result): Result {
  if (typeof before !== "object" || before === null || !Array.isArray(before.ops)) {
    return fail("invalid_arguments", "before is { ops, selectionAfter? }.", "Pass the ops to apply first as before.ops.");
  }
  for (let i = 0; i < before.ops.length; i++) {
    const checked = check ? check(before.ops[i]!) : ok();
    const result = checked.ok ? addEdit(draft, before.ops[i]!) : checked;
    if (!result.ok) return { ok: false, error: { ...result.error, details: { ...result.error.details, beforeOpIndex: i } } };
  }
  if (before.selectionAfter !== undefined) {
    const valid = checkSelectionIn(draft.run.view, before.selectionAfter);
    if (!valid.ok) return valid;
    draft.selection = before.selectionAfter;
  }
  return ok();
}

/** Whether a command would succeed now. Nothing is applied. */
export function canRunCommand(state: EditorState, name: string, args: Readonly<Record<string, unknown>> | undefined, actor: Actor, suggesting?: SuggestionMode): boolean {
  if (name === "undo" || name === "redo") {
    return nextStep(state.history, actor, name) !== undefined;
  }
  return runCommand(state, name, args, actor, { dryRun: true, ...(suggesting ? { suggesting } : {}) }).ok;
}

// Queries for toolbars.

const queryActor: Actor = { kind: "system", id: "query" };

/** Marks that typed text would get right now (at the start of a range selection). */
export function activeMarks(state: EditorState): readonly Mark[] {
  const d = startDraft(state, queryActor);
  try {
    return typingMarks(d, focusPoint(d));
  } catch (error) {
    if (error instanceof Abort) return [];
    throw error;
  }
}

/**
 * For a mark: whether it covers all selected text (with a caret: whether typed text gets it).
 * For a block type: whether the selection's block, or one of its ancestors, has that type (and those attrs).
 */
export function isActive(state: EditorState, name: string, attrs?: Attrs): boolean {
  const d = startDraft(state, queryActor);
  try {
    if (state.schema.marks.has(name)) {
      const point = caretOf(d);
      if (point) return typingMarks(d, point).some((mark) => markMatches(mark, name, attrs));
      return rangeHasMark(d, selectedSegments(d), name, attrs);
    }
    const selection = state.selection;
    let current: BlockId | null = (selection.kind === "text" ? selection.head.blockId : selection.blockIds[0]) ?? null;
    while (current !== null) {
      const b = block(d, current);
      if (b.type === name) {
        if (hasAttrs(d, b, attrs ?? {})) return true;
      }
      current = parentOf(d, current);
    }
    return false;
  } catch (error) {
    if (error instanceof Abort) return false;
    throw error;
  }
}
