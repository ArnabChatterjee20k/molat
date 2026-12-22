import type { Schema } from "./create-schema.ts";
import { addToIndex, blockOf, commitView, depthOf, entryOf, MAX_BLOCK_DEPTH, treeHeight, isWithin, nextTextBlock, placeOf, previousTextBlock, removeFromIndex, replaceBlock, replaceChildren, setParent, siblingsOf, viewOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { contentLength, insertContent, mapMarks, markSpans, normalizeContent, removeContent, sliceContent } from "./inline.ts";
import { isTextRun } from "./model.ts";
import type { Attrs, Block, BlockId, BlockSuggestion, Doc, Inline, InlineAtom, Mark, Point } from "./model.ts";
import type { BlockPlace, MarkSpan, Operation, Result } from "./operation.ts";
import { attrsEqual, MAX_NESTING, nestingProblem } from "./json.ts";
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
  const block = typeof id === "string" ? blockOf(view, id) : undefined;
  if (!block) return blockNotFound(id);
  if (!block.content) return notText(block.id);
  return ok(block);
}

function withContent(block: Block, content: readonly Inline[]): Block {
  return { ...block, content };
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
      const length = contentLength(block.content!);
      if (!isOffset(op.offset, length)) return offsetOutOfRange(block.id, op.offset, length);
      if (!Array.isArray(op.inlines) || !op.inlines.every(isInline)) return invalidOp("insert_inline needs a list of inlines.", "Use { text, marks? } runs and { type, attrs? } atoms.");
      replaceBlock(view, withContent(block, insertContent(block.content!, op.offset, op.inlines)));
      touched.blocks.add(block.id);
      applied = ({ op: { type: "insert_inline", blockId: block.id, offset: op.offset, inlines: normalizeContent(op.inlines) } });
      break;
    }
    case "remove_inline": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = contentLength(block.content!);
      if (!isOffset(op.offset, length)) return offsetOutOfRange(block.id, op.offset, length);
      if (!isOffset(op.length, length - op.offset)) return offsetOutOfRange(block.id, op.offset + (op.length as number), length);
      const removed = normalizeContent(sliceContent(block.content!, op.offset, op.offset + op.length));
      replaceBlock(view, withContent(block, removeContent(block.content!, op.offset, op.offset + op.length)));
      touched.blocks.add(block.id);
      applied = ({ op: { type: "remove_inline", blockId: block.id, offset: op.offset, length: op.length, removed } });
      break;
    }
    case "add_mark": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = contentLength(block.content!);
      if (!isOffset(op.from, length)) return offsetOutOfRange(block.id, op.from, length);
      if (!isOffset(op.to, length) || op.to < op.from) return offsetOutOfRange(block.id, op.to, length);
      if (!isMark(op.mark)) return invalidOp("add_mark needs a mark { type, attrs? }.", "Pass mark: { type: \"bold\" }.");
      const mark = op.mark;
      const conflicts = conflictsWith(schema, mark.type);
      const overlaps = schema.marks.get(mark.type)?.allowsOverlap === true;
      const previous = markSpans(block.content!, op.from, op.to, (m) => m.type === mark.type || conflicts.has(m.type));
      // A run that already has this mark (same type and attrs) keeps it, with its extra.
      const content = mapMarks(block.content!, op.from, op.to, (marks) => {
        const same = marks.find((m) => m.type === mark.type && attrsEqual(m.attrs, mark.attrs));
        return [...marks.filter((m) => !conflicts.has(m.type) && m !== same && (m.type !== mark.type || (overlaps && !attrsEqual(m.attrs, mark.attrs)))), same ?? mark];
      });
      replaceBlock(view, withContent(block, content));
      touched.blocks.add(block.id);
      applied = ({ op: { type: "add_mark", blockId: block.id, from: op.from, to: op.to, mark, previous } });
      break;
    }
    case "remove_mark": {
      const found = textBlock(view, op.blockId);
      if (!found.ok) return found;
      const block = found.value;
      const length = contentLength(block.content!);
      if (!isOffset(op.from, length)) return offsetOutOfRange(block.id, op.from, length);
      if (!isOffset(op.to, length) || op.to < op.from) return offsetOutOfRange(block.id, op.to, length);
      if (typeof op.markType !== "string") return invalidOp("remove_mark needs markType.", "Pass markType: \"bold\".");
      const target: Mark = op.attrs === undefined ? { type: op.markType } : { type: op.markType, attrs: op.attrs };
      // By type and attrs: a mark's extra (fields this client doesn't know) doesn't stop it matching.
      const matches = (m: Mark) => m.type === op.markType && (op.attrs === undefined || attrsEqual(m.attrs, target.attrs));
      const removed = markSpans(block.content!, op.from, op.to, matches);
      replaceBlock(view, withContent(block, mapMarks(block.content!, op.from, op.to, (marks) => marks.filter((m) => !matches(m)))));
      touched.blocks.add(block.id);
      const filled: Operation = { type: "remove_mark", blockId: block.id, from: op.from, to: op.to, markType: op.markType, ...(op.attrs !== undefined ? { attrs: op.attrs } : {}), removed };
      applied = ({ op: filled });
      break;
    }
    case "insert_block": {
      const parentId = op.parentId ?? null;
      if (parentId !== null) {
        const parent = blockOf(view, parentId);
        if (!parent) return blockNotFound(parentId);
        if (!parent.children) return invalidOp(`Block "${parentId}" cannot hold child blocks.`, "Insert into a container block or the top level (parentId: null).", { blockId: parentId });
      }
      const siblings = siblingsOf(view, parentId);
      if (!isOffset(op.index, siblings.length)) return invalidOp(`Index ${String(op.index)} is outside the parent (${siblings.length} children).`, `Use an index from 0 to ${siblings.length}.`);
      if (isObject(op.block) && depthOf(view, parentId) + treeHeight(op.block) > MAX_BLOCK_DEPTH) return tooDeep();
      const tree = canonicalTree(op.block, view, new Set());
      if (!tree.ok) return tree;
      const block = tree.value;
      const children = siblings.slice();
      children.splice(op.index, 0, block);
      replaceChildren(view, parentId, children);
      addToIndex(view, block, parentId, op.index);
      touched.trees.add(block.id);
      touched.parents.add(parentId);
      applied = ({ op: { type: "insert_block", parentId, index: op.index, block } });
      break;
    }
    case "remove_block": {
      const block = typeof op.blockId === "string" ? blockOf(view, op.blockId) : undefined;
      if (!block) return blockNotFound(op.blockId);
      const place = placeOf(view, block.id)!;
      const before = previousTextBlock(view, block.id);
      const after = before ? undefined : nextTextBlock(view, block.id);
      const relocation: Point | null = before ? { blockId: before.id, offset: contentLength(before.content!) } : after ? { blockId: after.id, offset: 0 } : null;
      const children = siblingsOf(view, place.parentId).slice();
      children.splice(place.index, 1);
      replaceChildren(view, place.parentId, children);
      const removedIds = removeFromIndex(view, block);
      touched.parents.add(place.parentId);
      applied = ({ op: { type: "remove_block", blockId: block.id, removed: { parentId: place.parentId, index: place.index, block } }, removedIds, relocation });
      break;
    }
    case "move_block": {
      const block = typeof op.blockId === "string" ? blockOf(view, op.blockId) : undefined;
      if (!block) return blockNotFound(op.blockId);
      const parentId = op.parentId ?? null;
      if (parentId !== null) {
        const parent = blockOf(view, parentId);
        if (!parent) return blockNotFound(parentId);
        if (!parent.children) return invalidOp(`Block "${parentId}" cannot hold child blocks.`, "Move into a container block or the top level (parentId: null).", { blockId: parentId });
        if (isWithin(view, parentId, block.id)) return invalidOp(`Cannot move block "${block.id}" into itself or its own descendant.`, "Pick a parent outside the moved block.", { blockId: block.id, parentId });
      }
      if (depthOf(view, parentId) + treeHeight(block) > MAX_BLOCK_DEPTH) return tooDeep();
      const from = placeOf(view, block.id)!;
      const targetLength = siblingsOf(view, parentId).length - (from.parentId === parentId ? 1 : 0);
      if (!isOffset(op.index, targetLength)) return invalidOp(`Index ${String(op.index)} is outside the target parent (${targetLength} children once the block is taken out).`, `Use an index from 0 to ${targetLength}.`);
      const source = siblingsOf(view, from.parentId).slice();
      source.splice(from.index, 1);
      replaceChildren(view, from.parentId, source);
      const target = siblingsOf(view, parentId).slice();
      target.splice(op.index, 0, block);
      replaceChildren(view, parentId, target);
      setParent(view, block.id, parentId, op.index);
      touched.parents.add(from.parentId);
      touched.parents.add(parentId);
      applied = ({ op: { type: "move_block", blockId: block.id, parentId, index: op.index, from } });
      break;
    }
    case "set_block": {
      const block = typeof op.blockId === "string" ? blockOf(view, op.blockId) : undefined;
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
      const length = contentLength(block.content!);
      if (!isOffset(op.offset, length)) return offsetOutOfRange(block.id, op.offset, length);
      if (!isValidBlockId(op.newBlockId)) return invalidOp(`New block id ${JSON.stringify(op.newBlockId)} is not valid.`, 'Use a non-empty string that does not start with "$" (see createBlockId).');
      if (entryOf(view, op.newBlockId)) return fail("duplicate_block_id", `Block id "${op.newBlockId}" is already in use.`, "Generate a new id with createBlockId.", { blockId: op.newBlockId });
      if (op.newBlockType !== undefined && typeof op.newBlockType !== "string") return invalidOp("split_block newBlockType must be a string.", "Pass a text block type from the schema.");
      if (op.newBlockAttrs !== undefined && !isObject(op.newBlockAttrs)) return invalidOp("split_block newBlockAttrs must be an object.", "Pass attrs as a JSON object.");
      if (op.newBlockExtra !== undefined && !isObject(op.newBlockExtra)) return invalidOp("split_block newBlockExtra must be an object.", "Pass extra as a JSON object, or leave it out.");
      const type = op.newBlockType ?? block.type;
      const attrs = op.newBlockAttrs !== undefined ? op.newBlockAttrs : type === block.type ? block.attrs : undefined;
      const place = placeOf(view, block.id)!;
      replaceBlock(view, withContent(block, normalizeContent(sliceContent(block.content!, 0, op.offset))));
      const extra = op.newBlockExtra !== undefined && Object.keys(op.newBlockExtra).length > 0 ? { extra: op.newBlockExtra } : {};
      const newBlock = setAttrs({ id: op.newBlockId, type, content: normalizeContent(sliceContent(block.content!, op.offset, length)), ...extra }, type, attrs);
      const siblings = siblingsOf(view, place.parentId).slice();
      siblings.splice(place.index + 1, 0, newBlock);
      replaceChildren(view, place.parentId, siblings);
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
      const joinOffset = contentLength(into.content!);
      const place = placeOf(view, block.id)!;
      replaceBlock(view, withContent(into, normalizeContent([...into.content!, ...block.content!])));
      const siblings = siblingsOf(view, place.parentId).slice();
      siblings.splice(place.index, 1);
      replaceChildren(view, place.parentId, siblings);
      const removedIds = removeFromIndex(view, block);
      touched.blocks.add(into.id);
      touched.parents.add(place.parentId);
      const removed = { parentId: place.parentId, index: place.index, blockType: block.type, ...(block.attrs !== undefined ? { attrs: block.attrs } : {}), ...(block.extra !== undefined ? { extra: block.extra } : {}), ...(block.suggestion !== undefined ? { suggestion: block.suggestion } : {}) };
      applied = ({ op: { type: "merge_block", blockId: block.id, intoBlockId: into.id, joinOffset, removed }, removedIds });
      break;
    }
    default:
      return invalidOp(`Unknown operation type "${String((op as { type?: unknown }).type)}".`, "Use one of the Operation types in operation.ts.");
  }
  run.applied.push(applied);
  return ok(applied);
}

/**
 * Takes inline atoms out of a block, or puts text in their place. The operations are the same as
 * removing and inserting one by one, last atom first, but the block is rebuilt once: one by one,
 * each operation goes through all of a long block. `textFor`: null keeps the atom, "" removes it.
 */
export function replaceAtoms(run: OperationRun, block: Block, textFor: (atom: InlineAtom) => string | null): readonly AppliedOperation[] {
  const content: Inline[] = [];
  const replaced: { offset: number; atom: InlineAtom; text: string }[] = [];
  let offset = 0;
  for (const inline of block.content ?? []) {
    const text = isTextRun(inline) ? null : textFor(inline);
    if (text === null) content.push(inline);
    else {
      replaced.push({ offset, atom: inline as InlineAtom, text });
      content.push({ text });
    }
    offset += isTextRun(inline) ? inline.text.length : 1;
  }
  if (replaced.length === 0) return [];
  replaceBlock(run.view, withContent(block, normalizeContent(content)));
  run.touched.blocks.add(block.id);
  const applied: AppliedOperation[] = [];
  for (const { offset, atom, text } of replaced.reverse()) {
    applied.push({ op: { type: "remove_inline", blockId: block.id, offset, length: 1, removed: [atom] } });
    if (text) applied.push({ op: { type: "insert_inline", blockId: block.id, offset, inlines: [{ text }] } });
  }
  for (const one of applied) run.applied.push(one);
  return applied;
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
