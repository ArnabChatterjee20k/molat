// Agent operations: read, search and version-checked edits with dry run, on plain JSON requests.
// Requests come from agents over MCP, REST or in-process, so every field is checked before use.
import { blockHash, topLevelHash } from "./block-hash.ts";
import type { DocView } from "./doc-index.ts";
import { createBlockId } from "./block-id.ts";
import { runCommand } from "./commands.ts";
import { findBlock, findPlace, peekBlock, peekSiblings, viewOf } from "./doc-index.ts";
import { foldCase, textMatcher } from "./find-text.ts";
import { holdsOnlyFormerPlaces, withoutFormerPlaces } from "./former-place.ts";
import { contentLength, contentText, inlineAt } from "./inline.ts";
import { isPlainObject, MAX_NESTING, nestingProblem } from "./json.ts";
import type { Actor, Attrs, Block, BlockId, BlockSuggestion, Doc, Inline, JsonValue, Mark } from "./model.ts";
import { ROOT_KEY } from "./operation.ts";
import type { Operation, Result, Transaction } from "./operation.ts";
import { fail, ok } from "./result.ts";
import { checkOffsets, checkOffsetsIn, runOperation, startRun } from "./apply-operation.ts";
import { quotedId } from "./quoted-id.ts";
import { COMMENT_MARK, isReviewId, isSuggestionMark, MAX_REVIEW_ID_LENGTH, pendingSuggestion, withoutSuggestionMarks } from "./review.ts";
import { addEdit, applyTransaction, checkExpectedBlocks, finishDraft, startDraft } from "./state.ts";
import type { AppliedTransaction, EditorState } from "./state.ts";
import { createSuggestionMode, suggestionUnsupported } from "./suggest.ts";
import { isInsidePair, wellFormed } from "./well-formed.ts";

/** Caps on one agent request. Larger requests fail with `too_large` before any work is done. */
export const agentLimits = {
  /** Blocks one read returns, and block ids one read may name. */
  readBlocks: 500,
  /** Characters in a search query. */
  searchQuery: 1000,
  /** Hits one search returns. */
  searchHits: 500,
  /** Blocks one insert may add, counting every nested block. */
  insertBlocks: 5000,
  /** Operations in one patch. */
  patchOps: 1000,
  /** Entries in `expectedBlocks`. */
  expectedBlocks: 1000,
} as const;

/** One block as an agent reads it: where it sits, its hash for `expectedBlocks`, and its own fields. */
export interface AgentBlock {
  readonly id: BlockId;
  readonly type: string;
  readonly parentId: BlockId | null;
  /** Its place among its siblings. The empty blocks that keep the former place of a block suggested to move aren't read or counted. */
  readonly index: number;
  /** Pass this in `expectedBlocks` to edit the block, or to insert by index into it. */
  readonly hash: string;
  readonly attrs?: Attrs;
  readonly content?: readonly Inline[];
  /** Text blocks: the plain text, with U+FFFC for each inline atom, so offsets match `content` (in UTF-16 units). */
  readonly text?: string;
  /** Container blocks: the ids of the children, in order. */
  readonly children?: readonly BlockId[];
  readonly extra?: { readonly [key: string]: JsonValue };
  /**
   * A pending suggested change to the block's structure (`kind`, `suggestion` id, `author`): an
   * inserted block, a split off `from`, a join into the text block before, a removal, a move to
   * here, or a type change from `previous`. Accepting or rejecting it is what keeps, joins, splits, removes or
   * restores the block.
   */
  readonly suggestion?: BlockSuggestion;
}

/** What to read: some blocks by id, or a page of blocks in document order. */
export interface AgentRead {
  readonly blockIds?: readonly BlockId[];
  /** Start after this block, in document order (the `next` of the page before). */
  readonly after?: BlockId;
  /** Blocks per page; default and maximum `agentLimits.readBlocks`. */
  readonly limit?: number;
}

export interface AgentReadResult {
  readonly blocks: readonly AgentBlock[];
  /** Pass as `expectedBlocks["$root"]` to insert by index at the top level. */
  readonly rootHash: string;
  /** Paged reads: pass as `after` to read the next page. Absent on the last page. */
  readonly next?: BlockId;
  /** Reads by id: requested ids that are not in the document. */
  readonly missing?: readonly BlockId[];
}

export interface AgentSearch {
  /** Plain text to find (not a pattern). */
  readonly query: string;
  /** Default false: letters match in either case. */
  readonly caseSensitive?: boolean;
  /** Default 50, at most `agentLimits.searchHits`. */
  readonly limit?: number;
}

/** A match: [from, to) in a text block, in the same offsets as `Point`: UTF-16 units. */
export interface SearchHit {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
  /** The block's hash, so a hit can be replaced without reading the block again. */
  readonly hash: string;
  /** The match with up to 40 units of text on each side. */
  readonly snippet: string;
}

export interface AgentSearchResult {
  readonly hits: readonly SearchHit[];
  /** True when there are more hits than `limit`. */
  readonly truncated: boolean;
}

/** A block to insert. Leave out `id` (here or in any child) to get a fresh one; fresh ids differ between a dry run and the real edit, so pass ids to keep them. */
export interface BlockInput {
  readonly id?: BlockId;
  readonly type: string;
  readonly attrs?: Attrs;
  readonly content?: readonly Inline[];
  readonly children?: readonly BlockInput[];
  readonly extra?: { readonly [key: string]: JsonValue };
}

/** Where to insert: next to an existing block, or at an index of a parent (`null` = top level). */
export type InsertPlace = { readonly after: BlockId } | { readonly before: BlockId } | { readonly parentId: BlockId | null; readonly index: number };

interface EditBase {
  /**
   * Hashes from `read` or `search` of every block the edit addresses by id, and of the parent
   * ("$root" for the top level) of every index it gives. Blocks the same edit creates are exempt.
   */
  readonly expectedBlocks: Readonly<Record<string, string>>;
  /** Check and compute the edit without changing the document. */
  readonly dryRun?: boolean;
}

interface SuggestableEdit extends EditBase {
  /**
   * Make the edit a suggestion by the agent, which someone accepts or rejects, as an editor in suggestion mode does.
   * Text and blocks suggested for removal stay in place until then, so the later ops of a patch still count them.
   * Formatting can't be suggested (`suggestion_unsupported`).
   */
  readonly suggest?: boolean;
}

/** An edit an agent asks for. */
export type AgentEdit =
  | (SuggestableEdit & { readonly kind: "insert"; readonly at: InsertPlace; readonly blocks: readonly BlockInput[] })
  | (SuggestableEdit & {
      /** Replaces [from, to) of one text block (default: all of it) with `text` or `content`. `text` takes the marks of the first replaced unit, except `insertion` and `deletion`. */
      readonly kind: "replace"; readonly blockId: BlockId; readonly from?: number; readonly to?: number; readonly text?: string; readonly content?: readonly Inline[];
    })
  | (SuggestableEdit & { readonly kind: "patch"; readonly ops: readonly Operation[] })
  | (EditBase & {
      /** Anchors the comment thread `thread` on [from, to) of one text block (default: all of it). What the thread says is kept beside the document. Undo leaves the anchor. */
      readonly kind: "comment"; readonly blockId: BlockId; readonly from?: number; readonly to?: number; readonly thread: string;
    })
  | (EditBase & {
      /** Accepts or rejects pending suggestions (on text and on blocks) by id, in one step. Needs the hash of every block that changes. */
      readonly kind: "resolve"; readonly suggestions: readonly string[]; readonly accept: boolean;
    });

export interface AgentEditResult {
  /** The transaction as applied, with every op's "filled in by apply" fields set. */
  readonly transaction: Transaction;
  /** The state after the edit. For a dry run, a preview: the caller keeps its own state. */
  readonly state: EditorState;
  /** Blocks the edit changed or created, as they are after it (with their new hashes). */
  readonly blocks: readonly AgentBlock[];
  readonly rootHash: string;
  readonly dryRun: boolean;
  /** For an edit with `suggest`: the ids of the suggestions it made or added to. */
  readonly suggestions?: readonly string[];
}

function invalidRequest(message: string, fix: string, details?: Readonly<Record<string, unknown>>) {
  return fail("invalid_request", message, fix, details);
}

function tooLarge(field: string, max: number) {
  return fail("too_large", `"${field}" holds more than ${max} items.`, `Split the request so "${field}" holds at most ${max}.`, { field, max });
}

/** A value from input, for a message: numbers as they are, anything else by its type (never calls its toString). */
function shown(value: unknown): string {
  return typeof value === "number" ? String(value) : typeof value;
}

const QUOTED_ID_COUNT = 5;

/** The first few ids from input, quoted, then how many more there are. */
function quotedList(ids: readonly string[]): string {
  const shownIds = ids.slice(0, QUOTED_ID_COUNT).map(quotedId).join(", ");
  return ids.length > QUOTED_ID_COUNT ? `${shownIds} and ${ids.length - QUOTED_ID_COUNT} more` : shownIds;
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** The checks every request gets first: a plain object, nested no deeper than a document may be. */
function checkRequest(request: unknown, name: string): Result<Record<string, unknown>> {
  if (!isPlainObject(request)) return invalidRequest(`A ${name} request must be a JSON object.`, `Pass an object with the fields of ${name}.`);
  // Two levels more than a document: the request object and its list (blocks or ops) wrap the blocks.
  const problem = nestingProblem(request, MAX_NESTING + 2);
  if (problem === "too_deep") return fail("too_deep", `The request nests deeper than ${MAX_NESTING + 2} levels.`, "Send a flatter request: fewer nested blocks or simpler attrs.");
  if (problem === "hole") return invalidRequest("The request has a list with a hole (a missing item).", "Send lists with every item set, as JSON has.");
  return ok(request);
}

function viewOfBlock(block: Block, parentId: BlockId | null, index: number): AgentBlock {
  const suggestion = pendingSuggestion(block);
  return {
    id: block.id,
    type: block.type,
    parentId,
    index,
    hash: blockHash(block),
    ...(block.attrs !== undefined ? { attrs: block.attrs } : {}),
    ...(block.content !== undefined ? { content: block.content, text: contentText(block.content) } : {}),
    ...(block.children !== undefined ? { children: readable(block.children).map((child) => child.id) } : {}),
    ...(block.extra !== undefined ? { extra: block.extra } : {}),
    ...(suggestion !== undefined ? { suggestion: viewOfSuggestion(suggestion) } : {}),
  };
}

/** The documented fields of a block suggestion, and only those, whatever else a stored one carries. */
function viewOfSuggestion(suggestion: BlockSuggestion): BlockSuggestion {
  const { kind, suggestion: id, author, from, moved, previous } = suggestion;
  return { kind, suggestion: id, author, ...(from !== undefined ? { from } : {}), ...(moved !== undefined ? { moved } : {}), ...(previous !== undefined ? { previous } : {}) };
}

/** The blocks a read shows: all but those that only keep the former place of a block suggested to move. */
function readable(blocks: readonly Block[]): readonly Block[] {
  return blocks.some(holdsOnlyFormerPlaces) ? blocks.filter((block) => !holdsOnlyFormerPlaces(block)) : blocks;
}

/** A place as a read counts it (see `readable`). */
function readIndex(siblings: readonly Block[], index: number): number {
  let hidden = hiddenPlaces.get(siblings);
  if (!hidden) {
    hidden = siblings.flatMap((block, i) => (holdsOnlyFormerPlaces(block) ? [i] : []));
    hiddenPlaces.set(siblings, hidden);
  }
  return index - hidden.filter((at) => at < index).length;
}

/** The indexes a read leaves out, per list of siblings: a read by id asks for the same list many times. */
const hiddenPlaces = new WeakMap<readonly Block[], readonly number[]>();

/**
 * The ops with each index an agent gives, which counts the blocks it can read, as an index among all
 * the stored ones. Each op is run on a scratch copy, so later ops count what earlier ones made. From
 * the first op that can't apply, the ops stay as they are, and the plan reports it.
 */
function withStoredIndexes(state: EditorState, ops: readonly unknown[]): readonly unknown[] {
  if (withoutFormerPlaces(state.doc) === state.doc) return ops;
  const run = startRun(state.doc, state.schema);
  const out = [...ops];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!isPlainObject(op)) return out;
    if ((op.type === "insert_block" || op.type === "move_block") && Number.isInteger(op.index)) {
      const parent = typeof op.parentId === "string" ? findBlock(run.view.doc, op.parentId) : undefined;
      const siblings = (op.parentId === null || op.parentId === undefined ? run.view.doc.blocks : (parent?.children ?? []));
      out[i] = { ...op, index: storedIndex(siblings, op.index as number, op.type === "move_block" ? op.blockId : undefined) };
    }
    if (!runOperation(run, out[i] as Operation).ok) return out;
  }
  return out;
}

/** The index among all of `siblings` of the `index`-th one a read shows; past the last of those, the end. `without`: a block to leave out, as a move counts its new place without the block it moves. */
function storedIndex(siblings: readonly Block[], index: number, without?: unknown): number {
  let left = index;
  let stored = 0;
  for (const block of siblings) {
    if (block.id === without) continue;
    if (!holdsOnlyFormerPlaces(block)) {
      if (left === 0) return stored;
      left--;
    }
    stored++;
  }
  return stored + left;
}

/** One block as `readDoc` gives it, or undefined when the doc has no such block. */
export function agentBlockOf(doc: Doc, id: BlockId): AgentBlock | undefined {
  const block = findBlock(doc, id);
  const place = block && findPlace(doc, id);
  if (!block || !place) return undefined;
  const siblings = place.parentId === null ? doc.blocks : findBlock(doc, place.parentId)!.children!;
  return viewOfBlock(block, place.parentId, readIndex(siblings, place.index));
}

/**
 * Every block in document order (a parent before its children), with its place. Iterative. With `after`,
 * starts at the block that follows it, found by walking up from it, so the work before the first block
 * yielded is the nesting depth, not the number of blocks before it.
 */
function* blocksInOrder(doc: Doc, after?: BlockId): Generator<{ block: Block; parentId: BlockId | null; index: number }> {
  const stack: { blocks: readonly Block[]; parentId: BlockId | null; next: number; shown: number }[] = [{ blocks: doc.blocks, parentId: null, next: 0, shown: 0 }];
  if (after !== undefined) {
    const ancestors: { blocks: readonly Block[]; parentId: BlockId | null; next: number; shown: number }[] = [];
    const afterBlock = findBlock(doc, after);
    for (let place = findPlace(doc, after); place; place = place.parentId === null ? undefined : findPlace(doc, place.parentId)) {
      const siblings = place.parentId === null ? doc.blocks : findBlock(doc, place.parentId)!.children!;
      ancestors.push({ blocks: siblings, parentId: place.parentId, next: place.index + 1, shown: readIndex(siblings, place.index + 1) });
    }
    stack.length = 0;
    for (let i = ancestors.length - 1; i >= 0; i--) stack.push(ancestors[i]!);
    if (afterBlock?.children && afterBlock.children.length > 0) stack.push({ blocks: afterBlock.children, parentId: after, next: 0, shown: 0 });
  }
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.next >= top.blocks.length) {
      stack.pop();
      continue;
    }
    const block = top.blocks[top.next++]!;
    if (holdsOnlyFormerPlaces(block)) continue;
    yield { block, parentId: top.parentId, index: top.shown++ };
    if (block.children && block.children.length > 0) stack.push({ blocks: block.children, parentId: block.id, next: 0, shown: 0 });
  }
}

/** Reads blocks with their hashes: the ones named in `blockIds`, or a page in document order. */
export function readDoc(doc: Doc, request: AgentRead | Readonly<Record<string, unknown>> = {}): Result<AgentReadResult> {
  const checked = checkRequest(request, "read");
  if (!checked.ok) return checked;
  const { blockIds, after, limit } = checked.value;
  const max = agentLimits.readBlocks;
  if (blockIds !== undefined) {
    if (after !== undefined || limit !== undefined) return invalidRequest("Read either blockIds or a page (after, limit), not both.", "Leave out blockIds to page, or leave out after and limit.");
    if (!Array.isArray(blockIds)) return invalidRequest("blockIds must be a list of block ids.", "Pass blockIds as an array of strings.");
    if (blockIds.length > max) return tooLarge("blockIds", max);
    const blocks: AgentBlock[] = [];
    const missing: BlockId[] = [];
    for (let i = 0; i < blockIds.length; i++) {
      const id: unknown = blockIds[i];
      if (typeof id !== "string") return invalidRequest(`blockIds[${i}] is not a string.`, "Pass block ids as strings.", { index: i });
      const view = agentBlockOf(doc, id);
      if (view) blocks.push(view);
      else missing.push(id);
    }
    return ok({ blocks, rootHash: topLevelHash(doc), ...(missing.length > 0 ? { missing } : {}) });
  }
  if (after !== undefined && typeof after !== "string") return invalidRequest("after must be a block id.", "Pass the next value of the previous page.");
  if (limit !== undefined && !isIntegerIn(limit, 1, max)) return invalidRequest(`limit must be an integer from 1 to ${max}.`, `Pass a limit from 1 to ${max}, or leave it out.`, { max });
  if (after !== undefined && !findBlock(doc, after)) return fail("block_not_found", `No block with id ${quotedId(after)}.`, "Start again from the first page (leave out after).", { blockId: after });
  const pageSize = limit ?? max;
  const blocks: AgentBlock[] = [];
  let next: BlockId | undefined;
  for (const { block, parentId, index } of blocksInOrder(doc, after)) {
    if (blocks.length === pageSize) {
      next = blocks[blocks.length - 1]!.id;
      break;
    }
    blocks.push(viewOfBlock(block, parentId, index));
  }
  return ok({ blocks, rootHash: topLevelHash(doc), ...(next !== undefined ? { next } : {}) });
}

const SNIPPET_CONTEXT = 40;

/** The text around a hit, widened by one unit where an edge would split a surrogate pair. */
function snippetOf(text: string, from: number, to: number): string {
  let start = Math.max(0, from - SNIPPET_CONTEXT);
  let end = Math.min(text.length, to + SNIPPET_CONTEXT);
  if (isInsidePair(text, start)) start--;
  if (isInsidePair(text, end)) end++;
  return text.slice(start, end);
}

/** Finds plain text in the document's text blocks. Linear in the document's text plus the query. */
export function searchDoc(doc: Doc, request: AgentSearch | Readonly<Record<string, unknown>>): Result<AgentSearchResult> {
  const checked = checkRequest(request, "search");
  if (!checked.ok) return checked;
  const { query, caseSensitive, limit } = checked.value;
  const maxQuery = agentLimits.searchQuery;
  const maxHits = agentLimits.searchHits;
  if (typeof query !== "string" || query.length === 0) return invalidRequest("query must be non-empty text.", "Pass the text to find as query.");
  if (query.length > maxQuery) return fail("too_large", `The query is longer than ${maxQuery} characters.`, `Search for at most ${maxQuery} characters.`, { field: "query", max: maxQuery });
  if (caseSensitive !== undefined && typeof caseSensitive !== "boolean") return invalidRequest("caseSensitive must be true or false.", "Pass a boolean, or leave it out.");
  if (limit !== undefined && !isIntegerIn(limit, 1, maxHits)) return invalidRequest(`limit must be an integer from 1 to ${maxHits}.`, `Pass a limit from 1 to ${maxHits}, or leave it out.`, { max: maxHits });
  const wanted = limit ?? 50;
  // The document holds no half of a surrogate pair, so a match would be a part of a character.
  if (wellFormed(query) !== query) return ok({ hits: [], truncated: false });
  const pattern = caseSensitive ? query : foldCase(query);
  const startsIn = textMatcher(pattern);
  const hits: SearchHit[] = [];
  for (const { block } of blocksInOrder(doc)) {
    if (!block.content) continue;
    const text = contentText(block.content);
    let hash: string | undefined;
    for (const from of startsIn(caseSensitive ? text : foldCase(text))) {
      if (hits.length === wanted) return ok({ hits, truncated: true });
      const to = from + pattern.length;
      hash ??= blockHash(block);
      hits.push({ blockId: block.id, from, to, hash, snippet: snippetOf(text, from, to) });
    }
  }
  return ok({ hits, truncated: false });
}

/** The keys an op needs in `expectedBlocks`: blocks it addresses by id, and the parent of an index. */
function addressedBy(op: Record<string, unknown>): unknown[] {
  const parentKey = (parentId: unknown) => (parentId === null || parentId === undefined ? ROOT_KEY : parentId);
  switch (op.type) {
    case "insert_block":
      return [parentKey(op.parentId)];
    case "move_block":
      return [op.blockId, parentKey(op.parentId)];
    case "merge_block":
      return [op.blockId, op.intoBlockId];
    default:
      return [op.blockId];
  }
}

/** Every id in a block tree, including the root. Iterative; leaves malformed parts for apply to report. */
function treeIds(block: unknown, into: Set<string>): void {
  const stack: unknown[] = [block];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!isPlainObject(item)) continue;
    if (typeof item.id === "string") into.add(item.id);
    if (Array.isArray(item.children)) for (let i = 0; i < item.children.length; i++) stack.push(item.children[i]);
  }
}

/** Blocks an op creates, which later ops of the same edit may address without a hash. */
function createdBy(op: Record<string, unknown>, into: Set<string>): void {
  if (op.type === "insert_block") treeIds(op.block, into);
  else if (op.type === "split_block" && typeof op.newBlockId === "string") into.add(op.newBlockId);
}

/**
 * The keys a list of ops needs in `expectedBlocks`, leaving out blocks created by earlier ops of the list.
 * A container's hash covers its child ids, not their content, so every block the ops remove (found by
 * running them on a scratch copy) needs its own hash, including blocks moved into a removed block.
 * `failure` is the first op that cannot apply to the document, with `details.opIndex`; ops after it add only the keys they address.
 */
function keysNeededBy(state: EditorState, ops: readonly unknown[]): Result<{ readonly keys: unknown[]; readonly failure: Result | undefined }> {
  const created = new Set<string>();
  const removed = new Set<string>();
  const keys: unknown[] = [];
  const run = startRun(state.doc, state.schema);
  let failure: Result | undefined;
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index];
    if (!isPlainObject(op)) {
      failure ??= invalidRequest(`Operation ${index} must be an object.`, "See the Operation type.", { opIndex: index });
      continue;
    }
    for (const key of addressedBy(op)) if (typeof key !== "string" || !created.has(key)) keys.push(key);
    createdBy(op, created);
    if (failure) continue;
    const offsets = checkOffsets(run.view, op as unknown as Operation);
    const applied = offsets.ok ? runOperation(run, op as unknown as Operation) : offsets;
    if (!applied.ok) {
      failure = { ok: false, error: { ...applied.error, details: { ...applied.error.details, opIndex: index } } };
      continue;
    }
    if (applied.value.removedIds) {
      for (const id of applied.value.removedIds) {
        if (created.has(id) || removed.has(id)) continue;
        removed.add(id);
        // A read leaves these out, so the agent has no hash for them, and there is no content to lose.
        const before = findBlock(state.doc, id);
        if (!before || !holdsOnlyFormerPlaces(before)) keys.push(id);
      }
      if (removed.size > agentLimits.expectedBlocks) return tooLargeInside();
    }
  }
  return ok({ keys, failure });
}

function tooLargeInside() {
  const max = agentLimits.expectedBlocks;
  return fail("too_large", `The blocks this patch removes, with everything inside them, need more than ${max} hashes.`, `Remove fewer blocks in one edit: at most ${max} including everything inside them.`, { field: "removed blocks", max });
}

/** Fails with `expected_blocks_missing` when the edit needs a hash the caller did not give. */
function requireHashes(keys: readonly unknown[], expected: Readonly<Record<string, string>>): Result {
  const missing = new Set<string>();
  for (const key of keys) if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(expected, key)) missing.add(key);
  if (missing.size === 0) return ok();
  const blockIds = [...missing];
  return fail(
    "expected_blocks_missing",
    `The edit gives no hash for ${quotedList(blockIds)}.`,
    'Read these blocks (or use the rootHash for "$root") and pass each hash in expectedBlocks.',
    { blockIds },
  );
}

function checkExpected(value: unknown): Result<Readonly<Record<string, string>>> {
  if (!isPlainObject(value)) return invalidRequest("expectedBlocks must map block ids to hashes.", "Pass the hash from read or search for every block the edit addresses.");
  const keys = Object.keys(value);
  if (keys.length > agentLimits.expectedBlocks) return tooLarge("expectedBlocks", agentLimits.expectedBlocks);
  for (const key of keys) {
    if (typeof value[key] !== "string") return invalidRequest(`expectedBlocks[${quotedId(key)}] is not a hash.`, "Pass the hash string from read or search.", { blockId: key });
  }
  return ok(value as Readonly<Record<string, string>>);
}

/** Copies a block input tree with a fresh id wherever one is missing. Depth is already capped by checkRequest. */
function withIds(input: unknown, newId: () => BlockId): unknown {
  if (!isPlainObject(input)) return input;
  const out: Record<string, unknown> = { ...input };
  if (out.id === undefined) out.id = newId();
  if (Array.isArray(input.children)) out.children = input.children.map((child) => withIds(child, newId));
  return out;
}

/** Whether the block trees hold at most `max` blocks in all. Stops as soon as they hold more. */
function countBlocks(blocks: readonly unknown[], max: number): boolean {
  let count = 0;
  const stack: unknown[] = [...blocks];
  while (stack.length > 0) {
    const item = stack.pop();
    if (++count > max) return false;
    if (!isPlainObject(item) || !Array.isArray(item.children)) continue;
    if (count + stack.length + item.children.length > max) return false;
    for (let i = 0; i < item.children.length; i++) stack.push(item.children[i]);
  }
  return true;
}

function planInsert(doc: Doc, request: Record<string, unknown>): Result<Operation[]> {
  const { at, blocks } = request;
  if (!isPlainObject(at)) return invalidRequest("at must say where to insert.", 'Pass { after: id }, { before: id } or { parentId, index } (parentId null for the top level).');
  if (!Array.isArray(blocks) || blocks.length === 0) return invalidRequest("blocks must be a non-empty list of blocks.", "Pass the blocks to insert.");
  if (blocks.length > agentLimits.insertBlocks || !countBlocks(blocks, agentLimits.insertBlocks)) return tooLarge("blocks", agentLimits.insertBlocks);
  const forms = ["after", "before", "parentId"].filter((key) => Object.prototype.hasOwnProperty.call(at, key));
  if (forms.length !== 1) return invalidRequest("at must have exactly one of after, before or parentId.", 'Pass { after: id }, { before: id } or { parentId, index }.');
  let parentId: BlockId | null;
  let index: number;
  if (forms[0] === "parentId") {
    if (at.parentId !== null && typeof at.parentId !== "string") return invalidRequest("parentId must be a block id or null.", "Pass null for the top level.");
    if (!Number.isInteger(at.index)) return invalidRequest("index must be an integer.", "Pass the index among the parent's children.");
    parentId = at.parentId;
    const siblings = parentId === null ? doc.blocks : (findBlock(doc, parentId)?.children ?? []);
    index = storedIndex(siblings, at.index as number);
  } else {
    const anchor = forms[0] === "after" ? at.after : at.before;
    if (typeof anchor !== "string") return invalidRequest(`${forms[0]} must be a block id.`, "Pass the id of an existing block.");
    const place = findPlace(doc, anchor);
    if (!place) return fail("block_not_found", `No block with id ${quotedId(anchor)}.`, "Read the document again to get current block ids.", { blockId: anchor });
    parentId = place.parentId;
    index = forms[0] === "after" ? place.index + 1 : place.index;
  }
  const taken = new Set<string>();
  for (const block of blocks) treeIds(block, taken);
  const newId = () => {
    const id = createBlockId((candidate) => taken.has(candidate) || findBlock(doc, candidate) !== undefined);
    taken.add(id);
    return id;
  };
  const ops = blocks.map((block, i): Operation => ({ type: "insert_block", parentId, index: index + i, block: withIds(block, newId) as Block }));
  return ok(ops);
}

/** The text block and the range [from, to) in it that a request names; all of the block when it gives no offsets. */
function textRangeOf(doc: Doc, request: Record<string, unknown>): Result<{ readonly block: Block; readonly content: readonly Inline[]; readonly start: number; readonly end: number }> {
  const { blockId, from, to } = request;
  if (typeof blockId !== "string") return invalidRequest("blockId must be a block id.", "Pass the id of a text block.");
  const block = findBlock(doc, blockId);
  if (!block) return fail("block_not_found", `No block with id ${quotedId(blockId)}.`, "Read the document again to get current block ids.", { blockId });
  if (!block.content) return fail("not_a_text_block", `Block ${quotedId(blockId)} holds no inline content.`, "Target a text block, or use patch for other blocks.", { blockId });
  const length = contentLength(block.content);
  const start = from ?? 0;
  const end = to ?? length;
  if (!isIntegerIn(start, 0, length) || !isIntegerIn(end, start, length)) {
    return fail("offset_out_of_range", `The range [${shown(start)}, ${shown(end)}) is outside block ${quotedId(blockId)} (length ${length}).`, `Use 0 <= from <= to <= ${length}.`, { blockId, from: start, to: end, length });
  }
  const inside = checkOffsetsIn(viewOf(doc), block, [["from", start], ["to", end]]);
  return inside.ok ? ok({ block, content: block.content, start, end }) : inside;
}

function planReplace(doc: Doc, request: Record<string, unknown>): Result<Operation[]> {
  const { text, content } = request;
  if ((text === undefined) === (content === undefined)) return invalidRequest("Pass exactly one of text or content.", "Use text for plain text, or content for inlines with marks and atoms.");
  if (text !== undefined && typeof text !== "string") return invalidRequest("text must be a string.", "Pass the new text.");
  if (content !== undefined && !Array.isArray(content)) return invalidRequest("content must be a list of inlines.", "Use { text, marks? } runs and { type, attrs? } atoms.");
  const range = textRangeOf(doc, request);
  if (!range.ok) return range;
  const { start, end } = range.value;
  const blockId = range.value.block.id;
  let inlines: readonly Inline[];
  if (typeof text === "string") {
    // Formatting and comment anchors carry over; a suggestion on the old text never claims the new text.
    const marks = start < end ? withoutSuggestionMarks(inlineAt(range.value.content, start)?.marks ?? []) : undefined;
    inlines = text === "" ? [] : [{ text, ...(marks && marks.length > 0 ? { marks } : {}) }];
  } else {
    inlines = content as readonly Inline[];
  }
  const ops: Operation[] = [];
  if (end > start) ops.push({ type: "remove_inline", blockId, offset: start, length: end - start });
  if (inlines.length > 0) ops.push({ type: "insert_inline", blockId, offset: start, inlines });
  return ok(ops);
}

function planComment(doc: Doc, request: Record<string, unknown>): Result<Operation[]> {
  if (!isReviewId(request.thread)) return invalidRequest("thread must be a comment thread id.", `Pass 1 to ${MAX_REVIEW_ID_LENGTH} letters, digits, "_" or "-".`);
  const range = textRangeOf(doc, request);
  if (!range.ok) return range;
  const { block, start, end } = range.value;
  if (start === end) return fail("empty_range", `There is no text to comment on in [${start}, ${end}) of block ${quotedId(block.id)}.`, "Pass a range that holds text.", { blockId: block.id, from: start, to: end });
  return ok([{ type: "add_mark", blockId: block.id, from: start, to: end, mark: { type: COMMENT_MARK, attrs: { thread: request.thread } } }]);
}

/** The keys a suggested op needs: what it addresses, and everything inside a block it suggests removing. */
function keysOfSuggested(view: DocView, op: Record<string, unknown>): unknown[] {
  const keys = addressedBy(op);
  const removed = op.type === "remove_block" && typeof op.blockId === "string" ? peekBlock(view, op.blockId) : undefined;
  const stack = [...(removed?.children ?? [])];
  while (stack.length > 0 && keys.length <= agentLimits.expectedBlocks) {
    const block = stack.pop()!;
    if (!holdsOnlyFormerPlaces(block)) keys.push(block.id);
    for (const child of block.children ?? []) stack.push(child);
  }
  return keys;
}

/**
 * Makes ops as suggestions by `actor`, one after the other, as an editor in suggestion mode does. A patch's
 * indexes count the blocks a read shows at that point, and its hashes are checked before anything is reported.
 */
function suggestOps(state: EditorState, ops: readonly unknown[], base: Omit<Transaction, "ops">, kind: "insert" | "replace" | "patch", dryRun: boolean): Result<AppliedTransaction> {
  const mode = createSuggestionMode(base.actor, null);
  const draft = startDraft(state, base.actor);
  draft.suggest = mode;
  const created = new Set<string>();
  const keys: unknown[] = [];
  let failure: Result | undefined;
  for (let index = 0; index < ops.length; index++) {
    const asked = ops[index];
    if (!isPlainObject(asked)) {
      failure ??= invalidRequest(`Operation ${index} must be an object.`, "See the Operation type.", { opIndex: index });
      continue;
    }
    let op: Record<string, unknown> = asked;
    if (kind === "patch") {
      const { view } = draft.run;
      for (const key of failure ? addressedBy(op) : keysOfSuggested(view, op)) if (typeof key !== "string" || !created.has(key)) keys.push(key);
      if (keys.length > ops.length * 2 + agentLimits.expectedBlocks) return tooLargeInside();
      createdBy(op, created);
      if ((op.type === "insert_block" || op.type === "move_block") && Number.isInteger(op.index)) {
        const siblings = peekSiblings(view, typeof op.parentId === "string" ? op.parentId : null);
        op = { ...op, index: storedIndex(siblings, op.index as number, op.type === "move_block" ? op.blockId : undefined) };
      }
    }
    if (failure) continue;
    // The new text of a replacement goes after the old text, which stays until the suggestion is accepted.
    if (kind === "replace" && index > 0 && op.type === "insert_inline") {
      const before = ops[index - 1] as { readonly length: number };
      op = { ...op, offset: (op.offset as number) + before.length - mode.removedCount };
    }
    const isFormatting = op.type === "add_mark" || op.type === "remove_mark";
    const made = isFormatting ? suggestionUnsupported("formatting") : addEdit(draft, op as unknown as Operation);
    if (!made.ok) failure = { ok: false, error: { ...made.error, details: { ...made.error.details, opIndex: index } } };
  }
  if (kind === "patch") {
    const covered = requireHashes(keys, base.expectedBlocks!);
    if (!covered.ok) return covered;
    const current = checkExpectedBlocks(state.doc, base.expectedBlocks!);
    if (!current.ok) return current;
  }
  if (failure) return failure as Result<AppliedTransaction>;
  return finishDraft(draft, { dryRun, transaction: base });
}

/** Accepts or rejects suggestions, when the edit has the hash of every block that changes. */
function resolve(state: EditorState, request: Record<string, unknown>, actor: Actor, expected: Readonly<Record<string, string>>, dryRun: boolean): Result<AppliedTransaction> {
  if (typeof request.accept !== "boolean") return invalidRequest("accept must be true or false.", "Pass true to accept the suggestions, false to reject them.");
  const { suggestions } = request;
  if (!Array.isArray(suggestions) || suggestions.length === 0) return invalidRequest("suggestions must be a non-empty list of suggestion ids.", "Pass the ids a read shows in suggestion fields and in insertion and deletion marks.");
  if (suggestions.length > agentLimits.expectedBlocks) return tooLarge("suggestions", agentLimits.expectedBlocks);
  const current = checkExpectedBlocks(state.doc, expected);
  if (!current.ok) return current;
  const resolved = runCommand(state, request.accept ? "acceptSuggestions" : "rejectSuggestions", { suggestions }, actor, { dryRun });
  if (!resolved.ok) return resolved;
  const needed = keysNeededBy(state, resolved.value.transaction.ops);
  if (!needed.ok) return needed;
  // The empty block that keeps a moved block's former place is never read, so it has no hash to give.
  const keys = needed.value.keys.filter((key) => {
    const block = typeof key === "string" ? findBlock(state.doc, key) : undefined;
    return !block || !holdsOnlyFormerPlaces(block);
  });
  if (new Set(keys).size > agentLimits.expectedBlocks) {
    return fail("too_large", `These suggestions change more than ${agentLimits.expectedBlocks} blocks.`, "Resolve fewer suggestions in one edit.", { field: "suggestions", max: agentLimits.expectedBlocks });
  }
  const covered = requireHashes(keys, expected);
  return covered.ok ? resolved : covered;
}

/** The ids of the suggestions that ops write: on text, and on blocks. */
function suggestionsIn(ops: readonly Operation[]): string[] {
  const ids = new Set<string>();
  const addFrom = (marks: readonly Mark[] | undefined) => {
    for (const mark of marks ?? []) if (isSuggestionMark(mark.type)) ids.add(mark.attrs!.suggestion as string);
  };
  for (const op of ops) {
    if (op.type === "add_mark") addFrom([op.mark]);
    else if (op.type === "insert_inline") for (const inline of op.inlines) addFrom(inline.marks);
    else if (op.type === "insert_block" && op.block.suggestion) ids.add(op.block.suggestion.suggestion);
    else if (op.type === "set_block" && op.suggestion) ids.add(op.suggestion.suggestion);
  }
  return [...ids];
}

/**
 * Checks an agent's edit and turns it into the transaction to apply (with `expectedBlocks`), without
 * applying it. Fails with `invalid_request`, `too_large`, `too_deep`, `expected_blocks_missing` or
 * `version_conflict` before building anything; an op that cannot apply to this document fails the plan with its error and `details.opIndex`.
 */
export function planAgentEdit(state: EditorState, edit: AgentEdit | Readonly<Record<string, unknown>>, actor: Actor): Result<Transaction> {
  const planned = planEdit(state, edit, actor, true);
  return planned.ok ? ok(planned.value.transaction) : planned;
}

/** An edit's transaction and, when planning it made it already (suggesting and resolving), the result: making its ops again as direct edits could mark what a suggestion holds. */
interface PlannedEdit {
  readonly transaction: Transaction;
  readonly made?: AppliedTransaction;
}

function planEdit(state: EditorState, edit: AgentEdit | Readonly<Record<string, unknown>>, actor: Actor, dryRun: boolean): Result<PlannedEdit> {
  const checked = checkRequest(edit, "edit");
  if (!checked.ok) return checked;
  const request = checked.value;
  const expected = checkExpected(request.expectedBlocks);
  if (!expected.ok) return expected;
  if (request.dryRun !== undefined && typeof request.dryRun !== "boolean") return invalidRequest("dryRun must be true or false.", "Pass a boolean, or leave it out.");
  if (request.suggest !== undefined && typeof request.suggest !== "boolean") return invalidRequest("suggest must be true or false.", "Pass a boolean, or leave it out.");
  if (request.suggest !== undefined && (request.kind === "comment" || request.kind === "resolve")) return invalidRequest(`A ${request.kind} edit can't be a suggestion.`, "Leave out suggest.");
  const base = { actor, expectedBlocks: expected.value };
  const already = (made: Result<AppliedTransaction>): Result<PlannedEdit> => (made.ok ? ok({ transaction: { ...base, ops: made.value.transaction.ops }, made: made.value }) : made);
  let ops: readonly Operation[];
  if (request.kind === "patch") {
    if (!Array.isArray(request.ops)) return invalidRequest("ops must be a list of operations.", "See the Operation type.");
    if (request.ops.length > agentLimits.patchOps) return tooLarge("ops", agentLimits.patchOps);
    if (request.suggest === true) return already(suggestOps(state, request.ops, base, "patch", dryRun));
    const patch = withStoredIndexes(state, request.ops);
    const needed = keysNeededBy(state, patch);
    if (!needed.ok) return needed;
    const covered = requireHashes(needed.value.keys, expected.value);
    if (!covered.ok) return covered;
    const current = checkExpectedBlocks(state.doc, expected.value);
    if (!current.ok) return current;
    // A plan is held and applied later: every op must apply to this document, or a removal could go unpinned.
    if (needed.value.failure) return needed.value.failure as Result<PlannedEdit>;
    ops = patch as readonly Operation[];
  } else if (request.kind === "resolve") {
    return already(resolve(state, request, actor, expected.value, dryRun));
  } else if (request.kind === "insert" || request.kind === "replace" || request.kind === "comment") {
    // Coverage first, then hashes, so a stale anchor reports version_conflict rather than block_not_found.
    const addressed = request.kind === "insert" ? insertKey(request.at) : typeof request.blockId === "string" ? [request.blockId] : [];
    const covered = requireHashes(addressed, expected.value);
    if (!covered.ok) return covered;
    const current = checkExpectedBlocks(state.doc, expected.value);
    if (!current.ok) return current;
    const planned = request.kind === "insert" ? planInsert(state.doc, request) : request.kind === "replace" ? planReplace(state.doc, request) : planComment(state.doc, request);
    if (!planned.ok) return planned;
    if (request.suggest === true) return already(suggestOps(state, planned.value, base, request.kind as "insert" | "replace", dryRun));
    // As for the editor's own addComment: a comment's anchor follows its thread, not the text history.
    if (request.kind === "comment") return ok({ transaction: { ...base, ops: planned.value, addToHistory: false } });
    ops = planned.value;
  } else {
    return invalidRequest(`Unknown edit kind ${typeof request.kind === "string" ? JSON.stringify(request.kind) : shown(request.kind)}.`, 'Use kind "insert", "replace", "patch", "comment" or "resolve".');
  }
  return ok({ transaction: { ...base, ops } });
}

/** The key an insert's place needs in `expectedBlocks`; empty when the place is malformed (planInsert reports it). */
function insertKey(at: unknown): string[] {
  if (!isPlainObject(at)) return [];
  if (typeof at.after === "string") return [at.after];
  if (typeof at.before === "string") return [at.before];
  if (Object.prototype.hasOwnProperty.call(at, "parentId")) return at.parentId === null ? [ROOT_KEY] : typeof at.parentId === "string" ? [at.parentId] : [];
  return [];
}

/** Ids an applied op changed or created, including every block of an inserted tree. */
function changedBy(op: Operation, into: Set<string>): void {
  switch (op.type) {
    case "insert_block":
      if (op.parentId !== null) into.add(op.parentId);
      treeIds(op.block, into);
      return;
    case "move_block":
      into.add(op.blockId);
      if (op.parentId !== null) into.add(op.parentId);
      if (op.from && op.from.parentId !== null) into.add(op.from.parentId);
      return;
    case "remove_block":
      if (op.removed && op.removed.parentId !== null) into.add(op.removed.parentId);
      return;
    case "merge_block":
      into.add(op.intoBlockId);
      if (op.removed && op.removed.parentId !== null) into.add(op.removed.parentId);
      return;
    case "split_block":
      into.add(op.blockId);
      into.add(op.newBlockId);
      return;
    default:
      into.add(op.blockId);
  }
}

/**
 * Plans and applies an agent's edit. With `dryRun` in the edit, nothing is committed: the result
 * previews the transaction and the changed blocks, and the caller keeps its state. Otherwise the
 * caller adopts `result.state` (or applies `planAgentEdit`'s transaction through its editor).
 * A suggested edit's transaction holds the suggestions already: apply it as it is, not in suggestion mode.
 */
export function runAgentEdit(state: EditorState, edit: AgentEdit | Readonly<Record<string, unknown>>, actor: Actor): Result<AgentEditResult> {
  const dryRun = (edit as { dryRun?: boolean } | null)?.dryRun === true;
  const planned = planEdit(state, edit, actor, dryRun);
  if (!planned.ok) return planned;
  const { made } = planned.value;
  const applied = made ? ok(made) : applyTransaction(state, planned.value.transaction, { dryRun });
  if (!applied.ok) return applied;
  const doc = applied.value.state.doc;
  const ids = new Set<string>();
  for (const op of applied.value.transaction.ops) changedBy(op, ids);
  const blocks: AgentBlock[] = [];
  for (const id of ids) {
    const block = findBlock(doc, id);
    const view = block && !holdsOnlyFormerPlaces(block) ? agentBlockOf(doc, id) : undefined;
    if (view) blocks.push(view);
  }
  return ok({ transaction: applied.value.transaction, state: applied.value.state, blocks, rootHash: topLevelHash(doc), dryRun, ...((edit as { suggest?: boolean }).suggest === true ? { suggestions: suggestionsIn(applied.value.transaction.ops) } : {}) });
}
