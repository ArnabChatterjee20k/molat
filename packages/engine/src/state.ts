import type { LeavingText } from "./copied-text.ts";
import { quotedId } from "./quoted-id.ts";
import { checkOffsets, commitRun, invertOperation, runMarkOperations, runOperation, startRun } from "./apply-operation.ts";
import type { AppliedOperation, OperationRun } from "./apply-operation.ts";
import { blockHash, topLevelHash } from "./block-hash.ts";
import { createBlockId } from "./block-id.ts";
import type { Schema } from "./create-schema.ts";
import { defaultSchema } from "./default-schema.ts";
import { blockOf, entryOf, findBlock, firstTextIn, nextTextBlock, previousTextBlock } from "./doc-index.ts";
import { addDirectEdit } from "./direct-edit.ts";
import { createHistory, logRange, recordHistory } from "./history.ts";
import { followElsewhere } from "./undone-elsewhere.ts";
import type { History, HistoryMode } from "./history.ts";
import { contentLength, normalizeContent } from "./inline.ts";
import type { Actor, Block, BlockId, Doc, Mark, Point, Selection } from "./model.ts";
import { ROOT_KEY } from "./operation.ts";
import type { Operation, Result, Transaction } from "./operation.ts";
import { isPlainObject, MAX_NESTING, nestingProblem } from "./json.ts";
import { errorOf, fail, ok } from "./result.ts";
import { caret, checkSelectionIn, mapSelectionThrough, selectionsEqual, startSelection } from "./selection.ts";
import type { SplitOrigins } from "./split-origins.ts";
import { checkTouched, validateReadableDoc } from "./validate.ts";
import { checkLocalOperation, outermostUnknownBlock, unknownNamesOf } from "./unknown.ts";

/** Everything an editor knows at one moment. Immutable: applying a transaction returns a new state. */
export interface EditorState {
  readonly schema: Schema;
  readonly doc: Doc;
  readonly selection: Selection;
  /** Increases by one with every applied transaction. Local to this copy of the document. */
  readonly version: number;
  /** Marks the next typed text gets, set by toggling a mark at a caret. Null: take them from the text. */
  readonly storedMarks: readonly Mark[] | null;
  readonly history: History;
}

/** The result of applying a transaction: the new state and the transaction with its ops filled in. */
export interface AppliedTransaction {
  readonly state: EditorState;
  readonly transaction: Transaction;
}

export interface ApplyOptions {
  /** Time in ms used to group typing into one undo step. Defaults to Date.now(). */
  readonly time?: number;
  /** Compute the result without handing the block index to the new doc. Use for previews and `can` checks. */
  readonly dryRun?: boolean;
  /**
   * "remote": the transaction comes from another replica (the sync binding's onRemoteTransaction)
   * and carries content the schema doesn't know as it is. Default "local": it may not edit inside
   * such content or add new unknown names. Never part of a transaction, so a caller can't send it.
   */
  readonly origin?: "local" | "remote";
  /**
   * Suggestion mode: rewrites the transaction's own edits into suggestions (see suggest.ts). Used by
   * the editor only; never by undo, redo or a remote transaction. Internal: turn the mode on with
   * the editor's setSuggesting command.
   */
  readonly suggesting?: SuggestionMode;
}

/** Where typed text would join the suggestion that was just made: at `offset` in `blockId`. */
export interface SuggestionRun {
  readonly suggestion: string;
  readonly blockId: BlockId;
  readonly offset: number;
  /** Whether the suggestion is typed text (a run of typing carries on after a break) or a deletion (only a replacement within one transaction joins it). */
  readonly isInsertion: boolean;
}

/** One transaction's suggestion mode: whose edits it rewrites, and what it carries from edit to edit. */
export interface SuggestionMode {
  readonly actor: Actor;
  /** Where the next typed text joins a suggestion; null when it starts a new one. Updated by every rewritten edit. */
  run: SuggestionRun | null;
  /** How many characters the latest rewritten removal really removed (text of the actor's own pending insertions). */
  removedCount: number;
  /** The id every block suggestion of this transaction shares; set by the first one. */
  blockSuggestion?: string;
  /** While a command deletes one range across blocks: the id every removal of the range is marked under. */
  rangeDeletion?: string;
  /** How many own suggested splits this transaction has joined back to suggest removing them (each join goes over the text joined so far). */
  splitsTakenBack?: number;
  /** Whether this transaction moved a block, so `settle` has something to look at. */
  hasMoves?: boolean;
  /** Whether the document may hold a suggested join: looked up at the transaction's first move, and set when it suggests one. */
  mayHoldJoins?: boolean;
  /** Set while the text after the caret moves on with all that follows it in its item: what joins it still joins the same text then. */
  isMovingLineEnd?: boolean;
  /** An item leaves its list, and the lines whose text it took in stay behind: they join nothing any more. */
  leavesTakenIn?: boolean;
  /** While lines are added one after another: splits made off the block before are pointed at the last one afterwards. */
  isAddingLines?: boolean;
  /** Lines removed because all their text was struck: they held nothing then. */
  emptied?: Set<BlockId>;
  /** The blocks this transaction suggested removing. */
  removed?: Set<BlockId>;
  /** Set to be told what text is struck or taken out (see copied-text.ts). */
  leaving?: LeavingText[];
  /** Runs once the transaction's edits are made: a block moved back to where it came from is no longer suggested to move, and suggested removals say what their blocks hold by then. */
  readonly settle: (draft: Draft) => Result;
  /** Applies an op as a suggestion. */
  readonly rewrite: (draft: Draft, op: Operation) => Result;
}

function isObjectOrAbsent(value: unknown): boolean {
  return value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value));
}

/**
 * Whether an inline (and its marks) can be normalized: a { text } run or { type } atom, marks a
 * list of { type } objects, all plain objects (the same rule validateDoc applies), and attrs and
 * extra objects when present. Anything else is left as it is for validateDoc to report.
 */
function isInlineShaped(inline: unknown): boolean {
  if (!isPlainObject(inline)) return false;
  const { text, type, marks, attrs, extra } = inline as { text?: unknown; type?: unknown; marks?: unknown; attrs?: unknown; extra?: unknown };
  if (typeof text !== "string" && typeof type !== "string") return false;
  if (!isObjectOrAbsent(attrs) || !isObjectOrAbsent(extra)) return false;
  return marks === undefined || (Array.isArray(marks) && isListOf(marks, isMarkShaped));
}

/** Whether every item of a list passes; by index, so a hole reads as undefined and fails. */
function isListOf(list: readonly unknown[], passes: (item: unknown) => boolean): boolean {
  for (let i = 0; i < list.length; i++) if (!passes(list[i])) return false;
  return true;
}

function isMarkShaped(mark: unknown): boolean {
  if (!isPlainObject(mark)) return false;
  const { type, attrs, extra } = mark as { type?: unknown; attrs?: unknown; extra?: unknown };
  return typeof type === "string" && isObjectOrAbsent(attrs) && isObjectOrAbsent(extra);
}

/** Canonical form of a block tree: normalized content, no empty attrs. Leaves malformed parts for validateDoc to report. */
function canonicalBlock(block: Block): Block {
  if (typeof block !== "object" || block === null) return block;
  const out: { id: string; type: string; attrs?: Block["attrs"]; content?: Block["content"]; children?: Block["children"]; extra?: Block["extra"]; suggestion?: Block["suggestion"] } = { id: block.id, type: block.type };
  if (block.attrs && Object.keys(block.attrs).length > 0) out.attrs = block.attrs;
  // Forward-compatible fields stay exactly as they came: an empty object is dropped like empty attrs.
  if (block.extra !== null && typeof block.extra === "object" && Object.keys(block.extra).length > 0) out.extra = block.extra;
  else if (block.extra !== undefined && (block.extra === null || typeof block.extra !== "object")) out.extra = block.extra;
  // Content with items that aren't objects is left for validateDoc to report.
  if (block.suggestion !== undefined) out.suggestion = block.suggestion;
  if (block.content !== undefined) out.content = Array.isArray(block.content) && isListOf(block.content, isInlineShaped) ? normalizeContent(block.content) : block.content;
  if (block.children !== undefined) out.children = Array.isArray(block.children) ? block.children.map(canonicalBlock) : block.children;
  return out;
}

/** Throws too_deep for a document nested too deeply and schema_violation for one with a list with a hole, before anything walks it. */
function throwIfUnreadable(doc: Doc): void {
  const problem = nestingProblem(doc);
  if (problem === "too_deep") throw errorOf({ code: "too_deep", message: `The document nests deeper than ${MAX_NESTING} levels.`, fix: "Flatten the document: fewer nested lists or quotes, simpler attrs." });
  if (problem === "hole") throw errorOf({ code: "schema_violation", message: "The document has a list with a hole (a missing item).", fix: "Pass lists with every item set, as JSON has." });
}

/** A doc in canonical form (normalized text runs and marks, no empty attrs). Operations keep docs canonical. */
export function normalizeDoc(doc: Doc): Doc {
  throwIfUnreadable(doc);
  return canonicalDoc(doc);
}

/** normalizeDoc without the nesting check, for a document already known to pass it. */
function canonicalDoc(doc: Doc): Doc {
  return { blocks: doc.blocks.map(canonicalBlock) };
}

/** An empty document: one empty default block. */
export function createDoc(schema: Schema = defaultSchema): Doc {
  return { blocks: [{ id: createBlockId(), type: schema.defaultBlock, content: [] }] };
}

export interface StateOptions {
  readonly schema?: Schema;
  /** Checked against the schema and normalized. Defaults to an empty document. */
  readonly doc?: Doc;
  readonly selection?: Selection;
}

/** A new editor state. Throws (code "schema_violation" or "invalid_selection", with a fix) when the doc or selection is not valid. */
export function createState(options: StateOptions = {}): EditorState {
  const schema = options.schema ?? defaultSchema;
  if (options.doc !== undefined && (typeof options.doc !== "object" || options.doc === null || !Array.isArray(options.doc.blocks))) {
    throw errorOf({ code: "schema_violation", message: "A document is { blocks: Block[] }.", fix: "Pass an object with a blocks array." });
  }
  // The one nesting check of a load: normalizing makes a copy that nests no deeper, so neither
  // normalizing nor validating checks again.
  if (options.doc !== undefined) throwIfUnreadable(options.doc);
  const doc = options.doc ? canonicalDoc(options.doc) : createDoc(schema);
  const valid = validateReadableDoc(doc, schema);
  if (!valid.ok) throw errorOf(valid.error);
  let selection = options.selection ?? startSelection(doc);
  const run = startRun(doc, schema);
  const selectionOk = checkSelectionIn(run.view, selection);
  if (!selectionOk.ok) throw errorOf(selectionOk.error);
  if (selection.kind === "blocks" && selection.blockIds.length === 0) selection = startSelection(doc);
  return { schema, doc, selection, version: 0, storedMarks: null, history: createHistory() };
}

/** A transaction being built against a state: operations apply as they are added. */
export interface Draft {
  readonly state: EditorState;
  readonly actor: Actor;
  readonly run: OperationRun;
  /** The selection so far: mapped through the ops, or set by the builder. */
  selection: Selection | null;
  /** Set to change the stored marks; leave undefined to reset them when the doc or selection changes. */
  storedMarks?: readonly Mark[] | null;
  /**
   * Where the ops come from, for content the schema doesn't know. "local" (default): may not edit
   * inside it or add new unknown names. "restore" (undo, redo): may bring back unknown names.
   * "remote" (ApplyOptions.origin): carried as it is.
   */
  origin?: "local" | "restore" | "remote";
  /**
   * How many of the first ops are logged but left out of the actor's undo step: changes of form
   * that keep the doc's meaning (anchoring a table), which undo must not take back from under other actors.
   */
  unrecordedOps?: number;
  /** Set to turn the edits added with `addEdit` into suggestions. */
  suggest?: SuggestionMode;
  /** The suggested splits by the block they were made off; read from the document by the first suggested edit that needs them. */
  splitOrigins?: SplitOrigins;
  /** Set while accepting or rejecting suggestions: its edits put nothing new in a suggested new block. */
  isResolving?: boolean;
  /** Set while putting in blocks copied from an editor: they may bring names neither the schema nor the document has. */
  bringsUnknown?: boolean;
  /** Set while putting in dragged blocks: collects the block each one without text is a copy of. */
  copiedBlocks?: Map<BlockId, BlockId>;
}

export function startDraft(state: EditorState, actor: Actor): Draft {
  const run = startRun(state.doc, state.schema);
  // Mapped only when read, through all the ops since: a command that makes one op per selected block
  // would otherwise go over the whole selection for each.
  let selection: Selection | null = state.selection;
  let mappedOps = 0;
  return {
    state,
    actor,
    run,
    get selection() {
      if (selection && mappedOps < run.applied.length) selection = mapSelectionThrough(selection, run.applied.slice(mappedOps));
      mappedOps = run.applied.length;
      return selection;
    },
    set selection(next) {
      selection = next;
      mappedOps = run.applied.length;
    },
  };
}

/**
 * Adds an edit made by the draft's actor: as it is, or, in suggestion mode, as a suggestion.
 * Undo and redo replay with `addOperation`, which never rewrites.
 */
export function addEdit(draft: Draft, op: Operation): Result {
  if (draft.origin === undefined || draft.origin === "local") {
    const offsets = checkOffsets(draft.run.view, op);
    if (!offsets.ok) return offsets;
  }
  if (draft.suggest) return draft.suggest.rewrite(draft, op);
  if (draft.isResolving !== true && (draft.origin ?? "local") === "local") return addDirectEdit(draft, op);
  const result = addOperation(draft, op);
  return result.ok ? ok() : result;
}

/** Applies an op to the draft. Its selection follows. */
export function addOperation(draft: Draft, op: Operation): Result<AppliedOperation> {
  const result = runOperation(draft.run, op);
  if (!result.ok) return result;
  if (draft.origin !== "remote") {
    const error = checkLocalOperation(draft.run.view, draft.state.schema, result.value, draft.origin === "restore", draft.bringsUnknown ? null : () => unknownNamesOf(draft.state.doc, draft.state.schema));
    if (error) return { ok: false, error };
  }
  return result;
}

/** Fails with `version_conflict` when a block (or the top-level order, under ROOT_KEY) no longer has the expected hash. */
export function checkExpectedBlocks(doc: Doc, expected: Readonly<Record<string, string>>): Result {
  for (const [id, hash] of Object.entries(expected)) {
    if (id === ROOT_KEY) {
      const actual = topLevelHash(doc);
      if (actual !== hash) {
        return fail("version_conflict", "The top-level blocks changed since the transaction was computed.", "Read the document again and recompute the operations.", {
          blockId: ROOT_KEY,
          expected: hash,
          actual,
          blockIds: doc.blocks.map((block) => block.id),
        });
      }
      continue;
    }
    const block = findBlock(doc, id);
    if (!block) return fail("version_conflict", `Block ${quotedId(id)} no longer exists.`, "Read the document again and recompute the operations.", { blockId: id, expected: hash, actual: null });
    const actual = blockHash(block);
    if (actual !== hash) {
      return fail("version_conflict", `Block ${quotedId(id)} changed since the transaction was computed.`, "Use the current block in details.block and recompute the operations.", { blockId: id, expected: hash, actual, block });
    }
  }
  return ok();
}

export interface FinishOptions extends ApplyOptions {
  readonly mode?: HistoryMode;
  /** Selection to use if it is valid; otherwise the mapped selection is used (undo/redo). */
  readonly preferredSelection?: Selection;
  /** For undo and redo: the log id each applied operation reverts. */
  readonly mirrors?: readonly (number | undefined)[];
  readonly transaction?: Omit<Transaction, "ops">;
}

/** The nearest text block before (or after) `id` that is not inside content the schema doesn't know. */
function editableTextNear(run: OperationRun, id: BlockId, side: "before" | "after"): Block | undefined {
  let text = side === "before" ? previousTextBlock(run.view, id) : nextTextBlock(run.view, id);
  while (text) {
    const unknown = outermostUnknownBlock(run.view, run.schema, text.id);
    if (unknown === null) return text;
    text = side === "before" ? previousTextBlock(run.view, unknown) : nextTextBlock(run.view, unknown);
  }
  return undefined;
}

/**
 * After a transaction that removed blocks, the caret may have moved into content the schema
 * doesn't know, which is read-only: it moves to the nearest editable text instead (before, else
 * after), or, when none is left, the nearest unknown block is selected whole. A caret that lost
 * its block with no text left anywhere gets a new empty paragraph to sit in.
 */
function repairSelectionAfterRemoval(draft: Draft): void {
  const { run, state } = draft;
  const removal = run.applied.find((applied) => applied.op.type === "remove_block");
  if (!removal) return;
  const selection = draft.selection;
  if (selection === null) {
    if (state.selection.kind !== "text") return;
    if (run.view.doc.blocks.some((block) => firstTextIn(block))) return;
    const removedFrom = removal.op.type === "remove_block" ? removal.op.removed : undefined;
    const top = removedFrom?.parentId === null ? removedFrom.index : run.view.doc.blocks.length;
    if (draft.origin === "remote") {
      // A peer's change is never written back, so it must not add operations: only the selection moves.
      const blocks = run.view.doc.blocks;
      if (blocks.length === 0) return;
      const unknownTop = blocks.map((block) => outermostUnknownBlock(run.view, run.schema, block.id)).find((id) => id !== null && id !== undefined);
      const nearest = blocks[Math.min(top, blocks.length - 1)]!;
      draft.selection = { kind: "blocks", blockIds: [unknownTop ?? nearest.id] };
      return;
    }
    const id = createBlockId((candidate) => !!blockOf(run.view, candidate));
    const inserted = addOperation(draft, { type: "insert_block", parentId: null, index: Math.min(top, run.view.doc.blocks.length), block: { id, type: state.schema.defaultBlock, content: [] } });
    if (inserted.ok) draft.selection = caret({ blockId: id, offset: 0 });
    return;
  }
  if (selection.kind !== "text" || selectionsEqual(selection, state.selection)) return;
  const unknown = [selection.head, selection.anchor].map((point) => outermostUnknownBlock(run.view, run.schema, point.blockId)).find((id) => id !== null);
  if (unknown === undefined || unknown === null) return;
  const before = editableTextNear(run, unknown, "before");
  const after = before ? undefined : editableTextNear(run, unknown, "after");
  const point: Point | null = before ? { blockId: before.id, offset: before.content ? contentLength(before.content) : 0 } : after ? { blockId: after.id, offset: 0 } : null;
  draft.selection = point ? caret(point) : { kind: "blocks", blockIds: [unknown] };
}

/** Checks the draft against the schema and turns it into the next state. */
export function finishDraft(draft: Draft, options: FinishOptions = {}): Result<AppliedTransaction> {
  const { state, run } = draft;
  const settled = draft.suggest?.settle(draft);
  if (settled && !settled.ok) return settled;
  if (!options.mirrors && !options.preferredSelection) repairSelectionAfterRemoval(draft);
  const doc = run.view.doc;
  const touchedError = checkTouched(state.schema, run.view, run.touched);
  if (touchedError) return { ok: false, error: touchedError };

  let selection = draft.selection;
  if (options.preferredSelection && checkSelectionIn(run.view, options.preferredSelection).ok) selection = options.preferredSelection;
  if (!selection || !checkSelectionIn(run.view, selection).ok) selection = startSelection(doc);
  if (selection.kind === "blocks" && selection.blockIds.length === 0) selection = state.selection;

  const ops = run.applied.map((applied) => applied.op);
  const base = options.transaction;
  const actor = base?.actor ?? draft.actor;
  const addToHistory = base?.addToHistory !== false;
  // A change whose ops changed nothing (say, removing a mark nobody had) gets no undo step.
  const changedSomething = run.applied.some((applied) => {
    const inverse = invertOperation(applied.op);
    return !inverse.ok || inverse.value.length > 0;
  });
  const mode: HistoryMode = options.mode ?? (addToHistory && changedSomething ? "record" : "skip");
  // Dry runs (previews, can()) never touch history: it is shared with the state they started from.
  const time = options.time ?? Date.now();
  const selectionBefore = base?.selectionBefore ?? state.selection;
  const lead = mode === "record" ? Math.min(draft.unrecordedOps ?? 0, run.applied.length) : 0;
  const isFromElsewhere = mode === "skip" && options.origin === "remote" && ops.length > 0 && !options.dryRun;
  const elsewhere = isFromElsewhere
    ? followElsewhere(state.history.elsewhere, run.applied, state.doc, doc, state.schema, state.history.length, (from) => logRange(state.history, from))
    : null;
  const history = options.dryRun
    ? state.history
    : elsewhere
    ? { ...recordHistory(state.history, actor, "skip", elsewhere.known?.applied ?? run.applied, selectionBefore, time, elsewhere.known?.mirrors, false, true), elsewhere: elsewhere.changes }
    : recordHistory(recordHistory(state.history, actor, "skip", run.applied.slice(0, lead), selectionBefore, time), actor, mode, run.applied.slice(lead), selectionBefore, time, options.mirrors, base?.joinPreviousStep === true);


  const docChanged = ops.length > 0;
  const selectionChanged = !selectionsEqual(selection, state.selection);
  const storedMarks = draft.storedMarks !== undefined ? draft.storedMarks : docChanged || selectionChanged ? null : state.storedMarks;
  if (!options.dryRun) commitRun(run);
  const transaction: Transaction = {
    ...base,
    ops,
    actor,
    selectionBefore: base?.selectionBefore ?? state.selection,
    selectionAfter: selection,
  };
  return ok({ state: { schema: state.schema, doc, selection, version: state.version + 1, storedMarks, history }, transaction });
}

/** Internal form of applyTransaction with a history mode (undo and redo use it). */
export function applyWithMode(state: EditorState, transaction: Transaction, mode: HistoryMode | undefined, options: ApplyOptions & { preferredSelection?: Selection } = {}): Result<AppliedTransaction> {
  if (typeof transaction !== "object" || transaction === null || !Array.isArray(transaction.ops)) {
    return fail("invalid_transaction", "A transaction is { ops, actor }.", "Pass an object with an ops array and an actor.");
  }
  if (!transaction.actor || typeof transaction.actor.id !== "string") return fail("invalid_transaction", "A transaction needs an actor.", 'Pass actor: { kind: "user", id }.');
  if (transaction.expectedBlocks) {
    const expected = checkExpectedBlocks(state.doc, transaction.expectedBlocks);
    if (!expected.ok) return expected;
  }
  const draft = startDraft(state, transaction.actor);
  if (options.origin === "remote" && mode === undefined) draft.origin = "remote";
  else if (options.suggesting && mode === undefined) draft.suggest = options.suggesting;
  for (let i = 0; i < transaction.ops.length; i++) {
    if (draft.origin === "remote") i += runMarkOperations(draft.run, transaction.ops, i);
    if (i === transaction.ops.length) break;
    const result = addEdit(draft, transaction.ops[i]!);
    if (!result.ok) return { ok: false, error: { ...result.error, details: { ...result.error.details, opIndex: i } } };
  }
  if (transaction.selectionAfter) {
    const valid = checkSelectionIn(draft.run.view, transaction.selectionAfter);
    if (!valid.ok) return valid;
    draft.selection = transaction.selectionAfter;
  }
  const { ops: _ops, ...rest } = transaction;
  return finishDraft(draft, { ...options, transaction: rest, ...(mode ? { mode } : {}) });
}

/**
 * Applies a transaction: checks `expectedBlocks`, applies every op, checks the touched blocks
 * against the schema, maps (or sets) the selection and records the undo step for the actor.
 * Fails without changing anything when any part fails.
 */
export function applyTransaction(state: EditorState, transaction: Transaction, options: ApplyOptions = {}): Result<AppliedTransaction> {
  return applyWithMode(state, transaction, undefined, options);
}

/** Whether a block id is free in the draft's current doc. */
export function isIdTaken(draft: Draft, id: string): boolean {
  return entryOf(draft.run.view, id) !== undefined;
}

export function newBlockId(draft: Draft): string {
  return createBlockId((id) => isIdTaken(draft, id));
}

