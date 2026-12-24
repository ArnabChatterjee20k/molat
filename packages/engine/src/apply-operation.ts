import type { Schema } from "./create-schema.ts";
import { addToIndex, commitView, depthOf, editableChildren, entryOf, MAX_BLOCK_DEPTH, treeHeight, isWithin, peekNextTextBlock, peekBlock, peekSiblings, placeOf, previousTextBlock, removeFromIndex, replaceBlock, setParent, viewOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { quotedId } from "./quoted-id.ts";
import { characterAround, contentBetween, cutContent, joinContent, lengthOf, markSpansBetween, replaceContent } from "./edit-content.ts";
import { canonicalMarks, contentLength, MarkSpans, normalizeContent, withMarks, withSpan } from "./inline.ts";
import { isTextRun } from "./model.ts";
import type { Attrs, Block, BlockId, BlockSuggestion, Doc, Inline, Mark, Point, TextRun } from "./model.ts";
import type { BlockPlace, MarkSpan, Operation, Result } from "./operation.ts";
import { attrsEqual, canonicalJson, MAX_NESTING, nestingProblem } from "./json.ts";
import { fail, ok } from "./result.ts";

/** An operation as applied: filled in, plus what selection mapping and history rebasing need. */
export interface AppliedOperation {
  readonly op: Operation;
  /** Blocks that no longer exist after the op (removed subtree, or the merged block). */
  readonly removedIds?: ReadonlySet<BlockId>;
  /** For remove_block: where points inside the removed blocks go. Null when no text block is left. */
  readonly relocation?: Point | null;
  /** For split_block: where the new block went. */
  readonly insertedAt?: BlockPlace;
  /** For merge_block: how many empty lines were between the two blocks. Not set when text was, so that undoing the merge puts none there. */
  readonly emptyBetween?: number;
  /** For a suggested insertion that holds a copy of text its change struck elsewhere: which text. Kept in the history only, for undo. */
  readonly copies?: readonly CopiedText[];
  /** For a suggested insertion of dragged blocks without text, such as a picture, and for an undo or redo of one: the block each is a copy of. Kept in the history only, for undo. */
  readonly copiedBlocks?: ReadonlyMap<BlockId, BlockId>;
}

/** A stretch of inserted text that is a copy of struck text, or the text itself, taken from elsewhere. */
export interface CopiedText {
  /** The line it was put in, and where it starts in what was put there. */
  readonly blockId: BlockId;
  readonly at: number;
  readonly length: number;
  /** How many ops before this one the text was struck. Below 0 in an undo or redo, which says where the text is once it is done. */
  readonly opsBack: number;
  /** The line that text is in, and where it starts in what that op struck there. */
  readonly from: Point;
  /** Set for an undo or redo: then `from` is where that text is in its line, right after that op. */
  readonly isInLine?: boolean;
  /** Set when it wasn't struck but really taken out, as the actor's own new text is. */
  readonly isTakenOut?: boolean;
}

/** What a run of operations changed, for schema checks after the run. */
export interface Touched {
  /** Blocks whose own type, attrs or content must be checked. */
  readonly blocks: Set<BlockId>;
  /** Blocks whose whole subtree must be checked (inserted blocks). */
  readonly trees: Set<BlockId>;
  /** Parents (null = top level) whose children list must be checked. */
  readonly parents: Set<BlockId | null>;
}

export interface OperationRun {
  readonly view: DocView;
  readonly schema: Schema;
  readonly applied: AppliedOperation[];
  readonly touched: Touched;
}

export function startRun(doc: Doc, schema: Schema): OperationRun {
  return { view: viewOf(doc), schema, applied: [], touched: { blocks: new Set(), trees: new Set(), parents: new Set() } };
}

/** Makes the run's final doc own the updated block index (only for runs that are kept). */
export function commitRun(run: OperationRun): void {
  commitView(run.view);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function blockNotFound(id: unknown) {
  return fail("block_not_found", `No block with id "${String(id)}".`, "Read the document again to get current block ids.", { blockId: id });
}

function notText(id: BlockId) {
  return fail("not_a_text_block", `Block "${id}" holds no inline content.`, "Target a text block (paragraph, heading, code block).", { blockId: id });
}

function invalidOp(message: string, fix: string, details?: Record<string, unknown>) {
  return fail("invalid_operation", message, fix, details);
}

function isOffset(value: unknown, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;
}

function offsetOutOfRange(id: BlockId, value: unknown, length: number) {
  return fail("offset_out_of_range", `Offset ${String(value)} is outside block "${id}" (length ${length}).`, `Use an offset from 0 to ${length}.`, { blockId: id, offset: value, length });
}

function isMark(value: unknown): value is Mark {
  return isObject(value) && typeof value.type === "string" && (value.attrs === undefined || isObject(value.attrs)) && (value.extra === undefined || isObject(value.extra));
}

function isInline(value: unknown): value is Inline {
  if (!isObject(value)) return false;
  if (value.extra !== undefined && !isObject(value.extra)) return false;
  if (value.marks !== undefined && !(Array.isArray(value.marks) && value.marks.every(isMark))) return false;
  if (typeof value.text === "string") return true;
  return typeof value.type === "string" && (value.attrs === undefined || isObject(value.attrs));
}

/** The offsets an operation gives in one text block, by the field that gives them. */
function offsetsOf(op: Operation): readonly (readonly [field: string, offset: number])[] {
  switch (op.type) {
    case "insert_inline":
    case "split_block":
      return [["offset", op.offset]];
    case "remove_inline":
      return [["offset", op.offset], ["length", op.offset + op.length]];
    case "add_mark":
    case "remove_mark":
      return [["from", op.from], ["to", op.to]];
    default:
      return [];
  }
}

/**
 * Fails when an operation someone makes now has an offset inside a character that takes two UTF-16
 * units: applying it would destroy the character, and widening it would change text nobody named. Whatever
 * else is wrong with it is left for `runOperation` to report. Undo, redo and remote changes aren't
 * checked: they can't be sent back, and applying them keeps the text well-formed.
 */
export function checkOffsets(view: DocView, op: Operation): Result {
  if (!isObject(op) || !("blockId" in op)) return ok();
  const block = typeof op.blockId === "string" ? peekBlock(view, op.blockId) : undefined;
  return block?.content ? checkOffsetsIn(view, block, offsetsOf(op)) : ok();
}

/** Fails when one of these offsets is inside a character of the block (see `checkOffsets`). */
export function checkOffsetsIn(view: DocView, block: Block, offsets: readonly (readonly [field: string, offset: number])[]): Result {
  for (const [field, offset] of offsets) {
    if (!isOffset(offset, lengthOf(view, block))) return ok();
    const character = characterAround(view, block, offset);
    if (character === undefined) continue;
    const [before, after] = [offset - 1, offset + 1];
    const place = field === "length" ? "a length that ends at" : `${field} to`;
    return fail("offset_inside_character", `Offset ${offset} in block ${quotedId(block.id)} is inside the character "${character}".`, `Set ${place} ${before} (before it) or ${after} (after it). Offsets count UTF-16 units: most emoji take 2 or more.`, { blockId: block.id, field, offset, before, after });
  }
  return ok();
}

export function isValidBlockId(id: unknown): id is BlockId {
  return typeof id === "string" && id.length > 0 && !id.startsWith("$");
}

/** Checks a block tree's shape and returns it in canonical form, or an error. */
function canonicalTree(block: unknown, view: DocView, seen: Set<string>): Result<Block> {
  if (!isObject(block)) return invalidOp("A block must be an object.", "Pass { id, type, content | children }.");
  const { id, type, attrs, content, children, extra, suggestion } = block;
  if (!isValidBlockId(id)) return invalidOp(`Block id ${JSON.stringify(id)} is not valid.`, 'Use a non-empty string that does not start with "$" (see createBlockId).');
  if (seen.has(id) || entryOf(view, id)) return fail("duplicate_block_id", `Block id "${id}" is already in use.`, "Generate a new id with createBlockId.", { blockId: id });
  seen.add(id);
  if (typeof type !== "string") return invalidOp(`Block "${id}" has no type.`, "Set a block type from the schema.", { blockId: id });
  if (attrs !== undefined && !isObject(attrs)) return invalidOp(`Block "${id}" attrs must be an object.`, "Pass attrs as a JSON object.", { blockId: id });
  if (extra !== undefined && !isObject(extra)) return invalidOp(`Block "${id}" extra must be an object.`, "Pass extra as a JSON object, or leave it out.", { blockId: id });
  if (suggestion !== undefined && !isObject(suggestion)) return invalidOp(`Block "${id}" suggestion must be an object.`, "Pass a block suggestion { kind, suggestion, author }, or leave it out.", { blockId: id });
  if (content !== undefined && children !== undefined) return invalidOp(`Block "${id}" has both content and children.`, "Text blocks have content; container blocks have children.", { blockId: id });
  const out: { id: BlockId; type: string; attrs?: Attrs; content?: readonly Inline[]; children?: readonly Block[]; extra?: Attrs; suggestion?: BlockSuggestion } = { id, type };
  if (attrs !== undefined && Object.keys(attrs).length > 0) out.attrs = attrs as Attrs;
  if (extra !== undefined && Object.keys(extra).length > 0) out.extra = extra as Attrs;
  // Checked against the schema with the rest of the block (see validate.ts).
  if (suggestion !== undefined) out.suggestion = suggestion as unknown as BlockSuggestion;
  if (content !== undefined) {
    if (!Array.isArray(content) || !content.every(isInline)) return invalidOp(`Block "${id}" content is not a list of inlines.`, "Use { text, marks? } runs and { type, attrs? } atoms.", { blockId: id });
    out.content = normalizeContent(content);
  }
  if (children !== undefined) {
    if (!Array.isArray(children)) return invalidOp(`Block "${id}" children is not a list.`, "Pass children as an array of blocks.", { blockId: id });
    const list: Block[] = [];
    for (const child of children) {
      const result = canonicalTree(child, view, seen);
      if (!result.ok) return result;
      list.push(result.value);
    }
    out.children = list;
  }
  return ok(out);
}

function textBlock(view: DocView, id: unknown): Result<Block> {
  const block = typeof id === "string" ? peekBlock(view, id) : undefined;
  if (!block) return blockNotFound(id);
  if (!block.content) return notText(block.id);
  return ok(block);
}

/** Replaces the marks of every inline in [from, to). */
function changeMarks(view: DocView, block: Block, from: number, to: number, change: (marks: readonly Mark[]) => readonly Mark[]): void {
  if (from === to) return;
  replaceContent(view, block.id, from, to, contentBetween(view, block, from, to).map((inline) => withMarks(inline, change(inline.marks ?? []))));
}

/** The block with `suggestion` as its pending suggestion; null or undefined: none. */
function withSuggestion(block: Block, suggestion: BlockSuggestion | null | undefined): Block {
  const { suggestion: _old, ...rest } = block;
  return suggestion ? { ...rest, suggestion } : rest;
}

function setAttrs(block: Block, type: string, attrs: Attrs | undefined): Block {
  const { attrs: _old, ...rest } = block;
  const out: Block = { ...rest, type };
  return attrs !== undefined && Object.keys(attrs).length > 0 ? { ...out, attrs } : out;
}

/** Marks that conflict with `type` (either direction of `excludes`). */
function conflictsWith(schema: Schema, type: string): ReadonlySet<string> {
  return schema.exclusions.get(type) ?? new Set();
}

/** Applies one operation to the run's working doc. */
function tooDeep(): Result<never> {
  return fail("too_deep", `Blocks may nest at most ${MAX_BLOCK_DEPTH} levels deep.`, "Insert or move the block at a shallower level.");
}

export type MarkOperation = Extract<Operation, { type: "add_mark" | "remove_mark" }>;

export const isMarkOperation = (op: Operation): op is MarkOperation => isObject(op) && (op.type === "add_mark" || op.type === "remove_mark");

/** Fewer than this are as quick one by one. */
const MIN_MARK_RUN = 8;

/**
 * Applies the mark operations at the start of `ops` that are on one block, with the same result as one by
 * one, and returns how many it applied. Each run of text gets its list of marks once, not once for every
 * operation: a small change from a peer can put hundreds of marks on text in hundreds of runs. It stops
 * before an operation that can't be applied, is on no text or cuts a character in two, for `runOperation`.
 */
export function runMarkOperations(run: OperationRun, ops: readonly Operation[], start: number): number {
  const first = ops[start]!;
  if (!isMarkOperation(first)) return 0;
  const { view, schema } = run;
  const block = typeof first.blockId === "string" ? peekBlock(view, first.blockId) : undefined;
  if (!block?.content) return 0;
  const length = lengthOf(view, block);
  const isPlain = (attrs: unknown): boolean => attrs === undefined || (isObject(attrs) && Object.values(attrs).every((value) => value !== undefined));
  const edges = new Map<number, boolean>();
  const isEdge = (offset: unknown): offset is number => {
    if (!isOffset(offset, length)) return false;
    if (!edges.has(offset)) edges.set(offset, characterAround(view, block, offset) === undefined);
    return edges.get(offset)!;
  };
  const batch: MarkOperation[] = [];
  for (let i = start; i < ops.length; i++) {
    const op = ops[i]!;
    if (!isMarkOperation(op) || op.blockId !== block.id || nestingProblem(op) || !isEdge(op.from) || !isEdge(op.to) || op.to <= op.from) break;
    if (op.type === "add_mark" ? !isMark(op.mark) || !isPlain(op.mark.attrs) : typeof op.markType !== "string" || !isPlain(op.attrs)) break;
    batch.push(op);
  }
  if (batch.length < MIN_MARK_RUN) return 0;

  // The text cut at every edge, so each operation is on whole pieces.
  const cuts = [...edges].flatMap(([offset, isWhole]) => (isWhole ? [offset] : [])).sort((a, b) => a - b);
  const [from, to] = [cuts[0]!, cuts.at(-1)!];
  const pieces: MarkedPiece[] = [];
  const startingAt = new Map<number, number>();
  let at = from;
  let nextCut = 0;
  for (const inline of contentBetween(view, block, from, to)) {
    const end = at + (isTextRun(inline) ? inline.text.length : 1);
    while (at < end) {
      while (nextCut < cuts.length && cuts[nextCut]! <= at) nextCut++;
      const pieceEnd = Math.min(end, cuts[nextCut] ?? end);
      const isWhole = !isTextRun(inline) || pieceEnd - at === inline.text.length;
      const pieceStart = isTextRun(inline) ? inline.text.length - (end - at) : 0;
      startingAt.set(at, pieces.length);
      pieces.push({ from: at, to: pieceEnd, inline: isWhole ? inline : { ...inline, text: (inline as TextRun).text.slice(pieceStart, pieceStart + pieceEnd - at) }, marks: marksByType(inline.marks ?? []) });
      at = pieceEnd;
    }
  }
  startingAt.set(to, pieces.length);

  /** Where marks of these types are on some pieces. With `key`, only those with its attrs. */
  const spansOf = (inRange: readonly MarkedPiece[], types: readonly string[], key?: string): readonly MarkSpan[] => {
    const spans = new MarkSpans();
    for (const piece of inRange) {
      for (const each of types) {
        const byAttrs = piece.marks.get(each);
        if (byAttrs === undefined) continue;
        for (const marks of key === undefined ? byAttrs.values() : [byAttrs.get(key) ?? []]) for (const mark of marks) spans.add(piece.from, piece.to, mark);
      }
    }
    return spans.sorted();
  };
  /** The last mark added of a type that text can have more than one of: the next one finds the same marks, and it. */
  let last: { readonly span: MarkSpan; readonly previous: readonly MarkSpan[]; readonly isNew: boolean } | undefined;
  for (const op of batch) {
    const inRange = pieces.slice(startingAt.get(op.from)!, startingAt.get(op.to)!);
    if (op.type === "remove_mark") {
      last = undefined;
      const key = op.attrs === undefined ? undefined : canonicalJson(op.attrs);
      const removed = spansOf(inRange, [op.markType], key);
      for (const { marks } of inRange) {
        if (key === undefined) marks.delete(op.markType);
        else marks.get(op.markType)?.delete(key);
      }
      run.applied.push({ op: { type: "remove_mark", blockId: block.id, from: op.from, to: op.to, markType: op.markType, ...(op.attrs !== undefined ? { attrs: op.attrs } : {}), removed } });
      continue;
    }
    const mark = canonicalMarks([op.mark])![0]!;
    const key = canonicalJson(mark.attrs ?? {});
    const conflicts = conflictsWith(schema, mark.type);
    const overlaps = schema.marks.get(mark.type)?.allowsOverlap === true;
    const isNext = last !== undefined && last.isNew && last.span.mark.type === mark.type && last.span.from === op.from && last.span.to === op.to;
    const previous = isNext ? withSpan(last!.previous, last!.span) : spansOf(inRange, [mark.type, ...conflicts]);
    let isNew = overlaps;
    for (const { marks } of inRange) {
      for (const type of conflicts) marks.delete(type);
      let byAttrs = marks.get(mark.type);
      // Text that already has this mark (same type and attrs) keeps it, with its extra.
      const same = byAttrs?.get(key)?.[0];
      if (same !== undefined) isNew = false;
      if (byAttrs === undefined || !overlaps) marks.set(mark.type, (byAttrs = new Map()));
      byAttrs.set(key, [same ?? mark]);
    }
    // What was in conflict with it is gone from there now.
    last = { span: { from: op.from, to: op.to, mark }, previous: isNext ? previous : previous.filter((span) => span.mark.type === mark.type), isNew };
    run.applied.push({ op: { type: "add_mark", blockId: block.id, from: op.from, to: op.to, mark: op.mark, previous } });
  }
  replaceContent(view, block.id, from, to, pieces.map(({ inline, marks }) => withMarks(inline, [...marks.values()].flatMap((byAttrs) => [...byAttrs.values()].flat()))));
  run.touched.blocks.add(block.id);
  return batch.length;
}

/** A stretch of a block's text with one set of marks, by type and then by attrs. More than one with the same attrs differ in their extra. */
interface MarkedPiece {
  readonly from: number;
  readonly to: number;
  readonly inline: Inline;
  readonly marks: Map<string, Map<string, Mark[]>>;
}

function marksByType(marks: readonly Mark[]): Map<string, Map<string, Mark[]>> {
  const byType = new Map<string, Map<string, Mark[]>>();
  for (const mark of marks) {
    let byAttrs = byType.get(mark.type);
    if (byAttrs === undefined) byType.set(mark.type, (byAttrs = new Map()));
    const key = canonicalJson(mark.attrs ?? {});
    const same = byAttrs.get(key);
    if (same === undefined) byAttrs.set(key, [mark]);
    else same.push(mark);
  }
  return byType;
}

export function runOperation(run: OperationRun, op: Operation): Result<AppliedOperation> {
  if (!isObject(op)) return invalidOp("An operation must be an object.", "See the Operation type.");
  const problem = nestingProblem(op);
  if (problem === "too_deep") return fail("too_deep", `The operation nests deeper than ${MAX_NESTING} levels.`, "Send flatter blocks and attrs.");
  // A hole is a value JSON can't carry, refused like any other non-JSON attr value.
  if (problem === "hole") return fail("schema_violation", "The operation has a list with a hole (a missing item).", "Send lists with every item set, as JSON has.");
  const { view, touched, schema } = run;
  let applied: AppliedOperation;
  switch (op.type) {
    case "insert_inline": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = lengthOf(view, block);
      if (!isOffset(op.offset, length)) return offsetOutOfRange(block.id, op.offset, length);
      if (!Array.isArray(op.inlines) || !op.inlines.every(isInline)) return invalidOp("insert_inline needs a list of inlines.", "Use { text, marks? } runs and { type, attrs? } atoms.");
      const inlines = normalizeContent(op.inlines);
      replaceContent(view, block.id, op.offset, op.offset, inlines);
      touched.blocks.add(block.id);
      applied = ({ op: { type: "insert_inline", blockId: block.id, offset: op.offset, inlines } });
      break;
    }
    case "remove_inline": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = lengthOf(view, block);
      if (!isOffset(op.offset, length)) return offsetOutOfRange(block.id, op.offset, length);
      if (!isOffset(op.length, length - op.offset)) return offsetOutOfRange(block.id, op.offset + (op.length as number), length);
      const removed = normalizeContent(contentBetween(view, block, op.offset, op.offset + op.length));
      replaceContent(view, block.id, op.offset, op.offset + op.length, []);
      touched.blocks.add(block.id);
      applied = ({ op: { type: "remove_inline", blockId: block.id, offset: op.offset, length: op.length, removed } });
      break;
    }
    case "add_mark": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = lengthOf(view, block);
      if (!isOffset(op.from, length)) return offsetOutOfRange(block.id, op.from, length);
      if (!isOffset(op.to, length) || op.to < op.from) return offsetOutOfRange(block.id, op.to, length);
      if (!isMark(op.mark)) return invalidOp("add_mark needs a mark { type, attrs? }.", "Pass mark: { type: \"bold\" }.");
      const mark = op.mark;
      const conflicts = conflictsWith(schema, mark.type);
      const overlaps = schema.marks.get(mark.type)?.allowsOverlap === true;
      const previous = markSpansBetween(view, block, op.from, op.to, (m) => m.type === mark.type || conflicts.has(m.type));
      // A run that already has this mark (same type and attrs) keeps it, with its extra.
      changeMarks(view, block, op.from, op.to, (marks) => {
        const same = marks.find((m) => m.type === mark.type && attrsEqual(m.attrs, mark.attrs));
        return [...marks.filter((m) => !conflicts.has(m.type) && m !== same && (m.type !== mark.type || (overlaps && !attrsEqual(m.attrs, mark.attrs)))), same ?? mark];
      });
      touched.blocks.add(block.id);
      applied = ({ op: { type: "add_mark", blockId: block.id, from: op.from, to: op.to, mark, previous } });
      break;
    }
    case "remove_mark": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = lengthOf(view, block);
      if (!isOffset(op.from, length)) return offsetOutOfRange(block.id, op.from, length);
      if (!isOffset(op.to, length) || op.to < op.from) return offsetOutOfRange(block.id, op.to, length);
      if (typeof op.markType !== "string") return invalidOp("remove_mark needs markType.", "Pass markType: \"bold\".");
      const target: Mark = op.attrs === undefined ? { type: op.markType } : { type: op.markType, attrs: op.attrs };
      // By type and attrs: a mark's extra (fields this client doesn't know) doesn't stop it matching.
      const matches = (m: Mark) => m.type === op.markType && (op.attrs === undefined || attrsEqual(m.attrs, target.attrs));
      const removed = markSpansBetween(view, block, op.from, op.to, matches);
      changeMarks(view, block, op.from, op.to, (marks) => marks.filter((m) => !matches(m)));
      touched.blocks.add(block.id);
      const filled: Operation = { type: "remove_mark", blockId: block.id, from: op.from, to: op.to, markType: op.markType, ...(op.attrs !== undefined ? { attrs: op.attrs } : {}), removed };
      applied = ({ op: filled });
      break;
    }
    case "insert_block": {
      const parentId = op.parentId ?? null;
      if (parentId !== null) {
        const parent = peekBlock(view, parentId);
        if (!parent) return blockNotFound(parentId);
        if (!parent.children) return invalidOp(`Block "${parentId}" cannot hold child blocks.`, "Insert into a container block or the top level (parentId: null).", { blockId: parentId });
      }
      const siblings = peekSiblings(view, parentId);
      if (!isOffset(op.index, siblings.length)) return invalidOp(`Index ${String(op.index)} is outside the parent (${siblings.length} children).`, `Use an index from 0 to ${siblings.length}.`);
      if (isObject(op.block) && depthOf(view, parentId) + treeHeight(op.block) > MAX_BLOCK_DEPTH) return tooDeep();
      const tree = canonicalTree(op.block, view, new Set());
      if (!tree.ok) return tree;
      const block = tree.value;
      editableChildren(view, parentId).splice(op.index, 0, block);
      addToIndex(view, block, parentId, op.index);
      touched.trees.add(block.id);
      touched.parents.add(parentId);
      applied = ({ op: { type: "insert_block", parentId, index: op.index, block } });
      break;
    }
    case "remove_block": {
      const block = typeof op.blockId === "string" ? peekBlock(view, op.blockId) : undefined;
      if (!block) return blockNotFound(op.blockId);
      const place = placeOf(view, block.id)!;
      const before = previousTextBlock(view, block.id);
      const after = before ? undefined : peekNextTextBlock(view, block.id);
      const relocation: Point | null = before ? { blockId: before.id, offset: lengthOf(view, before) } : after ? { blockId: after.id, offset: 0 } : null;
      editableChildren(view, place.parentId).splice(place.index, 1);
      const removedIds = removeFromIndex(view, block);
      touched.parents.add(place.parentId);
      applied = ({ op: { type: "remove_block", blockId: block.id, removed: { parentId: place.parentId, index: place.index, block } }, removedIds, relocation });
      break;
    }
    case "move_block": {
      const block = typeof op.blockId === "string" ? peekBlock(view, op.blockId) : undefined;
      if (!block) return blockNotFound(op.blockId);
      const parentId = op.parentId ?? null;
      if (parentId !== null) {
        const parent = peekBlock(view, parentId);
        if (!parent) return blockNotFound(parentId);
        if (!parent.children) return invalidOp(`Block "${parentId}" cannot hold child blocks.`, "Move into a container block or the top level (parentId: null).", { blockId: parentId });
        if (isWithin(view, parentId, block.id)) return invalidOp(`Cannot move block "${block.id}" into itself or its own descendant.`, "Pick a parent outside the moved block.", { blockId: block.id, parentId });
      }
      if (depthOf(view, parentId) + treeHeight(block) > MAX_BLOCK_DEPTH) return tooDeep();
      const from = placeOf(view, block.id)!;
      const targetLength = peekSiblings(view, parentId).length - (from.parentId === parentId ? 1 : 0);
      if (!isOffset(op.index, targetLength)) return invalidOp(`Index ${String(op.index)} is outside the target parent (${targetLength} children once the block is taken out).`, `Use an index from 0 to ${targetLength}.`);
      editableChildren(view, from.parentId).splice(from.index, 1);
      editableChildren(view, parentId).splice(op.index, 0, block);
      setParent(view, block.id, parentId, op.index);
      touched.parents.add(from.parentId);
      touched.parents.add(parentId);
      applied = ({ op: { type: "move_block", blockId: block.id, parentId, index: op.index, from } });
      break;
    }
    case "set_block": {
      const block = typeof op.blockId === "string" ? peekBlock(view, op.blockId) : undefined;
      if (!block) return blockNotFound(op.blockId);
      if (op.blockType !== undefined && typeof op.blockType !== "string") return invalidOp("set_block blockType must be a string.", "Pass a block type from the schema.");
      if (op.attrs !== undefined && !isObject(op.attrs)) return invalidOp("set_block attrs must be an object.", "Pass attrs as a JSON object (it replaces all attrs).");
      if (op.suggestion !== undefined && op.suggestion !== null && !isObject(op.suggestion)) return invalidOp("set_block suggestion must be an object or null.", "Pass a block suggestion { kind, suggestion, author }, or null to clear it.");
      const previous = { blockType: block.type, ...(block.attrs !== undefined ? { attrs: block.attrs } : {}), ...(block.suggestion !== undefined ? { suggestion: block.suggestion } : {}) };
      const type = op.blockType ?? block.type;
      const attrs = op.attrs !== undefined ? op.attrs : block.attrs;
      const changed = setAttrs(block, type, attrs);
      replaceBlock(view, op.suggestion !== undefined ? withSuggestion(changed, op.suggestion) : changed);
      touched.blocks.add(block.id);
      if (type !== block.type) {
        touched.parents.add(placeOf(view, block.id)!.parentId);
        if (block.children) touched.parents.add(block.id);
      }
      const filled: Operation = {
        type: "set_block",
        blockId: block.id,
        ...(op.blockType !== undefined ? { blockType: op.blockType } : {}),
        ...(op.attrs !== undefined ? { attrs: op.attrs } : {}),
        ...(op.suggestion !== undefined ? { suggestion: op.suggestion } : {}),
        previous,
      };
      applied = ({ op: filled });
      break;
    }
    case "split_block": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = lengthOf(view, block);
      if (!isOffset(op.offset, length)) return offsetOutOfRange(block.id, op.offset, length);
      if (!isValidBlockId(op.newBlockId)) return invalidOp(`New block id ${JSON.stringify(op.newBlockId)} is not valid.`, 'Use a non-empty string that does not start with "$" (see createBlockId).');
      if (entryOf(view, op.newBlockId)) return fail("duplicate_block_id", `Block id "${op.newBlockId}" is already in use.`, "Generate a new id with createBlockId.", { blockId: op.newBlockId });
      if (op.newBlockType !== undefined && typeof op.newBlockType !== "string") return invalidOp("split_block newBlockType must be a string.", "Pass a text block type from the schema.");
      if (op.newBlockAttrs !== undefined && !isObject(op.newBlockAttrs)) return invalidOp("split_block newBlockAttrs must be an object.", "Pass attrs as a JSON object.");
      if (op.newBlockExtra !== undefined && !isObject(op.newBlockExtra)) return invalidOp("split_block newBlockExtra must be an object.", "Pass extra as a JSON object, or leave it out.");
      const type = op.newBlockType ?? block.type;
      const attrs = op.newBlockAttrs !== undefined ? op.newBlockAttrs : type === block.type ? block.attrs : undefined;
      const place = placeOf(view, block.id)!;
      const extra = op.newBlockExtra !== undefined && Object.keys(op.newBlockExtra).length > 0 ? { extra: op.newBlockExtra } : {};
      const newBlock = setAttrs({ id: op.newBlockId, type, content: cutContent(view, block.id, op.offset), ...extra }, type, attrs);
      editableChildren(view, place.parentId).splice(place.index + 1, 0, newBlock);
      addToIndex(view, newBlock, place.parentId, place.index + 1);
      touched.blocks.add(newBlock.id);
      touched.parents.add(place.parentId);
      const filled: Operation = {
        type: "split_block",
        blockId: block.id,
        offset: op.offset,
        newBlockId: op.newBlockId,
        ...(op.newBlockType !== undefined ? { newBlockType: op.newBlockType } : {}),
        ...(op.newBlockAttrs !== undefined ? { newBlockAttrs: op.newBlockAttrs } : {}),
        ...(op.newBlockExtra !== undefined ? { newBlockExtra: op.newBlockExtra } : {}),
      };
      applied = ({ op: filled, insertedAt: { parentId: place.parentId, index: place.index + 1 } });
      break;
    }
    case "merge_block": {
      const foundFrom = textBlock(view, op.blockId);
      if (!foundFrom.ok) return foundFrom;
      const foundInto = textBlock(view, op.intoBlockId);
      if (!foundInto.ok) return foundInto;
      const block = foundFrom.value;
      const into = foundInto.value;
      if (block.id === into.id) return invalidOp(`Cannot merge block "${block.id}" into itself.`, "Pass two different text blocks.");
      const joinOffset = lengthOf(view, into);
      const place = placeOf(view, block.id)!;
      const emptyBetween = emptyLinesBetween(view, into.id, block);
      joinContent(view, into.id, block);
      editableChildren(view, place.parentId).splice(place.index, 1);
      const removedIds = removeFromIndex(view, block);
      touched.blocks.add(into.id);
      touched.parents.add(place.parentId);
      const removed = { parentId: place.parentId, index: place.index, blockType: block.type, ...(block.attrs !== undefined ? { attrs: block.attrs } : {}), ...(block.extra !== undefined ? { extra: block.extra } : {}), ...(block.suggestion !== undefined ? { suggestion: block.suggestion } : {}) };
      applied = ({ op: { type: "merge_block", blockId: block.id, intoBlockId: into.id, joinOffset, removed }, removedIds, ...(emptyBetween !== null ? { emptyBetween } : {}) });
      break;
    }
    default:
      return invalidOp(`Unknown operation type "${String((op as { type?: unknown }).type)}".`, "Use one of the Operation types in operation.ts.");
  }
  run.applied.push(applied);
  return ok(applied);
}

/**
 * Applies one operation and returns the new doc and the operation with its "filled in by apply" fields set.
 * Only checks structure (ids, offsets, shapes); `applyTransaction` also checks the schema.
 * The schema is used for mark conflicts (`excludes`, `allowsOverlap`).
 */
export function applyOperation(doc: Doc, op: Operation, schema: Schema): Result<{ readonly doc: Doc; readonly operation: Operation }> {
  const run = startRun(doc, schema);
  const result = runOperation(run, op);
  if (!result.ok) return result;
  commitRun(run);
  return ok({ doc: run.view.doc, operation: result.value.op });
}

/** How many empty lines are between a block and a later one; null when there is text between them, or very many lines. */
function emptyLinesBetween(view: DocView, id: BlockId, later: Block): number | null {
  let next = peekNextTextBlock(view, id);
  for (let count = 0; count < 100 && next; count++) {
    if (next.id === later.id) return count;
    if (next.content!.length > 0) return null;
    next = peekNextTextBlock(view, next.id);
  }
  return null;
}

function notFilled(field: string, type: string) {
  return fail("operation_not_filled_in", `This ${type} has no "${field}", so it cannot be inverted.`, "Invert the operation returned by applying it (applyOperation, applyTransaction or EditorController.apply).");
}

/**
 * The operations that undo `op`, in the order to apply them. Needs the filled-in form
 * (as returned by applying it). The result does not need the document.
 */
export function invertOperation(op: Operation): Result<readonly Operation[]> {
  switch (op.type) {
    case "insert_inline": {
      let length = 0;
      for (const inline of op.inlines) length += isTextRun(inline) ? inline.text.length : 1;
      return ok([{ type: "remove_inline", blockId: op.blockId, offset: op.offset, length, removed: op.inlines }]);
    }
    case "remove_inline":
      if (!op.removed) return notFilled("removed", op.type);
      return ok([{ type: "insert_inline", blockId: op.blockId, offset: op.offset, inlines: op.removed }]);
    case "add_mark": {
      if (!op.previous) return notFilled("previous", op.type);
      const restore = op.previous.map((span: MarkSpan): Operation => ({ type: "add_mark", blockId: op.blockId, from: span.from, to: span.to, mark: span.mark }));
      return ok([{ type: "remove_mark", blockId: op.blockId, from: op.from, to: op.to, markType: op.mark.type }, ...restore]);
    }
    case "remove_mark":
      if (!op.removed) return notFilled("removed", op.type);
      return ok(op.removed.map((span): Operation => ({ type: "add_mark", blockId: op.blockId, from: span.from, to: span.to, mark: span.mark })));
    case "insert_block":
      return ok([{ type: "remove_block", blockId: op.block.id, removed: { parentId: op.parentId, index: op.index, block: op.block } }]);
    case "remove_block":
      if (!op.removed) return notFilled("removed", op.type);
      return ok([{ type: "insert_block", parentId: op.removed.parentId, index: op.removed.index, block: op.removed.block }]);
    case "move_block":
      if (!op.from) return notFilled("from", op.type);
      return ok([{ type: "move_block", blockId: op.blockId, parentId: op.from.parentId, index: op.from.index, from: { parentId: op.parentId, index: op.index } }]);
    case "set_block": {
      if (!op.previous) return notFilled("previous", op.type);
      const suggestionAfter = op.suggestion !== undefined ? op.suggestion : op.previous.suggestion;
      const after = { blockType: op.blockType ?? op.previous.blockType, ...(op.attrs ?? op.previous.attrs ? { attrs: op.attrs ?? op.previous.attrs } : {}), ...(suggestionAfter ? { suggestion: suggestionAfter } : {}) };
      // Only an op that set the suggestion puts the old one back, so undoing a type change leaves a marker added since alone.
      const suggestion = op.suggestion !== undefined ? { suggestion: op.previous.suggestion ?? null } : {};
      // An op that only set the suggestion is undone the same way, leaving type and attrs as they are by then.
      const typeAndAttrs = op.blockType !== undefined || op.attrs !== undefined ? { blockType: op.previous.blockType, attrs: op.previous.attrs ?? {} } : {};
      return ok([{ type: "set_block", blockId: op.blockId, ...typeAndAttrs, ...suggestion, previous: after }]);
    }
    case "split_block":
      return ok([{ type: "merge_block", blockId: op.newBlockId, intoBlockId: op.blockId, joinOffset: op.offset }]);
    case "merge_block": {
      if (op.joinOffset === undefined) return notFilled("joinOffset", op.type);
      if (!op.removed) return notFilled("removed", op.type);
      return ok([
        { type: "split_block", blockId: op.intoBlockId, offset: op.joinOffset, newBlockId: op.blockId, newBlockType: op.removed.blockType, newBlockAttrs: op.removed.attrs ?? {}, ...(op.removed.extra !== undefined ? { newBlockExtra: op.removed.extra } : {}) },
        { type: "move_block", blockId: op.blockId, parentId: op.removed.parentId, index: op.removed.index },
        ...(op.removed.suggestion !== undefined ? [{ type: "set_block" as const, blockId: op.blockId, suggestion: op.removed.suggestion }] : []),
      ]);
    }
  }
}

/** Inverts a list of filled-in operations: the undo of all of them, in order. */
export function invertOperations(ops: readonly Operation[]): Result<readonly Operation[]> {
  const out: Operation[] = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const inverse = invertOperation(ops[i]!);
    if (!inverse.ok) return inverse;
    out.push(...inverse.value);
  }
  return ok(out);
}
