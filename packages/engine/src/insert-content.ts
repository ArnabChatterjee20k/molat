// The insertContent command: puts a slice of blocks (a paste) at the caret. See insertContentAt.
import { createBlockId } from "./block-id.ts";
import { abort, badArgs, block, notApplicable, step, view } from "./command-draft.ts";
import { leavingText, noteCopies } from "./copied-text.ts";
import type { LeavingText } from "./copied-text.ts";
import { childIdsOf, lastTextIn, placeOf } from "./doc-index.ts";
import { contentLength, inlineLength, sliceContent, withMarks } from "./inline.ts";
import { attrsEqual, isPlainObject } from "./json.ts";
import { isTextRun } from "./model.ts";
import type { Block, BlockId, Inline, Point } from "./model.ts";
import { DELETION_MARK, isReviewMark, isSuggestionMark, withoutSuggestionMarks } from "./review.ts";
import type { BlockSpec } from "./schema.ts";
import { caret } from "./selection.ts";
import { isIdTaken } from "./state.ts";
import type { Draft } from "./state.ts";
import {
  hasOthersChange,
  insertedAround,
  isJoinedByTextAfter,
  isOwnSuggestion,
  isStruck,
  joinedRun,
  joinHost,
  MAX_BLOCK_WORK,
  MAX_REMOVAL_PIECES,
  moveLineEnd,
  removeEmptied,
} from "./suggest.ts";
import { isTableStructureType } from "./table.ts";
import { outermostUnknownBlock } from "./unknown.ts";

/** Most blocks, counting nested ones, a slice (or the lines of one inserted text) may hold: about what one shared document can. */
export const MAX_INSERT_BLOCKS = 30_000;
/** Deepest nesting a slice may have: 1 for blocks without children. */
export const MAX_INSERT_DEPTH = 32;
/** Most text a slice, or one inserted text, may hold, in UTF-16 code units; each inline atom counts as 1. */
export const MAX_INSERT_TEXT = 2_000_000;
const MAX_MARKS_PER_INLINE = 64;

/** A checked slice, plus whether it holds table structure (rows, cells), which can't go inside a table. */
export interface Slice {
  readonly blocks: readonly Block[];
  readonly hasTableStructure: boolean;
  /** The blocks were moved here from this document, so their comments and suggestions come along. */
  readonly isMoved?: boolean;
  /** The blocks were copied in an editor: a block of a type the schema doesn't know goes in as it is, and a whole block takes an empty line's place. */
  readonly isCopied?: boolean;
}

/**
 * Checks the `blocks` argument's shape and size in one pass without recursion, so hostile input fails
 * with a code (invalid_arguments, too_large, too_deep) and never a TypeError or a stack overflow.
 */
export function readSlice(args: Record<string, unknown>): Slice {
  const blocks = args.blocks;
  const fix = "Pass { blocks: [{ id, type, content | children }] }.";
  if (!Array.isArray(blocks)) return badArgs("insertContent", "blocks must be an array of blocks.", fix);
  if (blocks.length > MAX_INSERT_BLOCKS) return tooLarge(`blocks holds more than ${MAX_INSERT_BLOCKS} blocks.`);
  let count = 0;
  let text = 0;
  let hasTableStructure = false;
  const stack: { value: unknown; depth: number }[] = [];
  for (let i = blocks.length - 1; i >= 0; i--) stack.push({ value: blocks[i], depth: 1 });
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (!isPlainObject(value) || typeof value.type !== "string") return badArgs("insertContent", "a block is not an object with a type.", fix);
    if (depth > MAX_INSERT_DEPTH) return abort("too_deep", `blocks nest deeper than ${MAX_INSERT_DEPTH} levels.`, "Insert a flatter slice.", { limit: MAX_INSERT_DEPTH });
    if (++count > MAX_INSERT_BLOCKS) return tooLarge(`blocks holds more than ${MAX_INSERT_BLOCKS} blocks.`);
    if (isTableStructureType(value.type)) hasTableStructure = true;
    if (value.attrs !== undefined && !isPlainObject(value.attrs)) return badArgs("insertContent", `block "${value.type}" has attrs that are not an object.`, fix);
    const content = value.content;
    if (content !== undefined) {
      if (!Array.isArray(content)) return badArgs("insertContent", `block "${value.type}" has content that is not an array.`, fix);
      if (content.length > MAX_INSERT_TEXT) return tooLarge(`a block holds more than ${MAX_INSERT_TEXT} inline items.`);
      for (const inline of content) {
        if (!isPlainObject(inline) || (typeof inline.text !== "string" && typeof inline.type !== "string")) return badArgs("insertContent", "content has an item that is neither a { text } run nor a { type } atom.", fix);
        const marks = inline.marks;
        if (marks !== undefined) {
          if (!Array.isArray(marks) || marks.length > MAX_MARKS_PER_INLINE || marks.some((mark) => !isPlainObject(mark) || typeof mark.type !== "string")) {
            return badArgs("insertContent", `content has marks that are not a list of at most ${MAX_MARKS_PER_INLINE} { type } objects.`, fix);
          }
        }
        text += typeof inline.text === "string" ? inline.text.length : 1;
        if (text > MAX_INSERT_TEXT) return tooLarge(`blocks holds more than ${MAX_INSERT_TEXT} characters of text.`);
      }
    }
    const children = value.children;
    if (children !== undefined) {
      if (!Array.isArray(children)) return badArgs("insertContent", `block "${value.type}" has children that are not an array.`, fix);
      if (count + children.length + stack.length > MAX_INSERT_BLOCKS) return tooLarge(`blocks holds more than ${MAX_INSERT_BLOCKS} blocks.`);
      for (let i = children.length - 1; i >= 0; i--) stack.push({ value: children[i], depth: depth + 1 });
    }
  }
  return { blocks: blocks as Block[], hasTableStructure };
}

export function tooLarge(message: string): never {
  return abort("too_large", message, "Insert a smaller slice.", { maxBlocks: MAX_INSERT_BLOCKS, maxText: MAX_INSERT_TEXT });
}

function doesNotFit(message: string, fix: string, details: Record<string, unknown>): never {
  return abort("schema_violation", message, fix, details);
}

/** A block id free in the document and among the blocks this command has already made. */
function freshId(d: Draft, used: Set<BlockId>): BlockId {
  const id = createBlockId((candidate) => used.has(candidate) || isIdTaken(d, candidate));
  used.add(id);
  return id;
}

/**
 * Content as it can sit in a block of `spec`: marks and atoms the schema knows but the block doesn't allow
 * are left out (the text stays), like typing there. Pasted content also loses review marks: comment
 * threads and suggestions belong to the document they were made in, and their authors can't be vouched for.
 * Content moved within the document (`isMoved`) keeps them, and is refused where an atom, comment or suggestion would be left out:
 * it leaves its old place, so it would be gone.
 */
function fitContent(d: Draft, content: readonly Inline[], spec: BlockSpec | undefined, isPasted: boolean, isMoved = false): Inline[] {
  const schema = d.state.schema;
  const allowedMarks = spec?.marks ? new Set(spec.marks) : null;
  const allowedAtoms = spec?.atoms ? new Set(spec.atoms) : null;
  const out: Inline[] = [];
  for (const inline of content) {
    if (!isTextRun(inline) && allowedAtoms && !allowedAtoms.has(inline.type) && schema.atoms.has(inline.type)) {
      if (isMoved && inline.type !== "hard_break") return wouldLose(inline.type);
      continue;
    }
    const kept = (inline.marks ?? []).filter((mark) => !(isPasted && !isMoved && isReviewMark(mark.type)) && !(allowedMarks && !allowedMarks.has(mark.type) && schema.marks.has(mark.type)));
    const lost = isMoved ? inline.marks?.find((mark) => isReviewMark(mark.type) && !kept.includes(mark)) : undefined;
    if (lost) return wouldLose(lost.type);
    const marks = kept.length > 0 ? { marks: kept } : {};
    const extra = inline.extra ? { extra: inline.extra } : {};
    if (isTextRun(inline)) {
      // Line breaks in pasted text (from code) become hard breaks where the block takes them, else spaces.
      const lines = isPasted && !spec?.code ? inline.text.split(/\r\n|\r|\n/) : [inline.text];
      const breaksAllowed = schema.atoms.has("hard_break") && (!allowedAtoms || allowedAtoms.has("hard_break"));
      lines.forEach((line, i) => {
        if (i > 0 && breaksAllowed) out.push({ type: "hard_break" });
        if (i > 0 && !breaksAllowed) out.push({ text: " ", ...marks });
        if (line.length > 0) out.push({ text: line, ...marks, ...extra });
      });
    } else {
      out.push({ type: inline.type, ...(inline.attrs ? { attrs: inline.attrs } : {}), ...marks, ...extra });
    }
  }
  return out;
}

/**
 * A copy of a pasted block with new ids all the way down, its content fitted to its own type, without review marks
 * unless it `isMoved`. `as` changes the type of the top block.
 */
function cloneBlock(d: Draft, used: Set<BlockId>, source: Block, isMoved = false, as?: string): Block {
  const schema = d.state.schema;
  const sourceSpec = schema.blocks.get(source.type);
  if (!sourceSpec && d.bringsUnknown) return cloneUnknown(d, used, source);
  if (!sourceSpec) return doesNotFit(`Block type "${source.type}" is not in the schema.`, "Insert only block types the schema has.", { type: source.type });
  const type = as ?? source.type;
  const hasContent = source.content !== undefined;
  const hasChildren = source.children !== undefined && source.children.length > 0;
  if ((sourceSpec.kind === "text" && hasChildren) || (sourceSpec.kind === "container" && hasContent) || (sourceSpec.kind === "atom" && (hasContent || hasChildren))) {
    return doesNotFit(`Block "${source.type}" is a ${sourceSpec.kind} block but has content or children it can't hold.`, "Give text blocks content and container blocks children.", { type: source.type });
  }
  const attrs = type === source.type && source.attrs ? { attrs: source.attrs } : {};
  const extra = source.extra ? { extra: source.extra } : {};
  const id = freshId(d, used);
  if (sourceSpec.kind === "text") return { id, type, ...attrs, content: fitContent(d, source.content ?? [], schema.blocks.get(type), true, isMoved), ...extra };
  if (sourceSpec.kind === "container") {
    const children = (source.children ?? []).map((child) => cloneBlock(d, used, child, isMoved));
    return { id, type, ...attrs, children: source.type === "table" ? withNewColumns(source.children ?? [], children) : children, ...extra };
  }
  return { id, type, ...attrs, ...extra };
}

/** A copy of a block of unknown type with new ids, and nothing else changed in it. */
function cloneUnknown(d: Draft, used: Set<BlockId>, { suggestion: _, ...source }: Block): Block {
  return {
    ...source,
    id: freshId(d, used),
    ...(source.content ? { content: source.content.map((inline) => (inline.marks ? withMarks(inline, inline.marks.filter((mark) => !isReviewMark(mark.type))) : inline)) } : {}),
    ...(source.children ? { children: source.children.map((child) => cloneUnknown(d, used, child)) } : {}),
  };
}

/**
 * A cloned table's rows with each cell's `column` attr pointing at the clone of the column it named.
 * A cell naming a column the table doesn't have loses the attr, so it takes the next free slot.
 */
function withNewColumns(sources: readonly Block[], clones: readonly Block[]): Block[] {
  const columnIds = new Map<string, BlockId>();
  sources.forEach((source, i) => {
    // The first of two columns with one id is the one a table's grid uses.
    if (source.type === "table_column" && !columnIds.has(source.id)) columnIds.set(source.id, clones[i]!.id);
  });
  if (columnIds.size === 0) return [...clones];
  const retarget = (cell: Block): Block => {
    const old = cell.attrs?.column;
    if (old === undefined) return cell;
    const { column: _dropped, ...rest } = cell.attrs!;
    const next = typeof old === "string" ? columnIds.get(old) : undefined;
    const attrs = next === undefined ? rest : { ...rest, column: next };
    return { ...cell, attrs };
  };
  return clones.map((clone) => (clone.type === "table_row" && clone.children ? { ...clone, children: clone.children.map(retarget) } : clone));
}

/** The text of a slice's text blocks in reading order, one line each, for places that hold only plain text. */
function plainLines(blocks: readonly Block[]): string[] {
  const lines: string[] = [];
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.content) {
      let line = "";
      for (const inline of current.content) line += isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : "";
      lines.push(line);
    } else if (current.children) {
      for (let i = current.children.length - 1; i >= 0; i--) stack.push(current.children[i]!);
    }
  }
  return lines;
}

/**
 * What of the text after the caret is copied after the pasted blocks while suggesting, when it can't
 * be split off with its marks: the copy is suggested new text, so it takes no suggestion marks along,
 * and it leaves out what stays behind in the caret's block (text already struck, and inline atoms the
 * schema doesn't know, which are never struck).
 */
export function copiedTail(d: Draft, tail: readonly Inline[]): Inline[] {
  return tail
    .filter((inline) => !isStruck(inline) && (isTextRun(inline) || d.state.schema.atoms.has(inline.type)))
    .map((inline) => withMarks(inline, withoutSuggestionMarks(inline.marks ?? [])));
}

/**
 * Whether the text after the caret can be split off, as Enter does, and joined by
 * `last`, the last pasted block when it is a text block. The split-off block takes that block's type,
 * so the type must allow everything in the text and, while suggesting, be the actor's to set.
 */
function canSplitTail(d: Draft, target: Block, tail: readonly Inline[], last: Block | null): boolean {
  if (last === null || (last.type === target.type && attrsEqual(last.attrs, target.attrs) && !last.extra)) return true;
  const inserted = insertedAround(d, target.id);
  if (last.extra || (d.suggest && inserted && !isOwnSuggestion(inserted.suggestion!, d.suggest.actor))) return false;
  return fitsIn(d, tail, d.state.schema.blocks.get(last.type));
}

/** Whether a block of `spec` can hold all of `content` with its formatting. */
function fitsIn(d: Draft, content: readonly Inline[], spec: BlockSpec | undefined): boolean {
  // What fits is kept one to one, so anything left out shows as a missing inline or fewer marks.
  const fitted = fitContent(d, content, spec, false);
  return fitted.length === content.length && fitted.every((inline, i) => (inline.marks?.length ?? 0) === (content[i]!.marks?.length ?? 0));
}

/**
 * While suggesting: takes out the text after the caret that is not struck. What is struck stays, with the suggestion it
 * has: in the actor's own new text, removing it would drop someone else's.
 */
function removeUnstruck(d: Draft, blockId: BlockId, from: number, tail: readonly Inline[]): void {
  const stretches: { from: number; to: number }[] = [];
  let at = from;
  for (const inline of tail) {
    const to = at + inlineLength(inline);
    const last = stretches[stretches.length - 1];
    if (!isStruck(inline)) {
      if (last?.to === at) last.to = to;
      else stretches.push({ from: at, to });
    }
    at = to;
  }
  if (stretches.length > MAX_REMOVAL_PIECES || stretches.length * block(d, blockId).content!.length > MAX_BLOCK_WORK) return abort("suggestion_unsupported", "The text after the caret is in too many separate stretches of suggested removals to move at once.", "Resolve some suggestions first.", { pieces: stretches.length });
  for (const stretch of stretches.reverse()) step(d, { type: "remove_inline", blockId, offset: stretch.from, length: stretch.to - stretch.from });
}

function setCaret(d: Draft, point: Point): void {
  d.selection = caret(point);
}

function wouldLose(type: string): never {
  return doesNotFit(`The place this moves to can't hold its "${type}".`, "Move it to a block that can, or move only the text around it.", { type });
}

/** What moving `blocks` into code or a caption, as plain text, would lose besides formatting: the type of an atom, leaf block or review mark. */
function lostAsPlainText(d: Draft, blocks: readonly Block[]): string | null {
  const pending = [...blocks];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (!current.content && !current.children?.length) return current.type;
    for (const inline of current.content ?? []) {
      if (!isTextRun(inline) && inline.type !== "hard_break") return inline.type;
      // While suggesting, someone else's suggestions stay with the text, which is only struck.
      const mark = inline.marks?.find(({ type }) => isReviewMark(type) && !(d.suggest && isSuggestionMark(type)));
      if (mark) return mark.type;
    }
    for (const child of current.children ?? []) pending.push(child);
  }
  return null;
}

/**
 * Puts a slice of blocks at a caret (the selection has already been replaced).
 * - Into a code block or a caption: the slice's text only, joined by line breaks (a caption: spaces).
 * - A single text block: its content goes in at the caret, marks kept.
 * - Several blocks: the first text block joins the text before the caret, the last text block the text
 *   after it, and the blocks between go after the caret's block, each with a new id. Into an empty text
 *   block the first block's type is taken.
 * - Into a list item, a pasted list's items join the list as items of its type; other blocks become items.
 * Content that doesn't fit where it lands fails with `schema_violation` and nothing changes.
 * Returns the blocks it put after the caret's block, as they were inserted.
 */
export function insertContentAt(d: Draft, slice: Slice, point: Point): readonly Block[] {
  const schema = d.state.schema;
  const pieces = slice.blocks;
  const target = block(d, point.blockId);
  if (!target.content) return notApplicable("The caret is not in a text block.");
  const targetSpec = schema.blocks.get(target.type);
  const used = new Set<BlockId>();
  // An unknown block can't be suggested: accepting it would be an edit in content that is read-only here.
  if (slice.isCopied && !d.suggest) d.bringsUnknown = true;
  for (const piece of pieces) {
    const spec = schema.blocks.get(piece.type);
    if (!spec && d.bringsUnknown) continue;
    if (!spec) return doesNotFit(`Block type "${piece.type}" is not in the schema.`, "Insert only block types the schema has.", { type: piece.type });
    if (spec.kind === "text" && piece.children !== undefined && piece.children.length > 0) return doesNotFit(`Text block "${piece.type}" has children.`, "Give text blocks content and container blocks children.", { type: piece.type });
  }

  // Text suggested to join code or a caption takes what those do: the join would drop the rest.
  const host = d.suggest ? joinHost(view(d), target) ?? target : target;
  const isPlain = (type: string) => type === "table_caption" || schema.blocks.get(type)?.code === true;
  if (host !== target && isPlain(host.type) && !isPlain(target.type)) {
    const lost = slice.isMoved ? lostAsPlainText(d, pieces) : null;
    if (lost !== null) return wouldLose(lost);
    const lines = plainLines(pieces);
    const text = schema.blocks.get(host.type)?.code ? lines.join("\n") : lines.join(" ").replace(/\r\n|\r|\n/g, " ");
    const inlines = fitContent(d, [{ text }], targetSpec, true);
    if (inlines.length > 0) step(d, { type: "insert_inline", blockId: target.id, offset: point.offset, inlines });
    setCaret(d, { blockId: target.id, offset: point.offset + contentLength(inlines) });
    return [];
  }

  if (targetSpec?.code || target.type === "table_caption") {
    const lost = slice.isMoved ? lostAsPlainText(d, pieces) : null;
    if (lost !== null) return wouldLose(lost);
    const lines = plainLines(pieces);
    const text = targetSpec?.code ? lines.join("\n") : lines.join(" ").replace(/\r\n|\r|\n/g, " ");
    if (text.length > 0) step(d, { type: "insert_inline", blockId: target.id, offset: point.offset, inlines: [{ text }] });
    setCaret(d, { blockId: target.id, offset: point.offset + text.length });
    return [];
  }

  const kindOf = (piece: Block) => schema.blocks.get(piece.type)?.kind;
  const only = pieces[0]!;
  const place = placeOf(view(d), target.id)!;
  const parentId = place.parentId;
  const canHold = (containerId: BlockId | null, type: string) =>
    (d.bringsUnknown && !schema.blocks.has(type)) || (containerId === null ? schema.topLevel.has(type) : (schema.blocks.get(block(d, containerId).type)?.children?.includes(type) ?? false));
  const isEmptyLine = target.type === schema.defaultBlock && contentLength(target.content) === 0;
  const takesPlace = slice.isCopied && !d.suggest && isEmptyLine && kindOf(only) === "text" && (only.type !== target.type || only.extra !== undefined) && canHold(parentId, only.type);
  if (pieces.length === 1 && kindOf(only) === "text" && !takesPlace) {
    const inlines = fitContent(d, only.content ?? [], targetSpec, true, slice.isMoved);
    if (inlines.length > 0) step(d, { type: "insert_inline", blockId: target.id, offset: point.offset, inlines });
    setCaret(d, { blockId: target.id, offset: point.offset + contentLength(inlines) });
    return [];
  }

  if (slice.hasTableStructure) {
    for (let id: BlockId | null = parentId; id !== null; id = placeOf(view(d), id)?.parentId ?? null) {
      if (block(d, id).type === "table") return doesNotFit("A table's rows and cells can't be pasted into a table.", "Paste them outside the table.", { blockId: target.id });
    }
  }
  const grandparentId = parentId === null ? null : (placeOf(view(d), parentId)?.parentId ?? null);
  const itemId = grandparentId !== null && schema.blocks.get(block(d, grandparentId).type)?.list === true ? parentId : null;
  const isListMode = itemId !== null && pieces.some((piece) => schema.blocks.get(piece.type)?.list === true);

  const targetLength = contentLength(target.content);
  // While suggesting, struck text reads as gone, and the line goes on in the blocks suggested to join it.
  const line = d.suggest ? joinedRun(view(d), target) : [target];
  // What gives way to the paste when nothing is left in the line. With someone else's change to one of these pending, it can't: it stays.
  const givingWay = line.slice(0, line.indexOf(target) + 1);
  const wasEmpty = targetLength === 0 && line.length === 1 || (d.suggest !== undefined && line.every((part) => part.content!.every(isStruck)) && !givingWay.some((part) => hasOthersChange(part, d.suggest!.actor)));
  const isJoinedByText = d.suggest !== undefined && isJoinedByTextAfter(view(d), target);
  // Struck text that the first pasted block's type can't hold, such as bold in code, would keep the line from becoming one.
  const takesHeadType = !wasEmpty || !canHold(parentId, only.type) || line.every((part) => fitsIn(d, part.content!, schema.blocks.get(only.type)));
  const isHeadMerged = kindOf(only) === "text" && !takesPlace && takesHeadType;
  const rest = isHeadMerged ? pieces.slice(1) : pieces;

  // The text after the caret waits until the pasted blocks are in.
  // While suggesting it is split off instead, as Enter does, so it keeps its marks and their authors.
  let tail = sliceContent(target.content, point.offset, targetLength);
  let tailStart: Block | null = null;
  let splitsTail = false;
  const copied = d.suggest ? copiedTail(d, tail) : tail;
  const lastPasted = pieces[pieces.length - 1]!;
  if (d.suggest ? copied.length > 0 || isJoinedByText : !isListMode && copied.length > 0) {
    if (kindOf(lastPasted) === "text") tailStart = cloneBlock(d, used, lastPasted, slice.isMoved);
    // Text suggested to join a line in another container can't be split off there: a list goes in with a copy of it, unless more text follows it.
    const joinsElsewhere = isListMode && placeOf(view(d), host.id)?.parentId !== parentId && !isJoinedByText;
    splitsTail = !joinsElsewhere && canSplitTail(d, target, tail, tailStart);
  }
  if (!splitsTail) tail = copied;
  let leaving: readonly LeavingText[] = [];
  if (targetLength > point.offset && !splitsTail) {
    if (d.suggest) leaving = leavingText(d, [target.id], () => removeUnstruck(d, target.id, point.offset, sliceContent(target.content!, point.offset, targetLength)));
    else step(d, { type: "remove_inline", blockId: target.id, offset: point.offset, length: targetLength - point.offset });
  }

  let caretPoint: Point = { blockId: target.id, offset: point.offset };
  if (isHeadMerged) {
    let spec = targetSpec;
    if (wasEmpty && (only.type !== host.type || only.attrs !== undefined) && canHold(parentId, only.type)) {
      step(d, { type: "set_block", blockId: host.id, blockType: only.type, attrs: only.attrs ?? {} });
      spec = schema.blocks.get(only.type);
    }
    const inlines = fitContent(d, only.content ?? [], spec, true, slice.isMoved);
    if (inlines.length > 0) step(d, { type: "insert_inline", blockId: target.id, offset: point.offset, inlines });
    caretPoint = { blockId: target.id, offset: point.offset + contentLength(inlines) };
  }

  const tailId = freshId(d, used);
  if (splitsTail) step(d, { type: "split_block", blockId: target.id, offset: caretPoint.offset, newBlockId: tailId });

  // Place the blocks, each with new ids.
  const inserted: Block[] = [];
  let containerId: BlockId | null = parentId;
  let index = place.index + 1;
  const itemTypeOfList = (listId: BlockId) => schema.listItems.get(block(d, listId).type)!;
  let hostType = "";
  if (isListMode) {
    containerId = placeOf(view(d), itemId!)!.parentId;
    index = placeOf(view(d), itemId!)!.index + 1;
    hostType = itemTypeOfList(containerId!);
  }
  const insert = (clone: Block) => {
    step(d, { type: "insert_block", parentId: containerId, index: index++, block: clone });
    inserted.push(clone);
  };
  for (const piece of splitsTail && tailStart ? rest.slice(0, -1) : rest) {
    const spec = schema.blocks.get(piece.type);
    if (!spec && !d.bringsUnknown) return doesNotFit(`Block type "${piece.type}" is not in the schema.`, "Insert only block types the schema has.", { type: piece.type });
    if (isListMode) {
      if (spec?.list) {
        for (const item of piece.children ?? []) insert(cloneBlock(d, used, item, slice.isMoved, hostType));
      } else {
        insert({ id: freshId(d, used), type: hostType, children: [cloneBlock(d, used, piece, slice.isMoved)] });
      }
    } else {
      if (!canHold(containerId, piece.type)) {
        return doesNotFit(`A "${piece.type}" block can't go ${containerId === null ? "at the top level" : `inside a "${block(d, containerId).type}"`}.`, "Paste it where the schema allows it, or insert other blocks.", { type: piece.type, parentId: containerId });
      }
      insert(cloneBlock(d, used, piece, slice.isMoved));
    }
  }

  if (splitsTail) {
    if (isListMode) {
      // The split-off text gets an item of its own, with what followed it, as after Enter.
      const newItemId = freshId(d, used);
      const moving = childIdsOf(view(d), itemId!)!.slice(placeOf(view(d), tailId)!.index);
      step(d, { type: "insert_block", parentId: containerId, index: index++, block: { id: newItemId, type: hostType, children: [] } });
      moveLineEnd(d, moving, newItemId);
      containerId = newItemId;
    }
    // The last pasted text block becomes the start of the split-off text, which takes its type.
    if (tailStart) {
      if (!canHold(containerId, tailStart.type)) return doesNotFit(`A "${tailStart.type}" block can't go ${containerId === null ? "at the top level" : `inside a "${block(d, containerId).type}"`}.`, "Paste it where the schema allows it, or insert other blocks.", { type: tailStart.type, parentId: containerId });
      const { type, attrs } = block(d, tailId);
      if (type !== tailStart.type || !attrsEqual(attrs, tailStart.attrs)) step(d, { type: "set_block", blockId: tailId, blockType: tailStart.type, attrs: tailStart.attrs ?? {} });
      if (tailStart.content!.length > 0) step(d, { type: "insert_inline", blockId: tailId, offset: 0, inlines: tailStart.content! });
    }
    setCaret(d, { blockId: tailId, offset: contentLength(tailStart?.content ?? []) });
    return inserted;
  }

  const beforeTail = d.run.applied.length;
  const laterSiblings = isListMode ? block(d, itemId!).children!.slice(placeOf(view(d), target.id)!.index + 1) : [];
  if (inserted.length === 0) {
    // Nothing to place (an empty list): the text after the caret goes back where it was.
    const back = fitContent(d, tail, targetSpec, false);
    if (back.length > 0) step(d, { type: "insert_inline", blockId: target.id, offset: caretPoint.offset, inlines: back });
    noteCopies(d, leaving, beforeTail);
    setCaret(d, caretPoint);
    return inserted;
  }

  const last = inserted[inserted.length - 1]!;
  const lastPiece = rest[rest.length - 1]!;
  const lastText = lastTextIn(block(d, last.id));
  const lastTextBlock = lastText && outermostUnknownBlock(view(d), schema, lastText.id) === null ? lastText : undefined;
  const mergesTail = kindOf(lastPiece) === "text" && lastTextBlock !== undefined;
  const hasTailWork = tail.length > 0 || laterSiblings.length > 0;
  let after: Point;
  if (mergesTail || (!hasTailWork && lastTextBlock !== undefined)) {
    const end = contentLength(lastTextBlock.content!);
    const back = fitContent(d, tail, schema.blocks.get(lastTextBlock.type), false);
    if (back.length > 0) step(d, { type: "insert_inline", blockId: lastTextBlock.id, offset: end, inlines: back });
    for (const sibling of laterSiblings) step(d, { type: "move_block", blockId: sibling.id, parentId: last.id, index: block(d, last.id).children!.length });
    after = { blockId: lastTextBlock.id, offset: end };
  } else {
    // The text after the caret starts a block of its own after the pasted ones.
    const textId = freshId(d, used);
    const keepsType = tail.length > 0 && (isListMode ? (schema.blocks.get(hostType)?.children?.includes(target.type) ?? false) : canHold(containerId, target.type));
    const tailBlock: Block = keepsType
      ? { id: textId, type: target.type, ...(target.attrs ? { attrs: target.attrs } : {}), content: fitContent(d, tail, targetSpec, false) }
      : { id: textId, type: schema.defaultBlock, content: fitContent(d, tail, schema.blocks.get(schema.defaultBlock), false) };
    if (isListMode) {
      const newItemId = freshId(d, used);
      step(d, { type: "insert_block", parentId: containerId, index: index++, block: { id: newItemId, type: hostType, children: [tailBlock] } });
      laterSiblings.forEach((sibling, i) => step(d, { type: "move_block", blockId: sibling.id, parentId: newItemId, index: 1 + i }));
    } else {
      step(d, { type: "insert_block", parentId: containerId, index: index++, block: tailBlock });
    }
    after = { blockId: textId, offset: 0 };
  }
  noteCopies(d, leaving, beforeTail);

  // A block that held nothing and was not joined to the first pasted block gives way to the pasted ones.
  if (wasEmpty && !isHeadMerged) {
    // While suggesting only the line goes, so what someone else writes in it meanwhile can stay; an item left empty goes with it. A suggested new item goes at once.
    const holder = isListMode && block(d, itemId!).children!.length === 1 && (!d.suggest || insertedAround(d, itemId!)) ? itemId! : target.id;
    // Empty lines suggested to join it join the pasted text instead.
    if (givingWay.length > 1) for (const part of givingWay.reverse()) removeEmptied(d, part.id);
    else removeEmptied(d, holder);
  }
  setCaret(d, after);
  return inserted;
}
