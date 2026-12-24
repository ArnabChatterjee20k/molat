import * as Y from "yjs";
import { contentLength, defaultSchemaSpec, MAX_BLOCK_DEPTH, type Actor, type Attrs, type Block, type BlockId, type BlockSuggestion, type JsonValue, type Inline, type InlineAtom, type Mark, type MovedText, type Operation, type Point, type SchemaSpec, type TextRun, type Transaction } from "@molat/engine";
import {
  attributesToMarks,
  attrsFromStored,
  blocksOf,
  canonicalJson,
  createEntry,
  embedToAtom,
  field,
  heldBackValues,
  inlinesToDelta,
  isMarkKey,
  kindOf,
  markEncodingFor,
  markFromAttribute,
  markKey,
  marksToAttributes,
  markTypeOfKey,
  isBlockId,
  isContainerType,
  isKindInDoubt,
  kindByContent,
  leftOutBlocks,
  readAttrs,
  readKind,
  readMarkAttrs,
  readOrder,
  readParent,
  readShallowBlock,
  readSortsByText,
  readSuggestion,
  isJoined,
  isRemovedContainer,
  isChildAllowed,
  hasOwnContent,
  markRemoved,
  readJoinedAt,
  readStoredText,
  readTextPlace,
  readType,
  runExtra,
  sameExtra,
  sameMarks,
  segmentInlines,
  textRun,
  textsOf,
  toStoredFields,
  unitInlines,
  writePosition,
  writeSuggestion,
  writeTextPlace,
  writeTypeAndAttrs,
  type BlockKind,
  type MarkEncoding,
  type TextPlace,
} from "./layout.ts";
import { atomSpans, isHidingAny, shownContent, shownFormsOf, type AtomSpan, type ContentLimits, type TypeAndAttrs } from "./shown-form.ts";
import { isHighSurrogate, isLowSurrogate, isSameJson, readPeerAttrs, wellFormed, wellFormedOperation } from "./peer-json.ts";
import { mayMoveFormatEnds, ownFormatEnds } from "./format-ends.ts";
import { isOrderKey, keyBetween, keyForPlace, keysBetween, longestPlaced, lowestForPlace } from "./order-key.ts";
import { applyHeldUpdates, isUsed, placeholderOf, storePlaceholder, type Placeholder } from "./placeholder.ts";
import { comesBefore, createPlacer, firstKeyOf, isSameKey, type Placement, type Placer, type RemovedContainers, type SharedKey, type SortKey, type StoredPosition } from "./placement.ts";
import { ComposedEdit } from "./composed-edit.ts";
import { claimantOf, homesOf, isLoose, type LooseText, type StoredText } from "./joined-text.ts";
import { heldTexts, lineParts, lineUnits, nothingHeld, remnantId, type HeldTexts, type LinePart } from "./line-places.ts";
import { SegmentedText, boundaryEmbed, endEmbed, holdEmbed, isMarker, joinEmbed, isPlainRetain, joinedRetains, piecesOf, sameAttributes, type Attributes, type DeltaOp, type Origin, type Piece, type Segment, type TextChange } from "./segments.ts";
import { ReviewIndex, cellsOf, effectiveDelta, isReviewKey, readContent, readRecord, recordsFor, reviewLimits, reviewMarksOf, splitReviewMarks, type ReviewRecord, type ReviewWrite } from "./review-records.ts";
import { deltaOf, deltaSince, inYjsIndexes, isShownContent } from "./text-delta.ts";
import { changesSince, type UnheardChanges } from "./unheard-changes.ts";

export interface BindingOptions {
  /** Called once per Y.Doc transaction this binding did not make, with the same change as Molat operations. */
  readonly onRemoteTransaction: (transaction: Transaction, origin: unknown) => void;
  /**
   * The editor's schema. Mark types with `allowsOverlap` are stored so that several of them can
   * cover the same text. It also decides which marks exclude each other, and which containers are
   * hidden when left with no stored child (types it knows as containers; see LAYOUT.md). With none,
   * the engine's default schema decides these, though elsewhere no schema means every type is
   * allowed anywhere.
   */
  readonly schema?: SchemaSpec;
  /** Actor given to remote transactions. Yjs updates do not say who made them; `bindEditor`'s `actorOf` can. */
  readonly remoteActor?: Actor;
  /**
   * Blocks per shared Y.Text before new text blocks start another one (default 128). A remote
   * change costs Yjs a pass over the Y.Text it touches; a merge of blocks in two different texts
   * copies the text instead of joining it. Every replica may use a different value.
   */
  readonly textCapacity?: number;
  /**
   * Called when stored blocks can't be shown because the engine refuses their id (empty, or starting
   * with "$"): with those ids and the ids of all blocks stored under them, when the binding is made and
   * each time they change (an empty list: none any more). They stay stored. Molat never writes such ids.
   */
  readonly onLeftOut?: (ids: readonly BlockId[]) => void;
  /**
   * Shows the text of joined blocks where a marker holds it, and edits it there (see line-places.ts). As for `readDoc`,
   * which must be given the same. Off until joins write such markers (#1067).
   * @internal
   */
  readonly showsHeldText?: boolean;
}

/** A Y.Doc kept in step with one editor's Molat Doc. */
export interface YDocBinding {
  /**
   * Writes operations the editor has already applied to its Doc into the Y.Doc, in one Yjs
   * transaction. Operations must be valid for the Doc as the binding last saw it. With `keepsLateText`,
   * text that others typed in the blocks these remove, and that arrives later, shows as lines of its own (see `Transaction`).
   */
  applyOperations(ops: readonly Operation[], origin?: unknown, keepsLateText?: boolean): void;
  /**
   * Ties a point to the text it is in, so it follows later edits on any replica (it moves into
   * the new block when its text is split off). Returns JSON to share, e.g. through awareness.
   */
  anchorPoint(point: Point): unknown;
  /** Where an anchored point is now in this editor's Doc, or null when its block is not shown. */
  resolveAnchor(anchor: unknown): Point | null;
  /** Whether the editor's Doc has this block. */
  isShown(id: BlockId): boolean;
  /**
   * Gives text back to the block before it when the latest remote changes left it behind the
   * boundary of a block that isn't shown (see `strayTexts`). It is a change to the Y.Doc, so only
   * a client that can write calls it. Replicas that do so at once delete the same boundary, and agree.
   */
  returnStrayText(): void;
  /** The text the latest remote change moved to another shown block; none when asked again. */
  takeMovedText(): MovedText[];
  /** Stops listening to the Y.Doc. */
  destroy(): void;
}

/** The keys of a block's entry whose last value is kept while they are missing (see `readStored`). */
const keptFields = [field.parent, field.order, field.boundary, field.type, field.attrs, field.suggestion] as const;

const defaultRemoteActor: Actor = { kind: "system", id: "sync" };

/** The most characters of keys that re-keying a run of siblings may write before it re-keys all blocks after them too. */
const longestRekey = 1_000_000;

interface Sibling {
  readonly id: BlockId;
  order: SortKey;
}

/**
 * How the editor shows the text of a block that can't have all of it: `spans` are the atoms it
 * shows as text. `limits` is null for text joined from two blocks shown differently: the editor
 * gets such a block's text again after the change.
 */
interface LimitedText {
  readonly limits: ContentLimits | null;
  spans: readonly AtomSpan[];
}

/** A removed block that was shown in another form than stored, so undo can bring the stored one back. */
interface RemovedForm {
  readonly shown: TypeAndAttrs;
  readonly stored: TypeAndAttrs;
  readonly shownContent: readonly Inline[] | undefined;
  readonly storedContent: readonly Inline[] | undefined;
}

/** Removed blocks whose stored form is remembered; past that, the oldest are forgotten. */
const maxRemovedForms = 1000;

/**
 * Most atoms or mark runs of one block changed one by one when the form of its text changes; past
 * that the editor gets the whole text again. Each op costs the engine a copy of the block's inlines.
 */
const maxFormOps = 100;

interface Anchor {
  readonly blockId: BlockId;
  readonly offset: number;
  readonly position: unknown;
}

/** The offsets [from, to) of a segment as it was before a change, and the block that has that text in the editor's Doc. */
interface SegmentPart {
  blockId: BlockId;
  readonly segment: Segment;
  readonly from: number;
  to: number;
}

/**
 * Most splits of one block that one remote change is written as; past that, new blocks arrive with their text.
 * Each split costs the engine a copy of the block's inlines.
 */
const maxSplitsPerSegment = 100;

/** Most joins into one block that one remote change is written as, for the same reason; past that, the text is removed and inserted. */
const maxJoinsPerBlock = 100;

/** A shown text block as its shared text's sort keys were last worked out (see `sortText`). */
interface ChainLink {
  readonly block: BlockId;
  /** The boundary token of the segment it was shown by. */
  readonly token: string;
  readonly parent: BlockId | null;
  /** Its parent's last key before it: the key it takes when it sorts by its text (undefined: none). */
  readonly before: string | undefined;
  /** The key a later block under the same parent that sorts by its text takes from here on (undefined: none, it keeps its own). */
  readonly after: string | undefined;
}

/** Segments one local edit rewrote: from `first` up to, not including, `next` (undefined: the end of the text). */
interface EditedRun {
  readonly first: Segment | undefined;
  readonly next: Segment | undefined;
}

interface TextRange {
  readonly at: number;
  readonly length: number;
  readonly attributes: Attributes;
}

type InsertInline = Extract<Operation, { type: "insert_inline" }>;
type SplitBlock = Extract<Operation, { type: "split_block" }>;

/** The part of some text from `from` to `to`. */
function sliceText(runs: readonly TextRun[], from: number, to: number): TextRun[] {
  const part: TextRun[] = [];
  let at = 0;
  for (const run of runs) {
    const text = run.text.slice(Math.max(0, from - at), Math.max(0, to - at));
    if (text !== "") part.push({ ...run, text });
    at += run.text.length;
  }
  return part;
}

/** Blocks whose form a change can have changed. */
interface FormChanges {
  /** Inserted, moved, or given a type or attrs. */
  readonly placed: Set<BlockId>;
  /** Given another type than the editor showed: their children's form can change with it. */
  readonly retyped: Set<BlockId>;
  /** Whose text may have something their type can't have. */
  readonly written: Set<BlockId>;
}

type MarkOperation = Extract<Operation, { type: "add_mark" | "remove_mark" }>;

/** One shared Y.Text and its segments. */
interface SharedText {
  readonly key: string;
  readonly text: Y.Text;
  readonly segments: SegmentedText;
}

/** A segment and the shared text it is in. */
interface Located {
  readonly shared: SharedText;
  readonly segment: Segment;
}

/** See `BindingOptions.textCapacity`. Splits in the middle of a block must stay in its text, so they can grow it past this. */
const defaultTextCapacity = 128;

/** Character lookups for one remote change of review mark records before every shared text is read again instead. */
const reviewLookupLimit = 4096;

/**
 * Where a delta inserts, when all it does is insert boundaries and end markers (with no
 * attributes) at one place: after an optional plain retain. In a text without formatting
 * (`isPlain`), one insert of any content without attributes counts too. Undefined for any other delta.
 */
function plainInsertAt(delta: readonly DeltaOp[], isPlain: boolean): number | undefined {
  const first = delta[0];
  const at = first !== undefined && isPlainRetain(first) ? first.retain : 0;
  const inserts = at > 0 ? delta.slice(1) : delta;
  if (inserts.length === 0) return undefined;
  for (const op of inserts) {
    if (!("insert" in op) || (!isMarker(op.insert) && !(isPlain && inserts.length === 1)) || Object.keys(op.attributes ?? {}).length > 0) return undefined;
  }
  return at;
}

type TextOperation = Extract<Operation, { type: "insert_inline" | "remove_inline" | "add_mark" | "remove_mark" }>;

function isTextOperation(op: Operation): op is TextOperation {
  return op.type === "insert_inline" || op.type === "remove_inline" || op.type === "add_mark" || op.type === "remove_mark";
}

/** The index a delta's first insert has once it is applied. */
function firstInsertAt(delta: readonly DeltaOp[]): number | undefined {
  let at = 0;
  for (const op of delta) {
    if ("insert" in op) return at;
    if ("retain" in op) at += op.retain;
  }
  return undefined;
}

/** The ids of the blocks an operation inserts, splits off, merges or changes. Written with an explicit stack, so any nesting depth works. */
function blockIdsNamedBy(op: Operation): BlockId[] {
  if (op.type === "split_block") return [op.blockId, op.newBlockId];
  if (op.type === "merge_block") return [op.blockId, op.intoBlockId];
  if (op.type !== "insert_block") return [op.blockId];
  const ids: BlockId[] = [];
  const stack = [op.block];
  for (let block = stack.pop(); block !== undefined; block = stack.pop()) {
    ids.push(block.id);
    for (const child of block.children ?? []) stack.push(child);
  }
  return ids;
}

/**
 * The ops that bring the editor from showing only `placeholder` to the blocks `ops` puts in an empty
 * document. The placeholder goes, unless a peer stored it: then it stays, with the caret in it, and
 * gets what the peer gave it.
 */
function opsFromPlaceholder(placeholder: Block, ops: readonly Operation[]): Operation[] {
  const { id } = placeholder;
  const at = ops.findIndex((op) => blockIdsNamedBy(op).includes(id));
  if (at === -1) return [...ops, { type: "remove_block", blockId: id }];
  const own = ops[at]!;
  const before = ops.slice(0, at);
  if (own.type !== "insert_block" || own.block.id !== id || own.parentId !== null || own.block.content === undefined || own.block.extra !== undefined || before.some((op) => op.type !== "insert_block")) {
    return [{ type: "remove_block", blockId: id }, ...ops];
  }
  // It stays last while the blocks before it come in, so their indices hold.
  const last = before.filter((op) => op.type === "insert_block" && op.parentId === null).length;
  const { type, attrs, content, suggestion } = own.block;
  const changes: Operation[] = [];
  if (own.index !== last) changes.push({ type: "move_block", blockId: id, parentId: null, index: own.index, from: { parentId: null, index: last } });
  const previous = { blockType: placeholder.type, ...attrsField(placeholder.attrs) };
  if (type !== placeholder.type || !isSameJson(attrs ?? {}, placeholder.attrs ?? {})) changes.push({ type: "set_block", blockId: id, blockType: type, attrs: attrs ?? {}, previous });
  if (suggestion !== undefined) changes.push({ type: "set_block", blockId: id, suggestion, previous: { blockType: type, ...attrsField(attrs) } });
  if (content.length > 0) changes.push({ type: "insert_inline", blockId: id, offset: 0, inlines: content });
  return [...before, ...changes, ...ops.slice(at + 1)];
}

/** Whether a text change added or removed a block boundary (rather than only changing content). */
function boundariesChanged(change: TextChange): boolean {
  const tokens = new Set<string>();
  for (const segment of change.consumed) if (segment.boundary !== null) tokens.add(segment.boundary.token);
  let rebuiltWithBoundary = 0;
  for (const segment of change.rebuilt.keys()) {
    if (segment.boundary === null) continue;
    if (!tokens.has(segment.boundary.token)) return true;
    rebuiltWithBoundary++;
  }
  return rebuiltWithBoundary !== tokens.size;
}

/**
 * Binds a Y.Doc to an editor. The editor's Doc must equal `readDoc(ydoc)` at this moment.
 * Local changes go in through `applyOperations`; every other change to the Y.Doc comes out as
 * a transaction (`addToHistory: false`) through `onRemoteTransaction`; apply it with
 * `editor.applyRemote(transaction)` or `applyTransaction(state, transaction, { origin: "remote" })`.
 * `bindEditor` does both directions for an editor.
 */
export function bindYDoc(ydoc: Y.Doc, options: BindingOptions): YDocBinding {
  const storedEntries = blocksOf(ydoc);
  /** Where each block shows text that no entry claims (see joined-text.ts). */
  let homes = new Map<BlockId, TextPlace>();
  const isHiddenJoin = (id: BlockId): boolean => isJoined(storedEntries.get(id)) && !homes.has(id);
  const isGone = (id: BlockId): boolean => isHiddenJoin(id) || isRemovedContainer(storedEntries.get(id));
  /** The stored blocks, without removed containers. One joined into another counts only while it shows text of its own. */
  const entries = {
    get: (id: BlockId): Y.Map<unknown> | undefined => (isGone(id) ? undefined : storedEntries.get(id)),
    has: (id: BlockId): boolean => storedEntries.has(id) && !isGone(id),
    set: (id: BlockId, entry: Y.Map<unknown>): void => void storedEntries.set(id, entry),
    delete: (id: BlockId): void => storedEntries.delete(id),
    keys: (): IterableIterator<BlockId> => storedEntries.keys(),
  };
  const textsMap = textsOf(ydoc);
  const encoding = markEncodingFor(options.schema);
  const remoteActor = options.remoteActor ?? defaultRemoteActor;
  const textCapacity = options.textCapacity ?? defaultTextCapacity;
  /** This binding's own, and those whose changes the editor got with an earlier one (see `afterTransaction`). */
  const heardTransactions = new WeakSet<Y.Transaction>();
  /** What each text event changed, worked out while its transaction's observers ran. */
  const textDeltas = new WeakMap<Y.YTextEvent, DeltaOp[]>();
  // Review marks are records by character id (review-records.ts); the index is rebuilt after they change.
  const reviewRecords = reviewMarksOf(ydoc);
  let reviewIndex: ReviewIndex | null = null;
  const currentReviewIndex = (): ReviewIndex => (reviewIndex ??= ReviewIndex.build(reviewRecords));
  // For each client, the clock past the last of its ids a record names. Only a broken or hostile
  // peer names ids that don't exist yet; text this client writes there is cleared of them.
  const reviewReach = new Map<number, number>();
  const noteReach = (value: unknown): ReviewRecord | undefined => {
    const record = readRecord(value);
    for (let i = 0; record !== undefined && i < record.runs.length; i += 3) {
      const client = record.runs[i]!;
      reviewReach.set(client, Math.max(reviewReach.get(client) ?? 0, record.runs[i + 1]! + record.runs[i + 2]!));
    }
    return record;
  };
  for (const value of reviewRecords) noteReach(value);

  // Every stored block, shown or not.
  const positions = new Map<BlockId, StoredPosition>();
  /** Where the removed containers were (see placement.ts). */
  const removedPlaces = new Map<BlockId, StoredPosition>();
  /** Those of them that blocks were stored under. */
  const occupied = new Set<BlockId>();
  const storedChildren = new Map<BlockId | null, Set<BlockId>>();
  const typesAndAttrs = new Map<BlockId, TypeAndAttrs>();
  /** The type and attrs the editor shows, for the blocks it shows in another form than stored. */
  const shownTypes = new Map<BlockId, TypeAndAttrs>();
  /** How the editor shows the text of the blocks that can't have all of theirs. */
  const limitedTexts = new Map<BlockId, LimitedText>();
  /** For a remote join of blocks whose text shows in another form: where the joined text starts, as stored, and its form. */
  const joinedTexts = new WeakMap<Operation, { readonly at: number; readonly text: LimitedText | undefined }>();
  // The pending suggestion (`Block.suggestion`) of each stored block as last seen (undefined: none),
  // with the entry it was read from: a re-inserted block's new entry is read afresh.
  const suggestions = new Map<BlockId, { readonly entry: Y.Map<unknown>; readonly suggestion: BlockSuggestion | undefined }>();
  const suggestionOf = (id: BlockId): BlockSuggestion | undefined => suggestions.get(id)?.suggestion;
  // Where each stored text block's entry says its content is.
  const places = new Map<BlockId, TextPlace>();
  // Stored blocks split off another, which sort by their text; and the sort keys of those shown.
  const sortingByText = new Set<BlockId>();
  const textSortKey = new Map<BlockId, string>();
  // Shared texts whose blocks changed place or key during the current local operation, the blocks
  // that changed, and where in each text the operation's edits rewrote segments (see `settleSortKeys`).
  let restacked = new Set<string>();
  let restackedBlocks = new Set<BlockId>();
  let editedRuns = new Map<string, EditedRun[]>();
  // For each shared text, the blocks shown in it as its sort keys were last worked out (see `sortText`).
  const chainLinks = new Map<string, Map<BlockId, ChainLink>>();
  // Every shared text as segments. Local edits update them as they write; remote ones from Yjs events.
  const sharedTexts = new Map<string, SharedText>();
  const byYText = new Map<Y.Text, SharedText>();
  const register = (key: string, text: Y.Text, segments: SegmentedText): SharedText => {
    const shared = { key, text, segments };
    sharedTexts.set(key, shared);
    byYText.set(text, shared);
    return shared;
  };
  for (const [key, text] of textsMap) {
    // A peer can put anything in the map; only Y.Texts hold content.
    if (text instanceof Y.Text) register(key, text, SegmentedText.from(readContent(text, currentReviewIndex())));
  }
  const positionOf = (id: BlockId): StoredPosition | undefined => positions.get(id) ?? removedPlaces.get(id);
  /** Stored blocks whose kind is missing or not their type's: what they hold decides it (see `kindByContent`). */
  const inDoubt = new Set<BlockId>();
  const noteKind = (id: BlockId): void => {
    const entry: unknown = entries.get(id);
    if (entry instanceof Y.Map && isKindInDoubt(entry, options.schema)) inDoubt.add(id);
    else inDoubt.delete(id);
  };
  const kindNow = (id: BlockId): BlockKind => {
    const entry = entries.get(id)!;
    return inDoubt.has(id) ? kindByContent(entry, options.schema, segmentOf(id) !== undefined, (storedChildren.get(id)?.size ?? 0) > 0) : readKind(entry);
  };
  /** The kind each shown block has in the editor. */
  const shownKinds = new Map<BlockId, BlockKind>();
  const isKindChanged = (id: BlockId): boolean => shownParent.has(id) && shownKinds.has(id) && entries.has(id) && shownKinds.get(id) !== kindNow(id);
  /** The blocks shown after the one they are stored under, which can't hold them, by that one. */
  const shownAfter = new Map<BlockId, BlockId>();
  /** Stored blocks whose id the engine refuses. */
  const refused = new Set<BlockId>();
  const canHoldBlocks = (id: BlockId): boolean => kindNow(id) === "container";
  const needsStoredChild = (id: BlockId): boolean => entries.has(id) && canHoldBlocks(id) && isContainerType(readType(entries.get(id)!), options.schema);
  /** The blocks stored right under a removed container: put there by someone who didn't know. */
  const strays = (): BlockId[] => {
    const found: BlockId[] = [];
    for (const id of occupied) {
      const below = storedChildren.get(id);
      if (below === undefined || below.size === 0) occupied.delete(id);
      else for (const child of below) found.push(child);
    }
    return found;
  };
  /** The removed containers that give those blocks their place: the ones they are in, and those around them. */
  const placesOfStrays = (): Set<BlockId> => {
    const found = new Set(occupied);
    for (const id of found) {
      const parent = removedPlaces.get(id)?.parent;
      if (parent !== undefined && parent !== null && removedPlaces.has(parent)) found.add(parent);
    }
    return found;
  };
  const removedContainers: RemovedContainers = {
    has: (id) => removedPlaces.has(id),
    strays,
    hasContent: (id) => hasOwnContent(kindNow(id), typeAndAttrsOf(id).type, lineLength(id), options.schema),
    takes: (holder, id) => isChildAllowed(options.schema ?? defaultSchemaSpec, typeAndAttrsOf(holder).type, typeAndAttrsOf(id).type),
  };
  // Which blocks' text is held in other lines (see "Lines whose text is in more than one place"). Worked out again only
  // after a change to what it depends on: `involved` has the blocks with a marker, the ones markers name, and all these
  // are stored under, each with what it was stored under then.
  let isRuleStale = false;
  let involved = new Map<BlockId, BlockId | null | undefined>();
  /** The boundaries of the involved blocks. Their text can come or go without anything else changing, when updates arrive out of order. */
  let involvedTokens = new Set<string>();
  /** The involved blocks whose position was written since. Most are where they were. */
  const repositioned = new Set<BlockId>();
  const isRuleDue = (): boolean => {
    for (const id of repositioned) isRuleStale ||= positionOf(id)?.parent !== involved.get(id);
    repositioned.clear();
    return isRuleStale;
  };
  const setRemovedPlace = (id: BlockId, position: StoredPosition | undefined): void => {
    if (involved.has(id)) repositioned.add(id);
    occupied.delete(id);
    if (position === undefined) {
      // One that is back sorts by its own key again.
      if (removedPlaces.delete(id)) shownAfter.delete(id);
      return;
    }
    removedPlaces.set(id, position);
    if ((storedChildren.get(id)?.size ?? 0) > 0) occupied.add(id);
  };
  /** A placer over the stored state as it is now (make a new one after any change to it). */
  const placerOfStored = (): Placer =>
    createPlacer(positionOf, (parent) => storedChildren.get(parent) ?? [], needsStoredChild, canHoldBlocks, removedPlaces.size === 0 ? undefined : removedContainers);
  // The tree as the editor's Doc has it: placement and sorted siblings of every shown block.
  const shownParent = new Map<BlockId, BlockId | null>();
  const shownSibling = new Map<BlockId, Sibling>();
  const childrenOf = new Map<BlockId | null, Sibling[]>();
  // Shown at the top level only because a parent cycle was broken there.
  const hoisted = new Set<BlockId>();

  /** Text typed in held blocks that someone removed at the same time, by the ids it is held under (see line-places.ts). */
  let remnants: ReadonlyMap<BlockId, TextPlace> = new Map();
  /** The same ids by the boundary their text is under. */
  let remnantOwners: ReadonlyMap<string, BlockId> = new Map();
  /** The segment holding a block's content: the one its entry names. */
  const segmentOf = (id: BlockId): Located | undefined => {
    const remnant = remnants.size === 0 ? undefined : remnants.get(id);
    if (remnant !== undefined) {
      const shared = sharedTexts.get(remnant.text);
      const segment = shared?.segments.segmentOf(remnant.token);
      return shared !== undefined && segment !== undefined ? { shared, segment } : undefined;
    }
    const place = places.get(id);
    const shared = place === undefined ? undefined : sharedTexts.get(place.text);
    const segment = shared?.segments.segmentOf(place!.token);
    return shared !== undefined && segment !== undefined && ownerOf(segment) === id ? { shared, segment } : undefined;
  };
  /** Blocks that show the text of a boundary that names another block, by its token (see joined-text.ts). */
  const guests = new Map<string, BlockId>();
  /** What `guests` held before the current remote change, for the tokens it changed. */
  const guestsBefore = new Map<string, BlockId | undefined>();
  const setGuest = (token: string, id: BlockId | undefined): void => {
    if (!guestsBefore.has(token)) guestsBefore.set(token, guests.get(token));
    if (involvedTokens.has(token) && guests.get(token) !== id) isRuleStale = true;
    if (id === undefined) guests.delete(token);
    else guests.set(token, id);
  };
  /** The block a segment belongs to, whether it is shown or not. */
  const ownerOf = ({ boundary }: Segment): BlockId | undefined => {
    if (boundary === null) return undefined;
    const owner = guests.get(boundary.token) ?? boundary.block;
    return remnantOwners.size === 0 || places.get(owner)?.token === boundary.token ? owner : (remnantOwners.get(boundary.token) ?? owner);
  };
  /** Whether the block a segment belongs to names it (otherwise no block shows it). */
  const isLive = (segment: Segment): boolean => segment.boundary !== null && (places.get(ownerOf(segment)!)?.token === segment.boundary.token || remnants.has(ownerOf(segment)!));

  /** `claimantOf` for the entries as they are now, until `entriesChange`: many entries can name one long segment. */
  let claimants = new Map<Segment, BlockId | undefined>();
  const claimantIn = (segment: Segment): BlockId | undefined => {
    if (!claimants.has(segment)) claimants.set(segment, claimantOf(segment, storedText));
    return claimants.get(segment);
  };
  const entriesChange = (): void => {
    if (claimants.size > 0) claimants = new Map();
  };

  const setPlace = (id: BlockId, place: TextPlace | undefined): void => {
    const before = places.get(id);
    if (before !== undefined) {
      toReview.set(before.token, before.text);
      if (guests.get(before.token) === id) setGuest(before.token, undefined);
    }
    const isMoved = before?.token !== place?.token || before?.text !== place?.text;
    if (isMoved && (involved.has(id) || [before, place].some((each) => each !== undefined && (markers.has(each.token) || involvedTokens.has(each.token))))) isRuleStale = true;
    if (place === undefined) return void places.delete(id);
    places.set(id, place);
    toReview.set(place.token, place.text);
    const segment = sharedTexts.get(place.text)?.segments.segmentOf(place.token);
    if (segment === undefined || segment.boundary?.block === id) return;
    if (homes.has(id) || claimantIn(segment) === id) setGuest(place.token, id);
  };

  /** What a block's entry says about its text; while its place is on its way, the last one seen. */
  const storedText = (id: BlockId): StoredText | undefined => {
    const stored = readStoredText(storedEntries.get(id));
    if (stored === undefined || stored.place !== undefined || !isHoldingUpdates()) return stored;
    return { ...stored, place: places.get(id) };
  };
  /** Boundaries whose text may have become loose, or no longer be, with the shared text each is in. */
  const toReview = new Map<string, string>();
  /** Boundaries with text that no entry claims. */
  const looseTokens = new Map<string, string>();
  /** The blocks that loose text names: they may show it. */
  let named = new Set<BlockId>();
  /** Where the entries of blocks that show loose text, though they aren't joined, say their own text is: another block shows that. */
  let handedOver = new Map<BlockId, TextPlace>();
  /**
   * Works out again which blocks show loose text, or text at another block's boundary, after a change to the
   * blocks `ids`. Returns those for which that changed.
   */
  const settleHomes = (ids: Iterable<BlockId>): BlockId[] => {
    let isChanged = false;
    /** An entry can come to be the one that has a text by itself, when that of the block at its boundary goes. */
    const handed = new Set<BlockId>();
    if (handedOver.size > 0) {
      for (const id of ids) {
        const place = handedOver.get(id);
        if (place !== undefined) toReview.set(place.token, place.text);
      }
    }
    for (const [token, key] of toReview) {
      const segment = sharedTexts.get(key)?.segments.segmentOf(token);
      const claimant = segment === undefined ? undefined : claimantOf(segment, storedText);
      const isNowLoose = claimant === undefined && segment !== undefined && segment.boundary !== null && segment.length > 0;
      const guest = guests.get(token);
      if (claimant !== undefined && claimant !== (guest ?? segment!.boundary!.block)) {
        handed.add(claimant);
        if (guest !== undefined) handed.add(guest);
      }
      isChanged ||= isNowLoose || looseTokens.has(token);
      if (isNowLoose) looseTokens.set(token, key);
      else looseTokens.delete(token);
    }
    toReview.clear();
    if (!isChanged && named.size > 0) for (const id of ids) isChanged ||= named.has(id);
    if (!isChanged) return [...handed];
    named = new Set();
    const loose: LooseText[] = [];
    for (const [token, key] of looseTokens) {
      const segments = sharedTexts.get(key)?.segments;
      const segment = segments?.segmentOf(token);
      if (segment === undefined || !isLoose(segment, storedText)) looseTokens.delete(token);
      else {
        loose.push({ text: key, segment, ordinal: segments!.ordinal(segment) });
        named.add(segment.boundary!.block);
        for (const id of segment.named) named.add(id);
      }
    }
    const before = homes;
    for (const id of before.keys()) named.add(id);
    homes = homesOf(loose, storedText, (place) => sharedTexts.get(place.text)?.segments.segmentOf(place.token));
    handedOver = new Map();
    for (const id of homes.keys()) {
      named.add(id);
      const stored = storedText(id);
      if (stored?.isJoined === false && stored.place !== undefined) handedOver.set(id, stored.place);
    }
    for (const id of [...before.keys(), ...homes.keys()]) if (before.get(id)?.token !== homes.get(id)?.token) handed.add(id);
    return [...handed];
  };

  /** The lines this copy took out while keeping text on its way. Others can also show again with their own text, when someone's undo put that back. */
  const removedKeepingText = new Set<BlockId>();

  /** Whether all the text a block shows was typed in it after this copy took its own out. */
  const hasOnlyLateText = (id: BlockId): boolean => {
    if (!removedKeepingText.has(id)) return false;
    const home = homes.get(id);
    const segment = home === undefined ? undefined : sharedTexts.get(home.text)?.segments.segmentOf(home.token);
    return segment !== undefined && isJoined(storedEntries.get(id));
  };

  /** The block with the lines that only have late text empty. Adds the ops that put that text in to `typed`. */
  const withoutLateText = (block: Block, typed: Operation[]): Block => {
    if (block.children) return { ...block, children: block.children.map((child) => withoutLateText(child, typed)) };
    if (!block.content?.length || !hasOnlyLateText(block.id)) return block;
    typed.push({ type: "insert_inline", blockId: block.id, offset: 0, inlines: block.content });
    return { ...block, content: [] };
  };

  /** Before a local change to a block that shows loose text: its entry claims that text, as an ordinary block's does. */
  const claimText = (id: BlockId): void => {
    const home = homes.get(id);
    if (home === undefined || !shownParent.has(held.lineOf(id))) return;
    // Its text can be where the entry of a block that shows other text still points.
    const segment = sharedTexts.get(home.text)?.segments.segmentOf(home.token);
    const claimant = segment === undefined ? undefined : claimantOf(segment, storedText);
    homes.delete(id);
    if (claimant !== undefined && claimant !== id) claimText(claimant);
    const entry = storedEntries.get(id)!;
    writeTextPlace(entry, home);
    if (entry.has(field.joined)) {
      entry.delete(field.joined);
      // From a join at the same time as the one that copied its text: it would count again.
      if (entry.has(field.joinedAt)) entry.delete(field.joinedAt);
    }
    looseTokens.delete(home.token);
  };
  const rankOf = (id: BlockId): { text: string; ordinal: number } | undefined => {
    const found = segmentOf(id);
    return found === undefined ? undefined : { text: found.shared.key, ordinal: found.shared.segments.ordinal(found.segment) };
  };

  // ---- Lines whose text is in more than one place (see line-places.ts) ---------------------------
  //
  // A held block keeps its `places`, so its segment stays its own. Its position is among `removedPlaces`: it has no
  // line, and what is stored under it goes where it was.

  /** The boundaries whose segment has a marker that holds a block, with the shared text each is in. Nearly always none. */
  const markers = new Map<string, string>();
  let held: HeldTexts = nothingHeld;
  /** Whether any text can be held. Without markers this one check is all that lines in more than one place cost. */
  const hasMarkers = (): boolean => markers.size > 0 || held !== nothingHeld;
  const noteMarkers = (key: string, consumed: ReadonlySet<Segment>, built: readonly Segment[]): void => {
    if (options.showsHeldText !== true) return;
    isRuleStale ||= !isSameHolds(consumed, built, involvedTokens);
    if (markers.size > 0) for (const { boundary } of consumed) if (boundary !== null) markers.delete(boundary.token);
    for (const { boundary, holds } of built) if (holds.length > 0 && boundary !== null) markers.set(boundary.token, key);
    // Of segments with one token the first counts. It can be one this change left as it was.
    if (markers.size === 0) return;
    for (const { boundary } of consumed) if (boundary !== null && (sharedTexts.get(key)?.segments.segmentOf(boundary.token)?.holds.length ?? 0) > 0) markers.set(boundary.token, key);
  };
  const shownSegmentOf = (id: BlockId): Segment | undefined => segmentOf(id)?.segment;
  /** The rule for what is stored now. Costs about as many steps as there are markers. */
  const heldNow = (): HeldTexts => {
    isRuleStale = false;
    repositioned.clear();
    involved = new Map();
    involvedTokens = new Set();
    remnants = remnantOwners = new Map();
    if (markers.size === 0) return nothingHeld;
    const left = new Map<BlockId, TextPlace>();
    const seen = new Set<BlockId>();
    for (const [token, key] of markers) {
      for (const { place } of sharedTexts.get(key)?.segments.segmentOf(token)?.holds ?? []) {
        if (place === undefined || seen.has(remnantId(place))) continue;
        seen.add(remnantId(place));
        involvedTokens.add(place.token);
        const segment = sharedTexts.get(place.text)?.segments.segmentOf(place.token);
        if (segment !== undefined && claimantOf(segment, storedText) === undefined && !isLive(segment)) left.set(remnantId(place), place);
      }
    }
    remnants = left;
    remnantOwners = new Map([...left].map(([id, { token }]) => [token, id]));
    const involve = (id: BlockId): void => {
      for (let at: BlockId | null | undefined = id; at !== undefined && at !== null && !involved.has(at); ) {
        const parent: BlockId | null | undefined = positionOf(at)?.parent;
        involved.set(at, parent);
        at = parent;
      }
    };
    const found: { id: BlockId; key: string; ordinal: number }[] = [];
    for (const [token, key] of markers) {
      involvedTokens.add(token);
      const segments = sharedTexts.get(key)?.segments;
      const segment = segments?.segmentOf(token);
      const id = segment && ownerOf(segment);
      if (id !== undefined) involve(id);
      for (const { block } of segment?.holds ?? []) involve(block);
      if (id !== undefined && shownSegmentOf(id) === segment) found.push({ id, key, ordinal: segments!.ordinal(segment!) });
    }
    found.sort((a, b) => (a.key === b.key ? a.ordinal - b.ordinal : a.key < b.key ? -1 : 1));
    for (const id of involved.keys()) if (places.has(id)) involvedTokens.add(places.get(id)!.token);
    const unheld = createPlacer(positionOf);
    const now = heldTexts(
      found.map(({ id }) => id),
      {
        segmentOf: shownSegmentOf,
        joinedAt: (id) => readJoinedAt(storedEntries.get(id)),
        hasPlace: (id) => unheld.placementOf(id).isShown,
        remnantAt: ({ place }) => (place !== undefined && left.has(remnantId(place)) ? remnantId(place) : undefined),
      },
    );
    // What no line shows is hidden text like any other.
    remnants = new Map([...left].filter(([id]) => now.holderOf.has(id)));
    remnantOwners = new Map([...remnants].map(([id, { token }]) => [token, id]));
    return now;
  };
  /** Takes the place of a block that is held now. */
  const hide = (id: BlockId): void => {
    const position = positions.get(id);
    if (position === undefined) return;
    setRemovedPlace(id, position);
    storedChildren.get(position.parent)?.delete(id);
    positions.delete(id);
    for (const known of [shownTypes, limitedTexts, textSortKey, shownKinds, shownAfter, sharedKeys]) known.delete(id);
  };
  /** The parts of a shown block's line. */
  const partsNow = (id: BlockId): LinePart[] => {
    const segment = shownSegmentOf(id);
    return segment === undefined ? [] : lineParts(id, segment, held, shownSegmentOf);
  };
  const lengthOf = (parts: readonly { readonly from: number; readonly to: number }[]): number => parts.reduce((length, { from, to }) => length + to - from, 0);
  /** How much text a block's line has. */
  const lineLength = (id: BlockId): number => (held.isHolding(id) ? lengthOf(partsNow(id)) : (shownSegmentOf(id)?.length ?? 0));
  /** The blocks whose text a block's line shows, without itself. */
  const heldIn = (id: BlockId): BlockId[] => (held.isHolding(id) ? [...new Set(partsNow(id).map(({ block }) => block))].filter((block) => block !== id) : []);

  const setStored = (id: BlockId, position: StoredPosition | undefined): void => {
    const before = positions.get(id);
    if (involved.has(id)) repositioned.add(id);
    if (before !== undefined) storedChildren.get(before.parent)?.delete(id);
    const text = places.get(id)?.text;
    if (text !== undefined) restacked.add(text);
    restackedBlocks.add(id);
    if (position === undefined) {
      positions.delete(id);
      typesAndAttrs.delete(id);
      shownTypes.delete(id);
      limitedTexts.delete(id);
      suggestions.delete(id);
      setPlace(id, undefined);
      sortingByText.delete(id);
      textSortKey.delete(id);
      inDoubt.delete(id);
      shownKinds.delete(id);
      // A removed container still gives the lines typed in it their place, also when only its suggestion changed.
      if (!removedPlaces.has(id)) shownAfter.delete(id);
      sharedKeys.delete(id);
      return;
    }
    positions.set(id, position);
    let siblings = storedChildren.get(position.parent);
    if (siblings === undefined) storedChildren.set(position.parent, (siblings = new Set()));
    siblings.add(id);
    if (position.parent !== null && removedPlaces.has(position.parent)) occupied.add(position.parent);
  };

  /** Blocks read with a key missing while the Y.Doc held updates back: read again once it holds none. */
  const readWhileWaiting = new Set<BlockId>();
  /** Whether Yjs holds updates back, because they arrived before one they depend on. */
  const isHoldingUpdates = (): boolean => ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null;

  const readStored = (id: BlockId): void => {
    const entry = entries.get(id);
    readWhileWaiting.delete(id);
    refused.delete(id);
    const stored = storedEntries.get(id);
    // Of the blocks with a removed place, only held ones have text. One can be held no longer by now.
    const heldPosition = places.has(id) ? removedPlaces.get(id) : undefined;
    if (!isRemovedContainer(stored)) setRemovedPlace(id, undefined);
    else if (stored.has(field.parent) || !isHoldingUpdates()) setRemovedPlace(id, stored.has(field.parent) && isBlockId(id) ? { parent: readParent(stored), order: readOrder(stored) } : undefined);
    // A peer can put anything in the map; only Y.Maps are blocks.
    if (!(entry instanceof Y.Map)) return setStored(id, undefined);
    if (!isBlockId(id)) {
      if (entry.has(field.parent)) refused.add(id);
      return setStored(id, undefined);
    }
    // An update that arrives before one it depends on can delete a key's old value while its new
    // value waits, so a key can be missing for a while. Keep the last value seen until it lands.
    // With nothing held back the key was deleted (a server restore does that): read as it is (#627).
    const isWaiting = isHoldingUpdates();
    const known = isWaiting ? (positions.get(id) ?? heldPosition) : undefined;
    // A block without its parent (always stored, null at the top) is not placed until it lands.
    if (known === undefined && !entry.has(field.parent)) return setStored(id, undefined);
    if (isWaiting && keptFields.some((name) => !entry.has(name))) readWhileWaiting.add(id);
    const parent = entry.has(field.parent) || known === undefined ? readParent(entry) : known.parent;
    const order = entry.has(field.order) || known === undefined ? readOrder(entry) : known.order;
    setStored(id, { parent, order });
    noteKind(id);
    if (readSortsByText(entry)) sortingByText.add(id);
    else sortingByText.delete(id);
    const place = entry.has(field.boundary) || !isWaiting || !places.has(id) ? readTextPlace(entry) : places.get(id);
    setPlace(id, readKind(entry) === "text" || inDoubt.has(id) ? (homes.get(id) ?? place) : undefined);
    const typed = isWaiting ? typesAndAttrs.get(id) : undefined;
    typesAndAttrs.set(id, {
      type: entry.has(field.type) || typed === undefined ? readType(entry) : typed.type,
      attrs: entry.has(field.attrs) || typed === undefined ? readAttrs(entry) : typed.attrs,
    });
    // Clearing stores null, so here too a key missing meanwhile keeps the last value: a waiting
    // suggestion would otherwise read as accepted (#614).
    const seen = isWaiting ? suggestions.get(id) : undefined;
    const suggestion = entry.has(field.suggestion) || seen?.entry !== entry ? readSuggestion(entry) : seen.suggestion;
    suggestions.set(id, { entry, suggestion });
    if (held.holderOf.has(id)) hide(id);
  };

  const forms = shownFormsOf(options.schema);
  const removedForms = new Map<BlockId, RemovedForm>();

  /** Type and attrs of a shown block, as the editor's Doc has them. */
  const shownTypeOf = (id: BlockId): TypeAndAttrs => shownTypes.get(id) ?? typeAndAttrsOf(id);

  /** Everything a text block holds, also what the editor can't show in it. */
  const storedContentOf = (id: BlockId): Inline[] => {
    const segment = shownSegmentOf(id);
    return segment === undefined || !held.isHolding(id) ? segmentInlines(segment, encoding) : unitInlines(lineUnits(id, segment, held, shownSegmentOf), encoding);
  };

  /** Type and attrs of a shown block as stored, or as last seen while they are on their way. */
  const typeAndAttrsOf = (id: BlockId): TypeAndAttrs => typesAndAttrs.get(id) ?? { type: "", attrs: undefined };

  /**
   * Blocks a local operation of the current batch gave attrs that are stored otherwise (see
   * `readPeerAttrs`), with the type and attrs the editor's Doc has for them. After the batch the
   * editor gets the stored ones, so it reads what its peers read (#184).
   */
  const editorTypesAndAttrs = new Map<BlockId, TypeAndAttrs>();

  /** Records the type and attrs a local operation gave a block; its attrs are kept as stored. */
  const storeTypeAndAttrs = (id: BlockId, type: string, attrs: Attrs | undefined): void => {
    const stored = readPeerAttrs(attrs);
    typesAndAttrs.set(id, { type, attrs: stored });
    noteKind(id);
    if (isSameJson(attrs ?? {}, stored ?? {})) editorTypesAndAttrs.delete(id);
    else editorTypesAndAttrs.set(id, { type, attrs });
  };

  /**
   * Whether a shown block's entry has no stored type and the editor shows it with none: the
   * binding never saw its type, because a peer's type for it is still waiting for an earlier update.
   */
  const isTypeUnseen = (id: BlockId): boolean => entries.get(id)?.has(field.type) === false && typeAndAttrsOf(id).type === "";

  /**
   * Blocks a local operation of the current batch gave a suggestion that is stored otherwise (see
   * `readPeerSuggestion`: one that isn't valid is stored as none), with the suggestion the editor's
   * Doc has for them. After the batch the editor gets the stored one, as for attrs (#184).
   */
  const editorSuggestions = new Map<BlockId, BlockSuggestion | undefined>();

  /** Records the suggestion a local operation gave a block, now written to its entry. */
  const storeSuggestion = (id: BlockId, entry: Y.Map<unknown>, editor: BlockSuggestion | undefined): void => {
    const stored = readSuggestion(entry);
    suggestions.set(id, { entry, suggestion: stored });
    if (isSameJson(editor ?? null, stored ?? null)) editorSuggestions.delete(id);
    else editorSuggestions.set(id, editor);
  };

  /** Split-off blocks stored with no type, by the block they were split from (see split_block). */
  const awaitingType = new Map<BlockId, { source: BlockId; attrs: Attrs | undefined }>();

  /**
   * Blocks removed locally while their type waited for an earlier update, with the type they showed
   * and the one that was on its way: it would land in the removed entry and be lost. Undo inserts
   * such a block with the type it showed; `writeEntry` stores the waiting one instead (#736), if
   * it fits where the block comes back (see `typeToStore`).
   */
  const waitingTypes = new Map<BlockId, { readonly shown: string; readonly waiting: TypeAndAttrs }>();
  /** What the Y.Doc holds back, read at most once in a local batch, and only when it removes such a block. */
  let heldBack: ReturnType<typeof heldBackValues> | undefined;
  /** Blocks stored with another type than the editor's in the current local batch: read again after it. */
  const storedOtherwise = new Set<BlockId>();

  const noteWaitingType = (id: BlockId): void => {
    const entry = entries.get(id)!;
    if (entry.has(field.type)) {
      // Removed again (redo). An undo may still insert it with no type: that then means its latest one.
      const stored = typeAndAttrsOf(id);
      if (waitingTypes.get(id)?.shown !== "") waitingTypes.delete(id);
      else if (stored.type !== "") waitingTypes.set(id, { shown: "", waiting: stored });
      return;
    }
    if (!isHoldingUpdates()) return;
    heldBack ??= heldBackValues(ydoc);
    const type = heldBack(entry, field.type);
    if (typeof type !== "string" || type === "") return;
    const attrs = entry.has(field.attrs) ? readAttrs(entry) : attrsFromStored(heldBack(entry, field.attrs));
    waitingTypes.set(id, { shown: typeAndAttrsOf(id).type, waiting: { type, attrs } });
  };

  /** The attrs a block of `type` starts with: the schema's defaults. */
  const defaultAttrsOf = (type: string): Attrs => {
    const specs = options.schema !== undefined && Object.hasOwn(options.schema.blocks, type) ? options.schema.blocks[type]!.attrs : undefined;
    const attrs: Record<string, JsonValue> = {};
    for (const [name, spec] of Object.entries(specs ?? {})) if (spec.default !== undefined) attrs[name] = spec.default;
    return attrs;
  };

  /**
   * The type a split-off block gets when its original cannot give it one: the schema's default
   * block type if `parentType` (null: the top level) allows it, else the first text block type
   * it allows, else none (the block stays as it is). With no schema, none.
   */
  const fallbackTypeFor = (parentType: string | null): string | undefined => {
    const schema = options.schema;
    if (schema === undefined) return undefined;
    if (allowsChild(parentType, schema.defaultBlock)) return schema.defaultBlock;
    const candidates = parentType === null ? schema.topLevel : Object.hasOwn(schema.blocks, parentType) ? (schema.blocks[parentType]!.children ?? []) : [];
    return candidates.find((name) => Object.hasOwn(schema.blocks, name) && schema.blocks[name]!.kind === "text");
  };

  /**
   * Gives each split-off block waiting for a type the type and attrs its original has now stored,
   * and returns the `set_block` that brings the editor in step. A block whose type came from
   * somewhere else (a peer's or a local change) or that is gone stops waiting. When the original
   * is gone (merged or removed) or its type does not fit where the split-off block is shown, the
   * block gets the schema's default block type instead, or the first text type its parent allows
   * when that parent refuses the default (with no schema, or no such type, it stays as it is).
   */
  const settleAwaitingTypes = (): Operation[] => {
    const ops: Operation[] = [];
    for (const [id, { source, attrs }] of [...awaitingType]) {
      const entry = entries.get(id);
      const stored: unknown = entries.get(source);
      const from = stored instanceof Y.Map ? (stored as Y.Map<unknown>) : undefined;
      if (!(entry instanceof Y.Map) || entry.has(field.type)) {
        awaitingType.delete(id);
        continue;
      }
      if (!shownParent.has(id)) continue;
      if (from !== undefined && !from.has(field.type)) continue;
      awaitingType.delete(id);
      const parent = shownParent.get(id) ?? null;
      let type: string;
      let nextAttrs: Attrs | undefined;
      if (from !== undefined && allowsChild(parent === null ? null : typeAndAttrsOf(parent).type, readType(from))) {
        type = readType(from);
        nextAttrs = attrs !== undefined ? readPeerAttrs(attrs) : readAttrs(from);
      } else {
        const fallback = fallbackTypeFor(parent === null ? null : typeAndAttrsOf(parent).type);
        if (fallback === undefined) continue;
        type = fallback;
        nextAttrs = defaultAttrsOf(type);
      }
      const before = typeAndAttrsOf(id);
      ydoc.transact((transaction) => {
        heardTransactions.add(transaction);
        writeTypeAndAttrs(entry, type, nextAttrs);
      }, null);
      typesAndAttrs.set(id, { type, attrs: nonEmpty(nextAttrs) });
      noteKind(id);
      ops.push({ type: "set_block", blockId: id, blockType: type, attrs: nextAttrs ?? {}, previous: { blockType: before.type, ...attrsField(before.attrs) } });
    }
    return ops;
  };

  /** Whether the schema lets a block of `parentType` (null: the top level) hold a `childType`. Types it doesn't know hold and go anywhere. */
  const allowsChild = (parentType: string | null, childType: string): boolean => isChildAllowed(options.schema, parentType, childType);

  const hasShownChild = (id: BlockId): boolean => (childrenOf.get(id)?.length ?? 0) > 0;

  /**
   * A shown block whose stored type is missing (a peer's newer type waits for an earlier update,
   * see readStored) keeps its last type only while that type fits its shown parent and children, and
   * a container type while it has a shown child. Otherwise it shows as stored, with no type, which the
   * editor takes anywhere and with no children. Checks the blocks among `changed`, their parents and
   * their children, and the blocks in `left` (parents a block left) that have no child any more;
   * returns the type each one showed before.
   */
  const settleUntyped = (changed: Iterable<BlockId>, left: Iterable<BlockId>): Map<BlockId, TypeAndAttrs> => {
    const candidates = new Set<BlockId>();
    const consider = (id: BlockId): void => {
      if (shownParent.has(id) && entries.get(id)?.has(field.type) === false) candidates.add(id);
    };
    for (const id of changed) {
      if (!shownParent.has(id)) continue;
      consider(id);
      const parent = shownParent.get(id) ?? null;
      if (parent !== null) consider(parent);
      for (const child of childrenOf.get(id) ?? []) consider(child.id);
    }
    for (const id of left) if (!hasShownChild(id)) consider(id);
    const depths = new Map<BlockId, number>();
    for (const id of candidates) {
      let depth = 0;
      for (let above = shownParent.get(id) ?? null; above !== null && depth <= MAX_BLOCK_DEPTH; above = shownParent.get(above) ?? null) depth++;
      depths.set(id, depth);
    }
    const settled = new Map<BlockId, TypeAndAttrs>();
    // Parents first: a parent that shows no type takes any child.
    for (const id of [...candidates].sort((a, b) => depths.get(a)! - depths.get(b)!)) {
      const kept = typeAndAttrsOf(id);
      const parent = shownParent.get(id) ?? null;
      const fits =
        (hasShownChild(id) || !isContainerType(kept.type, options.schema)) &&
        allowsChild(parent === null ? null : typeAndAttrsOf(parent).type, kept.type) &&
        (childrenOf.get(id) ?? []).every((child) => allowsChild(kept.type, typeAndAttrsOf(child.id).type));
      if (fits) continue;
      const entry = entries.get(id)!;
      typesAndAttrs.set(id, { type: readType(entry), attrs: readAttrs(entry) });
      settled.set(id, kept);
    }
    return settled;
  };

  const siblingsOf = (parent: BlockId | null): Sibling[] => {
    let list = childrenOf.get(parent);
    if (list === undefined) childrenOf.set(parent, (list = []));
    return list;
  };

  const sortSiblings = (a: Sibling, b: Sibling): number => (comesBefore(a, b, rankOf) ? -1 : comesBefore(b, a, rankOf) ? 1 : 0);

  /** How many siblings come before a block with this order key and id. */
  const insertionIndex = (list: readonly Sibling[], item: Sibling): number => {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (comesBefore(list[mid]!, item, rankOf)) low = mid + 1;
      else high = mid;
    }
    return low;
  };

  const indexOfShown = (id: BlockId): number => {
    const sibling = shownSibling.get(id);
    if (sibling === undefined) throw missingBlock(id);
    const list = siblingsOf(shownParent.get(id) ?? null);
    const index = insertionIndex(list, sibling);
    if (list[index] === sibling) return index;
    const found = list.indexOf(sibling);
    if (found === -1) throw missingBlock(id);
    return found;
  };

  const place = (id: BlockId, parent: BlockId | null, order: SortKey): number => {
    const list = siblingsOf(parent);
    const sibling = { id, order };
    const index = insertionIndex(list, sibling);
    list.splice(index, 0, sibling);
    shownParent.set(id, parent);
    shownSibling.set(id, sibling);
    return index;
  };

  const unplace = (id: BlockId): number => {
    const index = indexOfShown(id);
    siblingsOf(shownParent.get(id) ?? null).splice(index, 1);
    shownParent.delete(id);
    shownSibling.delete(id);
    return index;
  };

  const shownSubtree = (id: BlockId): BlockId[] => {
    const ids = [id];
    for (let i = 0; i < ids.length; i++) for (const child of childrenOf.get(ids[i]!) ?? []) ids.push(child.id);
    return ids;
  };

  /** The key a stored block sorts by among its siblings. */
  const sortKeyOf = (id: BlockId): SortKey => (shownAfter.has(id) ? sharedKeyOf(id) : ownKeyOf(id));
  const ownKeyOf = (id: BlockId): string => textSortKey.get(id) ?? positionOf(id)?.order ?? "";
  /** The keys of blocks shown after another, and of those others, kept so that all blocks after one share its key. */
  const sharedKeys = new Map<BlockId, SharedKey>();
  const sharedKeyOf = (id: BlockId): SharedKey => {
    const other = shownAfter.get(id);
    const after = other === undefined ? undefined : sharedKeyOf(other);
    const order = other === undefined ? ownKeyOf(id) : (positionOf(id)?.order ?? "");
    const known = sharedKeys.get(id);
    if (known !== undefined && known.after === after && known.order === order) return known;
    const key: SharedKey = { order, after };
    sharedKeys.set(id, key);
    return key;
  };

  /**
   * Works out the sort keys of a shared text's blocks that sort by their text (the rule of
   * `textSortKeys`), visiting its segments in text order from ordinal `from`. `parentOf` gives the
   * parent each block is shown under (undefined: not shown); `pin` is as in `textSortKeys`.
   *
   * With a `window` the pass is a local operation's: only the segments in [from, until) changed,
   * and `vanished` are blocks whose segment left the text. The pass goes on past `until` only while
   * a parent's last key differs from the one the text's blocks were last sorted with (`chainLinks`),
   * so splitting or removing blocks in a long text costs about the blocks it changed (#195).
   * Without one, it sorts the whole text.
   */
  const sortText = (
    key: string,
    parentOf: (id: BlockId) => BlockId | null | undefined,
    pin?: (id: BlockId, derived: string) => string | undefined,
    window?: { readonly from: number; readonly until: number; readonly vanished: readonly ChainLink[] },
  ): void => {
    const shared = sharedTexts.get(key);
    if (shared === undefined) return;
    const { segments } = shared;
    const isWhole = window === undefined;
    const old = (isWhole ? undefined : chainLinks.get(key)) ?? new Map<BlockId, ChainLink>();
    const links = isWhole ? new Map<BlockId, ChainLink>() : old;
    chainLinks.set(key, links);
    const from = isWhole ? 0 : window.from;
    const until = isWhole ? segments.segmentCount : window.until;
    // A parent's last key before ordinal `at` (undefined: none), where the pass first meets one of
    // its blocks: nothing of that parent before `at` changed. Read from that block when it was
    // sorted before and no block of that parent left the window (it could have come before);
    // else looked for in the segments before.
    const vanishedParents = new Set((window?.vanished ?? []).map((link) => link.parent));
    const lastBefore = (parent: BlockId | null, at: number, first: ChainLink | undefined): string | undefined => {
      if (first !== undefined && !vanishedParents.has(parent)) return first.before;
      for (let i = at - 1; i >= 0; i--) {
        const { boundary } = segments.at(i)!;
        const link = boundary === null ? undefined : old.get(ownerOf(segments.at(i)!)!);
        if (link !== undefined && link.token === boundary!.token && link.parent === parent) return link.after;
      }
      return undefined;
    };
    // Each parent's last key so far: as now, and as when the text was last sorted (null: not known).
    const lastKey = new Map<BlockId | null, string | undefined>();
    const lastSorted = new Map<BlockId | null, string | undefined | null>();
    const differing = new Set<BlockId | null>();
    const track = (parent: BlockId | null, at: number, first?: ChainLink): void => {
      if (lastKey.has(parent)) return;
      const before = isWhole ? undefined : lastBefore(parent, at, first);
      lastKey.set(parent, before);
      lastSorted.set(parent, before);
    };
    const compare = (parent: BlockId | null): void => {
      if (lastKey.get(parent) === lastSorted.get(parent)) differing.delete(parent);
      else differing.add(parent);
    };
    // Blocks given a key in this pass: a leftover segment of theirs must not clear it.
    const keyed = new Set<BlockId>();
    for (const link of window?.vanished ?? []) if (links.get(link.block) === link) links.delete(link.block);
    for (let i = from; i < segments.segmentCount; i++) {
      if (i === until) {
        // A block whose segment left the text was somewhere in [from, until): what came after it is not known.
        for (const link of window!.vanished) {
          track(link.parent, from);
          lastSorted.set(link.parent, null);
          differing.add(link.parent);
        }
      }
      if (i >= until && differing.size === 0) break;
      const segment = segments.at(i)!;
      const boundary = segment.boundary;
      if (boundary === null) continue;
      const id = ownerOf(segment)!;
      const link = old.get(id);
      const wasSorted = link !== undefined && link.token === boundary.token;
      const isShown = isLive(segment) && positions.has(id) && places.get(id)!.text === key && parentOf(id) !== undefined;
      const parent = isShown ? parentOf(id)! : undefined;
      // Past `until`, only parents whose last key differs need their blocks sorted again.
      if (i >= until && !(wasSorted && differing.has(link.parent)) && !(parent !== undefined && differing.has(parent))) continue;
      if (wasSorted) {
        track(link.parent, i, link);
        lastSorted.set(link.parent, link.after);
        // Set again below when it is still shown (not deleted first: V8 slows down on a Map whose same key is deleted and set over and over).
        if (!isWhole && parent === undefined && links.get(id) === link) links.delete(id);
      }
      if (parent !== undefined) {
        track(parent, i);
        const order = positions.get(id)!.order;
        const before = lastKey.get(parent);
        let after: string | undefined;
        if (!sortingByText.has(id)) {
          after = order;
          textSortKey.delete(id);
        } else {
          const pinned = pin?.(id, before ?? order);
          textSortKey.set(id, pinned ?? before ?? order);
          after = pinned ?? before;
        }
        lastKey.set(parent, after);
        keyed.add(id);
        links.set(id, { block: id, token: boundary.token, parent, before, after });
      } else if (!keyed.has(id) && (places.get(id)?.text ?? key) === key && (isWhole || isLive(segment) || !places.has(id))) {
        // Not shown, or (sorting the whole text) a leftover segment of a block whose shown one may come later.
        textSortKey.delete(id);
      }
      if (wasSorted) compare(link.parent);
      if (parent !== undefined) compare(parent);
    }
  };

  /** Recomputes the sort keys of a whole shared text's blocks. */
  const resortText = (key: string, parentOf: (id: BlockId) => BlockId | null | undefined): void => sortText(key, parentOf);

  /** The parent each block is placed under by `placer` (undefined: not shown, or by the block it is shown after). */
  const placedParentIn = (placer: Placer) => (id: BlockId): BlockId | null | undefined => {
    const placement = placer.placementOf(id);
    return placement.isShown && placement.after === undefined ? placement.parent : undefined;
  };

  /**
   * Where in a shared text the current local operation changed blocks: from the first to the last
   * segment its edits rewrote or its changed blocks sit in, and the changed blocks whose segment
   * left the text. Null when it cannot tell (then the whole text is sorted again).
   */
  const changedWindow = (key: string): { from: number; until: number; vanished: ChainLink[] } | null => {
    const { segments } = sharedTexts.get(key)!;
    let from = Infinity;
    let until = -1;
    const cover = (segment: Segment | undefined): void => {
      const ordinal = segment === undefined ? -1 : segments.ordinal(segment);
      if (ordinal === -1) return;
      from = Math.min(from, ordinal);
      until = Math.max(until, ordinal + 1);
    };
    for (const run of editedRuns.get(key) ?? []) {
      // A fence that is gone was inside a later edit's run, which this covers.
      cover(run.first);
      if (run.next === undefined) until = segments.segmentCount;
      else if (segments.ordinal(run.next) !== -1) until = Math.max(until, segments.ordinal(run.next));
    }
    const links = chainLinks.get(key);
    const vanished: ChainLink[] = [];
    for (const id of restackedBlocks) {
      if (places.get(id)?.text === key) cover(segmentOf(id)?.segment);
      const link = links?.get(id);
      if (link === undefined) continue;
      const sorted = segments.segmentOf(link.token);
      if (sorted !== undefined && ownerOf(sorted) === id) cover(sorted);
      else vanished.push(link);
    }
    if (from === Infinity) return vanished.length === 0 ? { from: 0, until: 0, vanished } : null;
    return { from, until, vanished };
  };

  /**
   * After a local operation: a block that sorts by its text and whose key would now change (the
   * block it took its key from moved, merged or went) gets that key written as its own, so the
   * editor's order stays what the operation made it.
   */
  const settleSortKeys = (): void => {
    const texts = restacked;
    restacked = new Set();
    const pinned = new Map<BlockId, string>();
    const shownParentOf = (id: BlockId): BlockId | null | undefined => (shownParent.has(id) && !shownAfter.has(id) ? shownParent.get(id)! : undefined);
    const pin = (id: BlockId, derived: string): string | undefined => {
      const current = shownSibling.get(id)!.order;
      if (current === derived || typeof current !== "string") return undefined;
      pinned.set(id, current);
      return current;
    };
    for (const key of texts) {
      if (!sharedTexts.has(key)) continue;
      const window = changedWindow(key);
      if (window === null) sortText(key, shownParentOf, pin);
      else if (window.until > window.from || window.vanished.length > 0) sortText(key, shownParentOf, pin, window);
    }
    restackedBlocks = new Set();
    editedRuns = new Map();
    for (const [id, order] of pinned) {
      const entry = entries.get(id)!;
      entry.set(field.order, order);
      entry.delete(field.sortsByText);
      sortingByText.delete(id);
      textSortKey.delete(id);
      setStored(id, { parent: positions.get(id)!.parent, order });
    }
    restacked = new Set();
    restackedBlocks = new Set();
  };

  // ---- Initial state ------------------------------------------------------------------------

  for (const [key, { segments }] of sharedTexts) for (const { boundary, length } of segments.all()) if (boundary !== null && length > 0) toReview.set(boundary.token, key);
  settleHomes([]);
  for (const id of entries.keys()) readStored(id);
  toReview.clear();
  if (options.showsHeldText === true) {
    for (const [key, { segments }] of sharedTexts) for (const { boundary, holds } of segments.all()) if (boundary !== null && holds.length > 0) markers.set(boundary.token, key);
    held = heldNow();
    for (const id of held.holderOf.keys()) hide(id);
  }
  const initialPlacer = placerOfStored();
  for (const key of sharedTexts.keys()) resortText(key, placedParentIn(initialPlacer));
  for (const id of [...positions.keys(), ...placesOfStrays()]) {
    const placement = initialPlacer.placementOf(id);
    if (placement.after !== undefined) shownAfter.set(id, placement.after);
  }
  for (const id of positions.keys()) {
    const placement = initialPlacer.placementOf(id);
    if (!placement.isShown) continue;
    const sibling = { id, order: sortKeyOf(id) };
    shownKinds.set(id, kindNow(id));
    siblingsOf(placement.parent).push(sibling);
    shownParent.set(id, placement.parent);
    shownSibling.set(id, sibling);
    if (placement.parent === null && placement.after === undefined && positions.get(id)!.parent !== null) hoisted.add(id);
  }
  for (const list of childrenOf.values()) list.sort(sortSiblings);

  // ---- Emptied documents (see placeholder.ts) -------------------------------------------------

  /** The block shown because the document has none. In the shown tree, but not stored. */
  let placeholder: Placeholder | undefined;

  /** Takes the placeholder out of the shown tree and returns it. */
  const takePlaceholder = (): Placeholder | undefined => {
    const taken = placeholder;
    placeholder = undefined;
    if (taken !== undefined) unplace(taken.block.id);
    return taken;
  };

  /** Shows a placeholder if no block is shown. */
  const showPlaceholder = (): Placeholder | undefined => {
    if (siblingsOf(null).length > 0) return undefined;
    placeholder = placeholderOf(ydoc, options.schema);
    if (placeholder !== undefined) place(placeholder.block.id, null, placeholder.order);
    return placeholder;
  };

  /**
   * Shows or drops the placeholder after a change, and returns the ops for the editor: `ops`, which
   * leave the placeholder out, and what brings it in or takes it away. `taken` is the one the editor
   * shows now, if any, and `rootsBefore` how many top-level blocks it shows otherwise.
   */
  const withPlaceholder = (ops: readonly Operation[], taken: Placeholder | undefined, rootsBefore: number): readonly Operation[] => {
    const shown = showPlaceholder();
    if (shown?.block.id === taken?.block.id) return ops;
    // First and last in the list, so the editor never runs out of blocks and the indices of `ops` hold.
    const arrival: Operation[] = shown === undefined ? [] : [{ type: "insert_block", parentId: null, index: rootsBefore, block: shown.block }];
    return [...arrival, ...(taken === undefined ? ops : opsFromPlaceholder(taken.block, ops))];
  };

  showPlaceholder();

  // ---- Local operations → Y.Doc -------------------------------------------------------------

  const entryOf = (id: BlockId): Y.Map<unknown> => {
    const entry = entries.get(id);
    if (entry === undefined || !shownParent.has(id)) throw missingBlock(id);
    return entry;
  };

  /**
   * Records review marks on content just written to a shared text (see review-records.ts).
   * `clockBefore` is this client's clock before the write: if a record already names ids from
   * there on, the marks it gives are cleared first, so the content has exactly the marks written.
   * `insertAt` is where the write's first new content is, if it has any.
   */
  const writeReviewMarks = (text: Y.Text, writes: readonly ReviewWrite[], clockBefore: number, insertAt: number | undefined): void => {
    const records: ReviewRecord[] = [];
    const own = ydoc.clientID;
    const clockAfter = Y.getState(ydoc.store, own);
    if (clockAfter > clockBefore && (reviewReach.get(own) ?? 0) > clockBefore) {
      const keys = new Set<string>();
      for (const piece of currentReviewIndex().pieces(own, clockBefore, clockAfter - clockBefore, {}, { work: reviewLimits.work })) {
        for (const key of Object.keys(piece.attributes)) keys.add(key);
      }
      for (const key of keys) records.push({ key, value: null, runs: [own, clockBefore, clockAfter - clockBefore] });
    }
    // Marks on new content only: it is found by its id, not by a walk from the start of the text.
    const inserted = insertAt !== undefined && writes.length > 0 && writes[0]!.at >= insertAt ? firstContentFrom(text, clockBefore) : undefined;
    records.push(...recordsFor(text, writes, inserted && { item: inserted, index: insertAt! }));
    if (records.length === 0) return;
    // Yjs pushes after a walk from its last known place in the list: reading the last record gives it one.
    if (reviewRecords.length > 0) reviewRecords.get(reviewRecords.length - 1);
    reviewRecords.push(records as unknown[]);
    reviewIndex = null;
  };

  /** The first content of a shared text this client wrote from a clock on. */
  const firstContentFrom = (text: Y.Text, clock: number): Y.Item | undefined => {
    const structs = ydoc.store.clients.get(ydoc.clientID) ?? [];
    for (let i = Y.findIndexSS(structs, clock); i < structs.length; i++) {
      const item = structs[i]!;
      if (item instanceof Y.Item && item.parent === text && !item.deleted && isShownContent(item.content)) return item;
    }
    return undefined;
  };

  /**
   * Applies a delta to a shared text and to its segments, which then match again. Review marks
   * in its attributes are written as records on the content's ids, the rest as formatting.
   */
  const edit = ({ key, text, segments }: SharedText, delta: readonly DeltaOp[]): void => {
    // One that moves past or deletes nothing would still cut an emoji in the segments, and not in the Y.Text.
    const ops = delta.filter((op) => !("retain" in op && op.retain === 0) && !("delete" in op && op.delete === 0));
    const { formatting, writes } = splitReviewMarks(ops);
    const clockBefore = Y.getState(ydoc.store, ydoc.clientID);
    // Yjs cuts its string wherever a retain ends. Without the review marks, that can be between the halves of an emoji.
    const changes = joinedRetains(inYjsIndexes(text, formatting));
    const plainAt = plainInsertAt(changes, !text._hasFormatting);
    if (plainAt !== undefined) {
      // Only boundaries and end markers at one place (a split), or typing without marks: Yjs finds the place through its
      // position cache when an insert is given no attributes, instead of walking the text from its
      // start, which made many splits and keystrokes in one long text quadratic (#195, #797). A marker can then take
      // formatting from its neighbours; markers' formatting is never read (see SegmentedText).
      let at = plainAt;
      for (const op of changes) {
        if (!("insert" in op)) continue;
        if (typeof op.insert === "string") text.insert(at, op.insert);
        else text.insertEmbed(at, op.insert);
        at += typeof op.insert === "string" ? op.insert.length : 1;
      }
    } else if (changes.some((op) => "insert" in op || ("retain" in op && op.attributes !== undefined))) {
      // One walk of the text for the whole delta: Yjs finds the place of each insert or format
      // from the start of the text (it uses its position cache only for plain deletes), so an
      // edit per op is quadratic in the number of inserts (#228). Every insert carries explicit
      // attributes (see splitReviewMarks), so it never picks up formatting from its neighbours.
      text.applyDelta(changes);
    } else {
      // Only deletes: each finds its place through Yjs's position cache.
      let at = 0;
      for (const op of changes) {
        if ("delete" in op) {
          if (op.delete > 0) text.delete(at, op.delete);
        } else if ("retain" in op) at += op.retain;
      }
    }
    if (mayMoveFormatEnds(text, changes, Y.getState(ydoc.store, ydoc.clientID) - clockBefore)) ydoc.transact((transaction) => ownFormatEnds(transaction, text, changes, clockBefore));
    writeReviewMarks(text, writes, clockBefore, firstInsertAt(formatting));
    const { from, to, consumed, built } = segments.edit(ops);
    noteMarkers(key, consumed, built);
    let runs = editedRuns.get(key);
    if (runs === undefined) editedRuns.set(key, (runs = []));
    runs.push({ first: segments.at(from), next: segments.at(to) });
  };

  /** A token no other boundary has: this client's id and its next Yjs clock. */
  const newToken = (): string => `${ydoc.clientID.toString(36)}.${Y.getState(ydoc.store, ydoc.clientID).toString(36)}`;

  /** A new, empty shared text. */
  const newText = (): SharedText => {
    const key = newToken();
    const text = new Y.Text();
    textsMap.set(key, text);
    return register(key, text, new SegmentedText());
  };

  const hasRoom = (shared: SharedText): boolean => shared.segments.segmentCount < textCapacity;

  /** The segment of a shown text block. Writes an empty one if the block has none. */
  const textSegment = (id: BlockId): Located => {
    const entry = entryOf(id);
    if (kindNow(id) !== "text") throw new Error(`sync: block "${id}" is not a text block`);
    const found = segmentOf(id);
    if (found !== undefined) return found;
    const shared = newText();
    const token = newToken();
    edit(shared, [{ insert: boundaryEmbed({ block: id, token }) }, { insert: endEmbed }]);
    writeTextPlace(entry, { text: shared.key, token });
    const parent = shownParent.get(id) ?? null;
    const order = shownSibling.get(id)!.order;
    const index = unplace(id);
    setPlace(id, { text: shared.key, token });
    restacked.add(shared.key);
    restackedBlocks.add(id);
    if (place(id, parent, order) !== index) {
      // Of blocks with one key, those with text come first. A key of its own keeps it where it is.
      unplace(id);
      const own = keyAt(parent, index);
      const isMisplaced = shownAfter.delete(id);
      if (isMisplaced) {
        settleCycleAround(id);
        writePosition(entry, parent, own);
      } else entry.set(field.order, own);
      if (sortingByText.delete(id)) entry.delete(field.sortsByText);
      textSortKey.delete(id);
      setStored(id, { parent: isMisplaced ? parent : positions.get(id)!.parent, order: own });
      place(id, parent, own);
    }
    return segmentOf(id)!;
  };

  /** Whether a block is shown in the place of the removed container it is stored under. */
  const isStray = (id: BlockId): boolean => shownAfter.has(id) && removedPlaces.has(positions.get(id)?.parent ?? "");

  /**
   * Order keys, sorted, of the items kept out of sight in this batch where a former place was (see `removeBlock`), by parent. What
   * goes back after one gets a key after it, or the random ids would decide which comes first.
   */
  const keptKeys = new Map<BlockId | null, string[]>();
  /** How many of those keys sort before `order`. */
  const keptBefore = (keys: readonly string[], order: string): number => {
    let from = 0;
    let to = keys.length;
    while (from < to) {
      const middle = (from + to) >> 1;
      if (keys[middle]! < order) from = middle + 1;
      else to = middle;
    }
    return from;
  };
  const keepKey = ({ parent, order }: StoredPosition): void => {
    if (!isOrderKey(order)) return;
    const keys = keptKeys.get(parent);
    if (keys === undefined) keptKeys.set(parent, [order]);
    else keys.splice(keptBefore(keys, order), 0, order);
  };
  /** The last of those keys between two others. */
  const lastKeptKey = (parent: BlockId | null, lower: string | null, upper: string | null): string | undefined => {
    const keys = keptKeys.get(parent);
    const last = keys?.[(upper === null ? keys.length : keptBefore(keys, upper)) - 1];
    return last !== undefined && (lower === null || last > lower) ? last : undefined;
  };

  /**
   * Order key for a new block at `index` among `parent`'s children. Re-keys siblings when nothing
   * fits: keys that collide, keys a peer wrote that are not order keys (they read as "", so they
   * sort first; see `readOrder`), and those of blocks shown after the one they are stored under,
   * which are then stored where they are shown. A block in a removed container's place counts as having that
   * one's key: it stays stored in it if it can, so undo can bring both back together.
   */
  const keyAt = (parent: BlockId | null, index: number): string => {
    const list = siblingsOf(parent);
    const orderAt = (i: number): SortKey | undefined => (list[i] === undefined ? undefined : isStray(list[i]!.id) ? firstKeyOf(list[i]!.order) : list[i]!.order);
    let start = index;
    while (start > 0 && !isOrderKey(orderAt(start - 1))) start--;
    const before = orderAt(start - 1);
    let end = index;
    while (list[end] !== undefined && (!isOrderKey(orderAt(end)) || orderAt(end) === before)) end++;
    // Both are order keys: the loops above end at one.
    const lower = (before as string | undefined) ?? null;
    let upper = (orderAt(end) as string | undefined) ?? null;
    // Keys between two long ones can all be as long. Re-keying every block up to the last gives short ones.
    if (lower !== null && upper !== null && (end - start) * Math.min(lower.length, upper.length) > longestRekey) {
      end = list.length;
      upper = null;
    }
    if (start === index && end === index) return keyBetween(lastKeptKey(parent, lower, upper) ?? lower, upper);
    const keys = keysBetween(lower, upper, end - start + 1);
    for (let i = start; i < end; i++) {
      const sibling = list[i]!;
      const order = keys[i < index ? i - start : i - start + 1]!;
      const isMisplaced = shownAfter.delete(sibling.id);
      if (isMisplaced) {
        settleCycleAround(sibling.id);
        writePosition(entries.get(sibling.id)!, parent, order);
      }
      // Only the key: the block stays where it is, so a concurrent move of it still wins.
      else entries.get(sibling.id)!.set(field.order, order);
      // The stored parent is unchanged; it differs from `parent` for a block shown at the top level after a cycle.
      setStored(sibling.id, { parent: isMisplaced ? parent : (positions.get(sibling.id)?.parent ?? parent), order });
      sibling.order = order;
    }
    return keys[index - start]!;
  };

  /** Stores a block that is shown after the one it is stored under where it is shown. */
  const storeWhereShown = (id: BlockId): void => {
    const parent = shownParent.get(id)!;
    // Re-keys it, and the blocks beside it that have no key of their own. One with its removed container's key can keep that.
    const order = keyAt(parent, indexOfShown(id));
    if (!shownAfter.delete(id)) return;
    settleCycleAround(id);
    writePosition(entries.get(id)!, parent, order);
    setStored(id, { parent, order });
    shownSibling.get(id)!.order = order;
  };

  /** Does that for `id` and the blocks shown after it: before a local change that would take them along, or away. */
  const settlePlaceAround = (id: BlockId): void => {
    for (const other of [id, ...(storedChildren.get(id) ?? [])]) if (shownAfter.has(other) && shownParent.has(other)) storeWhereShown(other);
  };

  /** The last (or first) shown text block with a segment in a block's subtree, in reading order. */
  const edgeText = (id: BlockId, last: boolean): Located | undefined => {
    // Its text is kept apart (see formerPlaceText): nothing else goes beside it.
    if (suggestionOf(id)?.moved !== undefined) return undefined;
    const own = segmentOf(id);
    if (own !== undefined) return own;
    const children = childrenOf.get(id) ?? [];
    for (let i = 0; i < children.length; i++) {
      const found = edgeText(children[last ? children.length - 1 - i : i]!.id, last);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  /** The nearest text block before (or after) position `index` among `parent`'s children, in reading order. */
  const nearestText = (parent: BlockId | null, index: number, before: boolean): Located | undefined => {
    for (;;) {
      const list = siblingsOf(parent);
      if (before) {
        for (let i = index - 1; i >= 0; i--) {
          const found = edgeText(list[i]!.id, true);
          if (found !== undefined) return found;
        }
      } else {
        for (let i = index; i < list.length; i++) {
          const found = edgeText(list[i]!.id, false);
          if (found !== undefined) return found;
        }
      }
      if (parent === null) return undefined;
      const up = shownParent.get(parent) ?? null;
      index = indexOfShown(parent) + (before ? 0 : 1);
      parent = up;
    }
  };

  /**
   * Where a new text block's segment goes: right after the nearest text block before it in reading
   * order, or right before the nearest one after it, so a later merge of the two finds them
   * adjacent; else in a new shared text.
   */
  const textPlaceFor = (parent: BlockId | null, index: number): { shared: SharedText; at: number } => {
    const before = nearestText(parent, index, true);
    if (before !== undefined && hasRoom(before.shared)) return { shared: before.shared, at: before.shared.segments.startOf(before.segment) + before.segment.size };
    const after = nearestText(parent, index, false);
    if (after !== undefined && hasRoom(after.shared)) return { shared: after.shared, at: after.shared.segments.startOf(after.segment) };
    return { shared: newText(), at: 0 };
  };

  /**
   * Stored blocks that were hidden below a block when this replica removed it. They were never
   * the editor's to delete, so re-inserting that block (undo) keeps them.
   */
  const keptHidden = new Set<BlockId>();

  /**
   * Removes a stored block the editor does not show, and every stored block below it. As in `removeBlock`, the
   * containers stay as removed ones: someone else can be putting blocks in them at the same time. Blocks below it
   * with text or other content stay as they are, as nobody removed them.
   */
  const dropHidden = (id: BlockId): void => {
    // A set: blocks can be stored under each other, or under themselves.
    const ids = new Set([id]);
    for (const each of ids) {
      for (const child of storedChildren.get(each) ?? []) if (!shownParent.has(child)) ids.add(child);
    }
    for (const hidden of ids) {
      if (hidden !== id && removedContainers.hasContent(hidden)) {
        storedOtherwise.add(hidden);
        continue;
      }
      const entry = storedEntries.get(hidden);
      const isContainer = entry instanceof Y.Map && entry.has(field.parent) && readKind(entry) === "container" && kindNow(hidden) === "container";
      if (isContainer) markRemoved(entry);
      else entries.delete(hidden);
      setStored(hidden, undefined);
      if (isContainer) setRemovedPlace(hidden, { parent: readParent(entry), order: readOrder(entry) });
      keptHidden.delete(hidden);
    }
  };

  /** The type on its way for a block undo brings back, if its children allow it: they come back with theirs. */
  const waitingTypeOf = (block: Block): TypeAndAttrs | undefined => {
    const noted = waitingTypes.get(block.id);
    if (noted?.shown !== block.type) return undefined;
    if (!fitting.has(block)) fitting.set(block, takesChildren(noted.waiting.type, block));
    return fitting.get(block)! ? noted.waiting : undefined;
  };
  /** The answers of `waitingTypeOf` in the current local batch, so each block of a subtree is judged once. */
  let fitting = new WeakMap<Block, boolean>();
  const takesChildren = (type: string, block: Block): boolean => (block.children ?? []).every((child) => allowsChild(type, waitingTypeOf(child)?.type ?? child.type));

  /**
   * What to store for a block that undo brings back with the type it showed, when another one was on
   * its way: that one, if the block's parent and children allow it. They need not: a block moved and
   * retyped at once comes back under its old parent. Then undefined: the type it showed is stored,
   * or, when it showed none, the first of its kind that fits, since no type is on its way any more.
   * An empty type would stay for good.
   */
  const typeToStore = (block: Block, parent: BlockId | null): TypeAndAttrs | undefined => {
    if (waitingTypes.get(block.id)?.shown !== block.type) return undefined;
    const waiting = waitingTypeOf(block);
    // Undo puts it under a block the editor shows, so the parent is stored as one.
    const holder = parent === null ? undefined : entryOf(parent);
    // A parent whose own type waits is judged by that one.
    const holderType = holder === undefined ? null : holder.has(field.type) ? readType(holder) : (heldBack ??= heldBackValues(ydoc))(holder, field.type);
    const allowsHere = (type: string): boolean => typeof holderType === "string" || holderType === null ? allowsChild(holderType, type) : true;
    if (waiting !== undefined && allowsHere(waiting.type)) return waiting;
    const schema = options.schema;
    if (block.type !== "" || schema === undefined) return undefined;
    const known = (typeof holderType === "string" && Object.hasOwn(schema.blocks, holderType) ? schema.blocks[holderType]!.children : schema.topLevel) ?? Object.keys(schema.blocks);
    const kind = kindOf(block);
    const ofKind = known.filter((name) => Object.hasOwn(schema.blocks, name) && schema.blocks[name]!.kind === kind);
    // With children of kinds no type takes together, those that don't fit show in another form.
    const unfit = waitingTypes.get(block.id)!.waiting;
    if (!ofKind.some((name) => takesChildren(name, block)) && ofKind.includes(unfit.type)) return unfit;
    const type = ofKind.find((name) => takesChildren(name, block)) ?? ofKind[0];
    return type === undefined ? undefined : { type, attrs: nonEmpty(defaultAttrsOf(type)) };
  };

  /** Writes a block's entry, and its children. A text block's segment must already exist at `textPlace`. */
  const writeEntry = (block: Block, parent: BlockId | null, order: string, textPlace: TextPlace | undefined, storesType = true): void => {
    // Undo brings a removed container back: what others put in it meanwhile is in it again (see `strays`).
    const isBack = removedPlaces.has(block.id);
    if (isBack) {
      setRemovedPlace(block.id, undefined);
      for (const child of storedChildren.get(block.id) ?? []) storedOtherwise.add(child);
    }
    if (entries.has(block.id)) {
      if (shownParent.has(block.id)) throw new Error(`sync: block id "${block.id}" is already in the document`);
      // It showed no type when it was last seen, but its type has arrived since, while it was hidden.
      const stored = storedEntries.get(block.id);
      if (block.type === "" && stored instanceof Y.Map && stored.has(field.type) && readType(stored) !== "") waitingTypes.set(block.id, { shown: "", waiting: { type: readType(stored), attrs: readAttrs(stored) } });
      // Re-inserting a removed id (undo): a hidden leftover with that id gives way.
      dropHidden(block.id);
      setRemovedPlace(block.id, undefined);
    }
    const waiting = storesType ? typeToStore(block, parent) : undefined;
    const entry = createEntry(waiting === undefined ? block : { ...block, type: waiting.type, attrs: waiting.attrs ?? {} }, parent, order, textPlace, storesType);
    entries.set(block.id, entry);
    setStored(block.id, { parent, order });
    storeSuggestion(block.id, entry, block.suggestion);
    if (waiting !== undefined) storedOtherwise.add(block.id);
    if (storesType && waiting === undefined) storeTypeAndAttrs(block.id, block.type, block.attrs);
    else typesAndAttrs.set(block.id, { type: block.type, attrs: nonEmpty(block.attrs) });
    if (textPlace !== undefined) {
      setPlace(block.id, textPlace);
      // Blocks after it in that text may take their key from it.
      restacked.add(textPlace.text);
    }
    noteKind(block.id);
    shownKinds.set(block.id, kindOf(block));
    place(block.id, parent, order);
    const children = block.children ?? [];
    const keys = keysBetween(null, null, children.length);
    children.forEach((child, i) => writeBlock(child, block.id, i, keys[i]!));
    // Blocks stored under this id that the editor doesn't have would now show on other replicas only. Those with
    // content are someone's, so they show here too (see `storedOtherwise`); empty ones go. Stored children that
    // placement hides (past MAX_BLOCK_DEPTH) stay, and so do those that were hidden when the block was
    // removed (see keptHidden); revealBelow shows them here if placement now does.
    const leftovers = [...(storedChildren.get(block.id) ?? [])].filter((stored) => !shownParent.has(stored) && !keptHidden.has(stored));
    if (leftovers.length === 0 || isBack) return;
    const placer = placerOfStored();
    for (const stored of leftovers.filter((leftover) => placer.placementOf(leftover).isShown)) {
      if (removedContainers.hasContent(stored)) storedOtherwise.add(stored);
      else dropHidden(stored);
    }
  };

  /** The shared text this client last wrote former places in. */
  let formerPlaces: SharedText | undefined;

  /**
   * Where the segment of a moved block's former place goes: in a shared text apart from its neighbours'.
   * Between their segments it would take in the text of the block after it when a peer who hasn't
   * heard of the move joins that block to the one before, and that text would go when the move is resolved.
   */
  const formerPlaceText = (): { shared: SharedText; at: number } => {
    if (formerPlaces === undefined || sharedTexts.get(formerPlaces.key) !== formerPlaces || !hasRoom(formerPlaces)) formerPlaces = newText();
    return { shared: formerPlaces, at: formerPlaces.segments.size };
  };

  /** Whether a block about to be written keeps the former place of a moved block, itself or as part of the container that does. */
  const keepsFormerPlace = (block: Block, parent: BlockId | null): boolean => {
    if (block.suggestion?.moved !== undefined) return true;
    for (let around = parent; around !== null; around = shownParent.get(around) ?? null) if (suggestionOf(around)?.moved !== undefined) return true;
    return false;
  };

  /** Whether a shown text block is the empty line of a former place. */
  const isEmptyFormerPlace = (id: BlockId): boolean => {
    if (segmentOf(id) === undefined || lineLength(id) > 0) return false;
    for (let around: BlockId | null = id; around !== null; around = shownParent.get(around) ?? null) if (suggestionOf(around)?.moved !== undefined) return true;
    return false;
  };

  /** Where the text of a block that is put back (undo, redo) was, when its removal left that open: someone can still be typing there. */
  const keptPlaceOf = (block: Block): Located | undefined => {
    if (block.content === undefined || !isHiddenJoin(block.id)) return undefined;
    const at = readStoredText(storedEntries.get(block.id))?.place;
    const shared = at === undefined ? undefined : sharedTexts.get(at.text);
    const segment = shared?.segments.segmentOf(at!.token);
    if (shared === undefined || segment?.boundary?.block !== block.id || segment.length > 0 || claimantOf(segment, storedText) !== undefined) return undefined;
    return { shared, segment };
  };

  /** Writes a new block at `index` among `parent`'s children, with its content and children. */
  const writeBlock = (given: Block, parent: BlockId | null, index: number, order: string): void => {
    const block = withStoredForm(given);
    removedKeepingText.delete(block.id);
    let textPlace: TextPlace | undefined;
    const kept = keptPlaceOf(block);
    if (kept !== undefined) {
      const { shared, segment } = kept;
      textPlace = { text: shared.key, token: segment.boundary!.token };
      if (block.content!.length > 0) edit(shared, [{ retain: shared.segments.startOf(segment) + 1 }, ...inlinesToDelta(block.content!, encoding)]);
    } else if (block.content !== undefined) {
      // Text first: a replica then never integrates the entry before the boundary it names.
      const { shared, at } = keepsFormerPlace(block, parent) ? formerPlaceText() : textPlaceFor(parent, index);
      const token = newToken();
      edit(shared, [{ retain: at }, { insert: boundaryEmbed({ block: block.id, token }) }, ...inlinesToDelta(block.content, encoding), { insert: endEmbed }]);
      textPlace = { text: shared.key, token };
    }
    writeEntry(block, parent, order, textPlace);
    keepShownForm(given, block);
  };

  /** A block to insert, with the stored form of the removed block it brings back where it shows the same (undo). */
  const withStoredForm = (block: Block): Block => {
    const form = removedForms.get(block.id);
    if (form === undefined) return block;
    removedForms.delete(block.id);
    const isSameType = block.type === form.shown.type && isSameJson(block.attrs ?? {}, form.shown.attrs ?? {});
    const isSameContent = block.content !== undefined && form.storedContent !== undefined && isSameJson(block.content, form.shownContent ?? []);
    const { attrs, ...rest } = block;
    return {
      ...rest,
      ...(isSameType ? { type: form.stored.type, ...attrsField(form.stored.attrs) } : attrsField(attrs)),
      ...(isSameContent ? { content: form.storedContent! } : {}),
    };
  };

  /** After writing `stored` for the block the editor inserted as `given`: how the editor shows it. */
  const keepShownForm = (given: Block, stored: Block): void => {
    if (given === stored) return;
    if (given.type !== stored.type || !isSameJson(given.attrs ?? {}, stored.attrs ?? {})) shownTypes.set(given.id, { type: given.type, attrs: given.attrs });
    const limits = forms.limitsOf(given.type);
    if (limits !== undefined && given.content !== stored.content) limitedTexts.set(given.id, { limits, spans: atomSpans(stored.content ?? [], limits) });
  };

  /** Remembers the stored form of a block about to be removed, if the editor shows another. */
  const noteRemovedForm = (id: BlockId): void => {
    const text = limitedTexts.get(id);
    if (!shownTypes.has(id) && !text?.limits) return;
    const content = text?.limits ? storedContentOf(id) : undefined;
    removedForms.delete(id);
    removedForms.set(id, {
      shown: shownTypeOf(id),
      stored: typeAndAttrsOf(id),
      shownContent: content && shownContent(content, text!.limits!),
      storedContent: content,
    });
    if (removedForms.size > maxRemovedForms) for (const oldest of removedForms.keys()) return void removedForms.delete(oldest);
  };

  /**
   * Deletes a text block's content. Its boundary and end markers stay, so text typed into it
   * concurrently stays hidden, and a concurrent merge of it into the block before still leaves
   * this block's end marker after the merged content.
   */
  const clearText = (id: BlockId, names: "gone" | "copied"): void => {
    const found = segmentOf(id);
    if (found !== undefined) removeText(found, 0, found.segment.length, names);
  };

  /**
   * Deletes the content in [from, to) of a segment and the end markers between it, so they don't add up.
   * Markers that name a joined block stay: someone can be typing in that block at the same time. When the
   * block that shows the text is removed (`names: "gone"`), the blocks joined into it go too, with their
   * entries. Except one with a single name here and nothing after it: its text is behind a block that a peer
   * added between its two names. When its text was copied elsewhere with their names (`names: "copied"`), only the names here go.
   * Markers that hold a block stay and go like names.
   */
  const removeText = ({ shared, segment }: Located, from: number, to: number, names: "kept" | "gone" | "copied" = "kept"): void => {
    const delta: DeltaOp[] = [];
    let kept = shared.segments.startOf(segment) + 1;
    const drop = (size: number): void => {
      const last = delta.at(-1);
      if (kept === 0 && last !== undefined && "delete" in last) return void (delta[delta.length - 1] = { delete: last.delete + size });
      if (kept > 0) delta.push({ retain: kept });
      kept = 0;
      delta.push({ delete: size });
    };
    const seen = new Set<BlockId>();
    const whollyHere = new Set(segment.joined);
    if (names === "gone") for (const block of segment.named) (seen.has(block) ? whollyHere : seen).add(block);
    let offset = 0;
    for (const unit of segment.units) {
      if (unit.kind === "end") {
        if (names === "gone" && unit.block !== undefined && whollyHere.has(unit.block) && isHiddenJoin(unit.block)) storedEntries.delete(unit.block);
        const goes = unit.block === undefined && unit.holds === undefined ? names === "kept" && offset >= from && offset < to : names !== "kept" && offset >= from;
        if (goes) drop(1);
        else kept += 1;
        continue;
      }
      const size = unit.kind === "text" ? unit.text.length : 1;
      const start = Math.min(Math.max(from - offset, 0), size);
      const end = Math.max(Math.min(to - offset, size), start);
      kept += start;
      if (end > start) drop(end - start);
      kept += size - end;
      offset += size;
    }
    if (delta.length > 0) edit(shared, delta);
  };

  /** Whether what the current local operations remove was nobody's choice, so that text others typed in it meanwhile stays. */
  let isKeepingLateText = false;
  /** The text blocks they removed that way: text typed there earlier, and hidden until now, can show again. */
  let keptLines: BlockId[] = [];

  /** Whether a container holds nothing, or only containers that hold nothing (shown or not). */
  const isStoredEmpty = (id: BlockId): boolean => {
    const within = new Set([id]);
    for (const current of within) {
      if (!needsStoredChild(current)) return false;
      for (const child of storedChildren.get(current) ?? []) within.add(child);
    }
    return true;
  };

  /**
   * A container left with nothing in it before it is removed (its blocks were moved out, or removed
   * one by one) stays stored. With no stored child it shows nowhere (see LAYOUT.md, "Containers left
   * empty"), and a block that a peer puts in it at the same time brings it back instead of going with it.
   *
   * While `isKeepingLateText`, a text block's entry stays as a joined one's does, so text still on its way shows it again.
   */
  const removeBlock = (id: BlockId, isJoin = false): void => {
    entryOf(id);
    const staysStored = isStoredEmpty(id);
    const keptPlaces: [BlockId, StoredPosition][] = [];
    // Nobody chose to remove what is typed there: such a line stays stored as a joined one does, so text someone else is typing in it shows it again.
    const keptInside = new Set(isJoin || staysStored ? [] : shownSubtree(id).filter(isEmptyFormerPlace));
    // The item around such lines stays as a container left empty does: with one of them shown again it shows too, where it was.
    if (keptInside.size > 0 && suggestionOf(id)?.moved !== undefined) {
      const inside = shownSubtree(id);
      if (inside.every((each) => keptInside.has(each) || needsStoredChild(each))) {
        for (const each of inside) keptInside.add(each);
        keepKey(positions.get(id)!);
      }
    }
    /** The blocks whose text goes with the lines it is shown in. */
    const goneWith = isJoin || held === nothingHeld ? [] : shownSubtree(id).flatMap(heldIn);
    for (const each of goneWith) if (!remnants.has(each)) settlePlaceAround(each);
    for (const each of goneWith) {
      if (remnants.has(each)) {
        clearText(each, "gone");
        continue;
      }
      const isKept = isKeepingLateText || keptInside.has(held.lineOf(each));
      if (isKept) claimText(each);
      clearText(each, "gone");
      if (!isKept) {
        storedEntries.delete(each);
        continue;
      }
      const entry = storedEntries.get(each)!;
      entry.set(field.joined, true);
      entry.delete(field.joinedAt);
      keptLines.push(each);
    }
    for (const removed of shownSubtree(id).reverse()) {
      if (!staysStored) {
        for (const child of storedChildren.get(removed) ?? []) if (!shownParent.has(child)) keptHidden.add(child);
        noteRemovedForm(removed);
        if (isKeepingLateText) claimText(removed);
        clearText(removed, isJoin ? "copied" : "gone");
        noteWaitingType(removed);
        const entry = storedEntries.get(removed)!;
        const kind = kindNow(removed);
        if (isJoin && readKind(entry) === "text") entry.set(field.joined, true);
        else if (keptInside.has(removed) || (isKeepingLateText && readKind(entry) === "text")) {
          if (readKind(entry) === "text") {
            entry.set(field.joined, true);
            keptLines.push(removed);
            if (isKeepingLateText) removedKeepingText.add(removed);
          }
          if (suggestionOf(removed) !== undefined) {
            writeSuggestion(entry, null);
            storeSuggestion(removed, entry, undefined);
          }
        } else if (kind === "container" && readKind(entry) === "container") {
          markRemoved(entry);
          keptPlaces.push([removed, { parent: readParent(entry), order: readOrder(entry) }]);
        } else entries.delete(removed);
      }
      unplace(removed);
      if (!staysStored && !(keptInside.has(removed) && needsStoredChild(removed))) setStored(removed, undefined);
      childrenOf.delete(removed);
    }
    for (const [removed, position] of keptPlaces) setRemovedPlace(removed, position);
    for (const each of goneWith) {
      setStored(each, undefined);
      setRemovedPlace(each, undefined);
    }
  };

  /** The Y.Text ranges of the content in [from, to) of a segment, each with its formatting. */
  const contentRanges = ({ shared, segment }: Located, from: number, to: number): TextRange[] => {
    if (from < 0 || to > segment.length || from > to) throw new RangeError(`sync: range ${from}..${to} is outside the text (length ${segment.length})`);
    const ranges: TextRange[] = [];
    let at = shared.segments.startOf(segment) + 1;
    let offset = 0;
    for (const unit of segment.units) {
      if (offset >= to) break;
      if (unit.kind === "end") {
        at += 1;
        continue;
      }
      const size = unit.kind === "text" ? unit.text.length : 1;
      const start = Math.max(offset, from);
      const end = Math.min(offset + size, to);
      if (start < end) ranges.push({ at: at + start - offset, length: end - start, attributes: unit.attributes });
      at += size;
      offset += size;
    }
    return ranges;
  };

  /**
   * Replaces a stored surrogate pair with two U+FFFD when a review mark starts or ends at `index`,
   * between its halves. Yjs does that itself where formatting cuts a pair, but a review mark is a
   * record, which cuts nothing: the pair would come back once a later record covered both halves,
   * while the editors that had read it as cut kept U+FFFD (#227).
   */
  const cutPairAt = (shared: SharedText, index: number): void => {
    const point = shared.segments.pointAt(index);
    let offset = point?.offset ?? 0;
    for (const unit of point?.segment.units ?? []) {
      if (unit.kind === "end") continue;
      const size = unit.kind === "text" ? unit.text.length : 1;
      if (offset >= size) {
        offset -= size;
        continue;
      }
      if (unit.kind !== "text" || offset === 0 || !isHighSurrogate(unit.text.charCodeAt(offset - 1)) || !isLowSurrogate(unit.text.charCodeAt(offset))) return;
      edit(shared, [{ retain: index - 1 }, { delete: 2 }, { insert: "\uFFFD\uFFFD", attributes: unit.attributes }]);
      return;
    }
  };

  /** Sets formatting on ranges of one operation in the shared text (null removes a key). */
  const formatRanges = (shared: SharedText, allRanges: readonly TextRange[]): void => {
    const ranges = allRanges.filter((range) => Object.keys(range.attributes).length > 0);
    const [first, last] = [ranges[0], ranges[ranges.length - 1]];
    if (first === undefined || last === undefined) return;
    if (ranges.some((range) => Object.keys(range.attributes).some(isReviewKey))) {
      // Only the outer edges can be inside a pair: the ranges between them end where units do.
      cutPairAt(shared, first.at);
      cutPairAt(shared, last.at + last.length);
    }
    const delta: DeltaOp[] = [];
    let at = 0;
    for (const range of ranges) {
      delta.push({ retain: range.at - at }, { retain: range.length, attributes: range.attributes });
      at = range.at + range.length;
    }
    edit(shared, delta);
  };

  /**
   * The changes that remove, from text with `attributes`, every mark whose formatting key and value `matches` accepts.
   * `isShown` says whether the text shows the mark there (see `attributesToMarks`), under whichever
   * key it is stored: an older client may have stored it by its type alone.
   */
  const clearing = (attributes: Attributes, matches: (key: string, value: unknown, isShown: boolean) => boolean): Attributes => {
    const shown = new Set(attributesToMarks(attributes, encoding).map((mark) => markKey(mark, encoding)));
    const cleared: Record<string, null> = {};
    for (const [key, value] of Object.entries(attributes)) if (value !== null && isMarkKey(key) && matches(key, value, shown.has(markKey(markFromAttribute(key, value), encoding)))) cleared[key] = null;
    return cleared;
  };

  /** What a mark operation changes in text with given attributes, in steps: each one sees what the one before left. */
  const markSteps = (op: MarkOperation): Array<(attributes: Attributes) => Attributes> => {
    if (op.type === "remove_mark") {
      const wanted = op.attrs === undefined ? undefined : canonicalJson(readMarkAttrs(op.attrs) ?? {});
      // Also drop marks hidden by a conflicting mark, so removing that mark cannot reveal them.
      return [
        (attributes) =>
          clearing(attributes, (key, value, isShown) => {
            if (!isShown) return true;
            if (markTypeOfKey(key) !== op.markType) return false;
            return wanted === undefined || canonicalJson(markFromAttribute(key, value).attrs ?? {}) === wanted;
          }),
      ];
    }
    // One formatting key per mark type replaces a same-type mark; overlapping types get a key per attrs.
    // It also removes conflicting marks, and with them any marks those were hiding (see above).
    const conflicting = encoding.conflicts.get(op.mark.type);
    const added = marksToAttributes([op.mark], encoding);
    const wanted = canonicalJson(readMarkAttrs(op.mark.attrs) ?? {});
    // Like the engine: text that already has this mark with equal attrs keeps what is stored,
    // its extra included. Only text without it, or with other attrs, gets the new value.
    const isStored = ([key, value]: [string, unknown]): boolean =>
      value !== null && value !== undefined && isMarkKey(key) && markTypeOfKey(key) === op.mark.type && canonicalJson(markFromAttribute(key, value).attrs ?? {}) === wanted;
    return [
      ...(conflicting === undefined ? [] : [(attributes: Attributes) => clearing(attributes, (key, _value, isShown) => !isShown || conflicting.has(markTypeOfKey(key)))]),
      (attributes) => (Object.entries(attributes).some(isStored) ? {} : added),
    ];
  };

  /** Whether only hidden segments (no block shows them) separate `first` from `second` in the shared text. */
  const isRightAfter = (first: Located, second: Located): boolean => {
    if (first.shared !== second.shared) return false;
    const { segments } = first.shared;
    const from = segments.ordinal(first.segment);
    const to = segments.ordinal(second.segment);
    if (from === -1 || to <= from) return false;
    for (let i = from + 1; i < to; i++) if (isLive(segments.at(i)!)) return false;
    return true;
  };

  /** The emptied segment of a block that was joined into another by copying its text, unless another block shows it. */
  const formerTextOf = (id: BlockId): Located | undefined => {
    if (!isHiddenJoin(id)) return undefined;
    const place = storedText(id)!.place;
    const shared = place === undefined ? undefined : sharedTexts.get(place.text);
    const segment = shared?.segments.segmentOf(place!.token);
    return shared !== undefined && segment?.boundary?.block === id && !guests.has(place!.token) ? { shared, segment } : undefined;
  };

  /**
   * The content of a segment from an offset on, with the names of the blocks joined into it there and the markers of
   * those it holds, to write elsewhere. `first`: the first of its units to copy.
   */
  const copyOf = (segment: Segment, from: number, first = 0): DeltaOp[] => {
    const copy: DeltaOp[] = [];
    let at = 0;
    let lastName: BlockId | undefined;
    for (const unit of first === 0 ? segment.units : segment.units.slice(first)) {
      if (unit.kind === "end") {
        if (unit.holds !== undefined) {
          if (at >= from) copy.push({ insert: holdEmbed(unit.holds) });
          continue;
        }
        // A name is on both sides of the block's old boundary; here there is none.
        const isRepeated = unit.block === lastName;
        lastName = unit.block;
        if (unit.block !== undefined && !isRepeated && at >= from) copy.push({ insert: joinEmbed(unit.block) });
        continue;
      }
      lastName = undefined;
      const size = unit.kind === "text" ? unit.text.length : 1;
      if (at + size > from) copy.push({ insert: unit.kind === "text" ? unit.text.slice(Math.max(0, from - at)) : unit.embed, attributes: unit.attributes });
      at += size;
    }
    return copy;
  };

  /**
   * Whether what makes a segment a block's own (see `claimantOf`) is a name that comes only after a Y.Text index.
   * When that goes with the text there, the block needs another.
   */
  const isClaimAfter = ({ shared, segment }: Located, id: BlockId, index: number): boolean => segment.boundary?.block !== id && !shared.segments.isNamedBefore(segment, index, id);

  /**
   * Undoes a join that copied text: the text goes back to where it was. The new boundary replaces the old
   * one there, so text someone typed in the block when it was joined comes after it.
   */
  const moveBack = (owner: BlockId, offset: number, from: Located, former: Located, boundary: DeltaOp): void => {
    const copy = copyOf(from.segment, offset);
    const { shared, segment } = from;
    const isClaimLost = isClaimAfter(from, owner, shared.segments.indexIn(segment, offset));
    removeText(from, offset, segment.length, "copied");
    if (isClaimLost) {
      const left = shared.segments.segmentOf(segment.boundary!.token)!;
      edit(shared, [{ retain: shared.segments.startOf(left) + left.size }, { insert: joinEmbed(owner) }]);
    }
    edit(former.shared, [{ retain: former.shared.segments.startOf(former.segment) }, boundary, ...copy, { delete: 1 }]);
  };

  /** Where an offset in a shown block's line is: at the end of the part before, where two meet. */
  const placeInLine = (id: BlockId, offset: number): { readonly block: BlockId; readonly found: Located; readonly offset: number } => {
    const own = textSegment(id);
    if (!held.isHolding(id)) return { block: id, found: own, offset };
    const parts = partsNow(id);
    let left = offset;
    for (const { block, from, to } of parts) {
      if (left <= to - from) return { block, found: segmentOf(block)!, offset: from + left };
      left -= to - from;
    }
    throw new RangeError(`sync: offset ${offset} is outside the text (length ${lengthOf(parts)})`);
  };

  /** The parts of a line that [from, to) covers, last first: so an edit of one leaves the places of those still to come. */
  const partsBetween = (id: BlockId, from: number, to: number): LinePart[] => {
    if (from < 0 || from > to || to > lineLength(id)) throw new RangeError(`sync: range ${from}..${to} is outside the text (length ${lineLength(id)})`);
    const covered: LinePart[] = [];
    let start = 0;
    for (const part of partsNow(id)) {
      const [first, last] = [Math.max(from - start, 0), Math.min(to - start, part.to - part.from)];
      if (first < last) covered.unshift({ ...part, from: part.from + first, to: part.from + last });
      start += part.to - part.from;
    }
    return covered;
  };

  /** The block that holds `id`, and which of its units is the marker. */
  const markerOf = (id: BlockId): { readonly found: Located; readonly unit: number; readonly at: number } => {
    const found = segmentOf(held.holderOf.get(id)!)!;
    let at = found.shared.segments.startOf(found.segment) + 1;
    for (const [unit, each] of found.segment.units.entries()) {
      if (each.kind === "end" && each.holds !== undefined && held.heldBy(each.holds) === id) return { found, unit, at };
      at += each.kind === "text" ? each.text.length : 1;
    }
    throw missingBlock(id);
  };

  /** Takes what a line shows after the text of a block it holds out of the blocks around that one, to write elsewhere. Nearly always nothing. */
  const takeAfter = (id: BlockId): DeltaOp[] => {
    const taken: DeltaOp[] = [];
    for (let inner = id; held.holderOf.has(inner); inner = held.holderOf.get(inner)!) {
      const { found, unit, at } = markerOf(inner);
      const holder = held.holderOf.get(inner)!;
      // The holder's own name stays: it can be what makes the segment its own.
      const copy = copyOf(found.segment, 0, unit + 1).filter((op) => !("insert" in op) || typeof op.insert === "string" || (op.insert as { readonly block?: unknown }).block !== holder);
      if (copy.length === 0) continue;
      taken.push(...copy);
      const delta: DeltaOp[] = [{ retain: at + 1 }];
      for (const each of found.segment.units.slice(unit + 1)) {
        const size = each.kind === "text" ? each.text.length : 1;
        delta.push(each.kind === "end" && each.holds === undefined && (each.block === undefined || each.block === holder) ? { retain: size } : { delete: size });
      }
      edit(found.shared, delta);
    }
    return taken;
  };

  /**
   * Undoes a join that left the text where it was: `id` shows itself again, with what the line has after its text.
   * Only when the line is split right where its text starts. Returns where that is.
   */
  const letGo = (id: BlockId, line: BlockId, offset: number): TextPlace | undefined => {
    if (held.lineOf(id) !== line) return undefined;
    const parts = partsNow(line);
    if (lengthOf(parts.slice(0, parts.findIndex(({ block }) => block === id))) !== offset) return undefined;
    const after = takeAfter(id);
    const { found, at } = markerOf(id);
    edit(found.shared, [{ retain: at }, { delete: 1 }]);
    const own = segmentOf(id)!;
    if (after.length > 0) edit(own.shared, [{ retain: own.shared.segments.startOf(own.segment) + own.segment.size }, ...after]);
    return places.get(id);
  };

  /** Turns the join of a held block into one that copied its text, before its id is used again elsewhere. */
  const copyIntoHolder = (id: BlockId): void => {
    const own = segmentOf(id)!;
    const copy = copyOf(own.segment, 0);
    removeText(own, 0, own.segment.length, "copied");
    // Only now: the text can have been before the marker in the same shared text.
    const { found, at } = markerOf(id);
    edit(found.shared, [{ retain: at }, { insert: joinEmbed(id) }, ...copy, { delete: 1 }]);
    const entry = storedEntries.get(id)!;
    entry.set(field.joined, true);
    entry.delete(field.joinedAt);
    for (const child of storedChildren.get(id) ?? []) storedOtherwise.add(child);
    setStored(id, undefined);
    setRemovedPlace(id, undefined);
    settleHeld();
  };

  /** Shown blocks whose line isn't what the editor has after a local change. It gets them again as they are. */
  const stale = new Set<BlockId>();
  /**
   * Works out what is held after a local change to more than text. The change moves it from the line `from` to the line
   * `to` at most. Anything else takes two markers for one block, which only a broken or hostile peer writes.
   */
  const settleHeld = (from?: BlockId, to?: BlockId, fromLength?: number): void => {
    const [before, remnantsBefore] = [held, remnants];
    held = heldNow();
    for (const id of new Set([...before.holderOf.keys(), ...held.holderOf.keys()])) {
      const [was, is] = [before.lineOf(id), held.lineOf(id)];
      const isHeld = held.holderOf.has(id);
      if (isHeld && before.holderOf.has(id) && (was === is || (was === from && is === to))) continue;
      const lines = [was, is, ...(was === from && to !== undefined ? [to] : [])];
      if (remnants.has(id) || remnantsBefore.has(id)) {
        // It has no line of its own, and with no text it shows nowhere.
        if ((segmentOf(id)?.segment.length ?? 1) > 0) for (const line of lines) if (line !== id) stale.add(line);
        continue;
      }
      if (isHeld) hide(id);
      else if (shownParent.has(id) || !storedEntries.has(id) || isJoined(storedEntries.get(id))) continue;
      else readStored(id);
      for (const each of [id, ...lines]) stale.add(each);
    }
    if (from !== undefined && to !== undefined && fromLength !== undefined && lineLength(from) !== fromLength) for (const id of [from, to]) stale.add(id);
    for (const id of stale) storedOtherwise.add(id);
  };

  /** Before a local change to a block shown in a removed container's place, or below one: it is stored where it is shown. */
  const settleStray = (id: BlockId): void => {
    for (let at: BlockId | null = shownParent.has(id) ? id : null; at !== null; at = shownParent.get(at) ?? null) {
      if (isStray(at)) storeWhereShown(at);
    }
  };

  /** The blocks shown in a removed container's place, by each block between that place and the one they are shown in. Worked out once for a batch. */
  let straysInside: Map<BlockId, BlockId[]> | undefined;
  /** Before a local move: a removed container in the block goes along, and what is shown beside the block in its place stays (#991). */
  const settleStraysInside = (id: BlockId): void => {
    if (straysInside === undefined) {
      straysInside = new Map();
      for (const stray of strays()) {
        if (!shownParent.has(stray) || !isStray(stray)) continue;
        const holder = shownParent.get(stray)!;
        let at = positions.get(stray)!.parent;
        for (let level = 0; at !== null && at !== holder && level < MAX_BLOCK_DEPTH; level++) {
          const beside = straysInside.get(at);
          if (beside) beside.push(stray);
          else straysInside.set(at, [stray]);
          at = positionOf(at)?.parent ?? null;
        }
      }
    }
    for (const stray of straysInside.get(id) ?? []) if (shownParent.has(stray) && isStray(stray)) storeWhereShown(stray);
  };

  /** The last split of the local change being written, until something else is put in: a new item can be for what it split off. */
  let lastSplit: { readonly blockId: BlockId; readonly offset: number } | undefined;
  /** The key it last gave an item for such a split, and the lowest one for that place: more lines put in there go between them. */
  let linesAt: { readonly lowest: string; readonly key: string } | undefined;
  /** The last text that change put in. */
  let lastInsert: { readonly blockId: BlockId; readonly offset: number; readonly length: number } | undefined;
  /**
   * The order key for a new, empty container at `index`. Right after the one whose text was just split (Enter in a list
   * item), it says where that was, so the items two people split off at the same moment stay in reading order (#1043).
   */
  const keyForNewContainer = (parent: BlockId | null, index: number): string => {
    const key = keyAt(parent, index);
    if (lastSplit === undefined) return key;
    let child = lastSplit.blockId;
    let inner = child;
    for (let around = shownParent.get(child); around !== parent; around = shownParent.get(child)) {
      if (around === undefined || around === null) return key;
      inner = child;
      child = around;
    }
    const siblings = siblingsOf(parent);
    const next = siblings[index]?.order;
    const after = next === undefined ? null : firstKeyOf(next);
    if (inner === child || siblings[index - 1]?.id !== child || (after !== null && !isOrderKey(after))) return key;
    // Without text that came right before it, the first of several lines: nobody else has that yet.
    const isAfterInsert = lastInsert?.blockId === lastSplit.blockId && lastInsert.offset + lastInsert.length === lastSplit.offset;
    const isNextLine = linesAt !== undefined && linesAt.key === after;
    const before = firstKeyOf(siblings[index - 1]!.order);
    if (!isOrderKey(before)) return key;
    // Below the key that anything else put there gets, so an item someone puts after this one comes after all its parts.
    const below = keyBetween(before, key);
    const own = isNextLine ? keyBetween(linesAt!.lowest, after) : keyForPlace(below, key, [indexOfShown(inner), isAfterInsert ? lastInsert!.offset : lastSplit.offset]);
    if (own.length > longestPlaced || own === below) return key;
    linesAt = { lowest: isNextLine ? linesAt!.lowest : lowestForPlace(own), key: own };
    return own;
  };

  const applyOne = (op: Operation): void => {
    entriesChange();
    if (occupied.size > 0) {
      for (const id of blockIdsNamedBy(op)) settleStray(id);
      if (op.type === "move_block") settleStraysInside(op.blockId);
    }
    switch (op.type) {
      case "insert_inline": {
        const { found: { shared, segment }, offset } = placeInLine(op.blockId, op.offset);
        edit(shared, [{ retain: shared.segments.indexIn(segment, offset) }, ...inlinesToDelta(op.inlines, encoding)]);
        lastInsert = { blockId: op.blockId, offset: op.offset, length: contentLength(op.inlines) };
        return;
      }
      case "remove_inline": {
        if (held.isHolding(op.blockId)) {
          for (const { block, from, to } of partsBetween(op.blockId, op.offset, op.offset + op.length)) removeText(segmentOf(block)!, from, to);
          return;
        }
        const found = textSegment(op.blockId);
        if (op.offset < 0 || op.offset + op.length > found.segment.length) throw new RangeError(`sync: range ${op.offset}..${op.offset + op.length} is outside the text (length ${found.segment.length})`);
        return removeText(found, op.offset, op.offset + op.length);
      }
      case "add_mark":
      case "remove_mark": {
        for (const changesOf of markSteps(op)) {
          if (held.isHolding(op.blockId)) {
            for (const { block, from, to } of partsBetween(op.blockId, op.from, op.to)) {
              const found = segmentOf(block)!;
              formatRanges(found.shared, contentRanges(found, from, to).map((range) => ({ ...range, attributes: changesOf(range.attributes) })));
            }
            continue;
          }
          const found = textSegment(op.blockId);
          formatRanges(found.shared, contentRanges(found, op.from, op.to).map((range) => ({ ...range, attributes: changesOf(range.attributes) })));
        }
        return;
      }
      case "insert_block": {
        if (op.parentId !== null) entryOf(op.parentId);
        if (held !== nothingHeld) for (const id of blockIdsNamedBy(op)) if (held.holderOf.has(id)) copyIntoHolder(id);
        const order = op.block.children?.length === 0 ? keyForNewContainer(op.parentId, op.index) : keyAt(op.parentId, op.index);
        lastSplit = undefined;
        writeBlock(op.block, op.parentId, op.index, order);
        placedLocally.push(op.block.id);
        return;
      }
      case "remove_block":
        settleCycleAround(op.blockId);
        settlePlaceAround(op.blockId);
        return removeBlock(op.blockId);
      case "move_block": {
        const entry = entryOf(op.blockId);
        settleCycleAround(op.blockId);
        settlePlaceAround(op.blockId);
        if (op.parentId !== null) entryOf(op.parentId);
        unplace(op.blockId);
        const order = keyAt(op.parentId, op.index);
        writePosition(entry, op.parentId, order);
        // Moved by hand: it now sorts by its own key.
        if (sortingByText.delete(op.blockId)) entry.delete(field.sortsByText);
        textSortKey.delete(op.blockId);
        setStored(op.blockId, { parent: op.parentId, order });
        place(op.blockId, op.parentId, order);
        placedLocally.push(op.blockId);
        return;
      }
      case "set_block": {
        const entry = entryOf(op.blockId);
        if (op.suggestion !== undefined) {
          writeSuggestion(entry, op.suggestion);
          storeSuggestion(op.blockId, entry, op.suggestion ?? undefined);
        }
        // Only the suggestion changed: rewriting the type and attrs as they are here would
        // outrank a peer's concurrent type change.
        if (op.blockType === undefined && op.attrs === undefined) return;
        const current = editorTypesAndAttrs.get(op.blockId) ?? typeAndAttrsOf(op.blockId);
        const type = op.blockType ?? current.type;
        const attrs = op.attrs !== undefined ? op.attrs : current.attrs;
        // The type shown for it was never stored (see isTypeUnseen): writing it would
        // outrank the peer's type that is still on its way.
        if ((op.blockType === undefined || op.blockType === "") && isTypeUnseen(op.blockId)) entry.set(field.attrs, toStoredFields(readPeerAttrs(attrs)));
        else writeTypeAndAttrs(entry, type, attrs);
        storeTypeAndAttrs(op.blockId, type, attrs);
        return;
      }
      case "split_block": {
        lastSplit = op;
        settlePlaceAround(op.blockId);
        // The new block's boundary goes into the original's text, so nothing is copied: text a
        // peer types into the tail at the same time lands in the new block.
        const undone = held.holderOf.has(op.newBlockId) ? letGo(op.newBlockId, op.blockId, op.offset) : undefined;
        if (undone === undefined && held.holderOf.has(op.newBlockId)) copyIntoHolder(op.newBlockId);
        const isAtEnd = op.offset === lineLength(op.blockId);
        const { block: part, found: { shared, segment }, offset } = isAtEnd && held.isHolding(op.blockId) && undone === undefined ? { block: op.blockId, found: textSegment(op.blockId), offset: op.offset } : placeInLine(op.blockId, undone === undefined ? op.offset : 0);
        // A remnant is under the boundary of a block that is gone.
        const owner = remnants.has(part) ? segment.boundary!.block : part;
        const parent = shownParent.get(op.blockId) ?? null;
        const token = newToken();
        const boundary: DeltaOp = { insert: boundaryEmbed({ block: op.newBlockId, token }) };
        let textPlace: TextPlace;
        let order: string;
        let sortsByText = false;
        // What it takes over came from there: a join copied it.
        const former = isAtEnd && held.isHolding(op.blockId) ? undefined : formerTextOf(op.newBlockId);
        if (undone !== undefined) {
          textPlace = undone;
          order = keyAt(parent, indexOfShown(op.blockId) + 1);
        } else if (former !== undefined) {
          textPlace = { text: former.shared.key, token };
          moveBack(owner, offset, { shared, segment }, former, boundary);
          order = keyAt(parent, indexOfShown(op.blockId) + 1);
        } else if (!isAtEnd || hasRoom(shared)) {
          const cut = isAtEnd ? 0 : shared.segments.indexBefore(segment, offset, op.newBlockId, owner, (hold) => held.heldBy(hold) !== undefined);
          const isClaimLost = !isAtEnd && isClaimAfter({ shared, segment }, owner, cut);
          edit(
            shared,
            isAtEnd
              ? // At the end: after the end marker, so typing at the end of the original stays there.
                [{ retain: shared.segments.startOf(segment) + segment.size }, boundary, { insert: endEmbed }]
              : // Right before the text it takes, also where that was joined: the end markers there stay before it.
                [{ retain: cut }, { insert: isClaimLost ? joinEmbed(owner) : endEmbed }, boundary],
          );
          textPlace = { text: shared.key, token };
          // Sorts by its text: blocks split off one block stay in reading order. Its own key, the
          // original's, is used only when no block before it in the text has the same parent.
          // In a text the line only holds, it has to have a key of its own: that text is another block's.
          sortsByText = part === op.blockId;
          order = sortsByText ? (shownSibling.get(op.blockId)!.order as string) : keyAt(parent, indexOfShown(op.blockId) + 1); // Its own key: see `settlePlaceAround`.
        } else {
          // At the end of a block whose text is full: an empty block in a new text, keyed after the original.
          const fresh = newText();
          edit(fresh, [boundary, { insert: endEmbed }]);
          textPlace = { text: fresh.key, token };
          order = keyAt(parent, indexOfShown(op.blockId) + 1);
        }
        // What the line has after that text comes along.
        const after = undone === undefined && !isAtEnd && part !== op.blockId ? takeAfter(part) : [];
        if (after.length > 0) {
          const split = sharedTexts.get(textPlace.text)!;
          const own = split.segments.segmentOf(textPlace.token)!;
          edit(split, [{ retain: split.segments.startOf(own) + own.size }, ...after]);
        }
        // As the editor's Doc has them: the split-off block gets the same.
        const current = editorTypesAndAttrs.get(op.blockId) ?? typeAndAttrsOf(op.blockId);
        const newBlock: Block = {
          id: op.newBlockId,
          type: op.newBlockType ?? current.type,
          ...attrsField(op.newBlockAttrs !== undefined ? op.newBlockAttrs : current.attrs),
          ...(op.newBlockExtra === undefined ? {} : { extra: op.newBlockExtra }),
          content: [],
        };
        // If the original's type was never stored, the copy would store the empty type for good.
        // The split-off block stores none instead, and takes the original's type when it lands.
        const copiesUnseenType = (op.newBlockType === undefined || op.newBlockType === "") && isTypeUnseen(op.blockId);
        writeEntry(newBlock, parent, order, textPlace, !copiesUnseenType);
        if (copiesUnseenType) awaitingType.set(op.newBlockId, { source: op.blockId, attrs: op.newBlockAttrs });
        if (sortsByText) {
          entries.get(op.newBlockId)!.set(field.sortsByText, true);
          sortingByText.add(op.newBlockId);
          textSortKey.set(op.newBlockId, order);
        }
        return;
      }
      case "merge_block": {
        settleCycleAround(op.blockId);
        settlePlaceAround(op.blockId);
        const end = held.isHolding(op.intoBlockId) ? partsNow(op.intoBlockId).at(-1) : undefined;
        // Not in a remnant: with the name of a joined block in it, that block would show it (see `homesOf`).
        const into = end === undefined || remnants.has(end.block) ? textSegment(op.intoBlockId) : segmentOf(end.block)!;
        const merged = textSegment(op.blockId);
        const { segments } = into.shared;
        // From an earlier join that was undone.
        let ownNames = 0;
        for (const unit of merged.segment.units) {
          if (unit.kind !== "end" || unit.block !== op.blockId) break;
          ownNames++;
        }
        const name = { insert: joinEmbed(op.blockId) };
        if (isRightAfter(into, merged)) {
          // Delete what separates the two texts (hidden leftovers, the boundary), so text a peer
          // types into the merged block at the same time ends up in the result. The original's
          // end markers stay: a peer's concurrent split at its end goes after them and must
          // leave the original with one.
          const from = segments.startOf(into.segment) + into.segment.size;
          const start = segments.startOf(merged.segment);
          // Says whose text follows, for when the original is gone (see joined-text.ts). After the boundary, so a
          // block a peer adds between the two at the same time stays before it. And before the boundary, so there
          // is a place for a new one that text a peer types at the start at the same time comes after.
          const second = ownNames === 0 ? [name] : ownNames === 1 ? [] : [{ delete: ownNames - 1 }];
          edit(into.shared, [{ retain: from }, ...(start > from ? [{ delete: start - from }] : []), name, { delete: 1 }, ...second]);
        } else if (merged.segment.length > 0 || held.isHolding(op.blockId)) {
          let at = segments.indexIn(into.segment, into.segment.length);
          if (end !== undefined && remnants.has(end.block)) {
            // After the marker that the line ends with.
            let last = end.block;
            for (let holder = held.holderOf.get(last)!; holder !== op.intoBlockId; holder = held.holderOf.get(last)!) last = holder;
            at = Math.max(at, markerOf(last).at + 1);
          }
          edit(into.shared, [{ retain: at }, ...(ownNames === 0 ? [name] : []), ...copyOf(merged.segment, 0)]);
        }
        return removeBlock(op.blockId, true);
      }
    }
  };

  /** Adds an operation to the edits of its block's text. False when it has to be written on its own (see `ComposedEdit`). */
  const compose = (edits: ComposedEdit, op: TextOperation): boolean => {
    switch (op.type) {
      case "insert_inline":
        return edits.insert(op.offset, inlinesToDelta(op.inlines, encoding));
      case "remove_inline":
        return edits.remove(op.offset, op.length);
      default:
        return markSteps(op).every((changesOf) => edits.format(op.from, op.to, changesOf));
    }
  };

  /**
   * Writes the operations from `ops[from]` on that edit the text of one block together, and returns how
   * many: 0 when there is only one. The text then reads as if each was written on its own.
   */
  const applyTogether = (ops: readonly Operation[], from: number): number => {
    const [first, second] = [ops[from]!, ops[from + 1]];
    if (!isTextOperation(first) || second === undefined || !isTextOperation(second) || second.blockId !== first.blockId) return 0;
    const id = wellFormed(first.blockId);
    const found = shownParent.has(id) && !limitedTexts.has(id) && !held.isHolding(id) ? segmentOf(id) : undefined;
    if (found === undefined) return 0;
    const edits = new ComposedEdit(found.segment);
    let end = from;
    for (let op: Operation | undefined = first; op !== undefined && isTextOperation(op) && op.blockId === first.blockId; op = ops[++end]) {
      if (!compose(edits, wellFormedOperation(op) as TextOperation)) break;
    }
    if (end - from < 2) return 0;
    // As before each single one: without its text, a line in a removed container's place would show nowhere.
    if (occupied.size > 0) {
      entriesChange();
      settleStray(id);
    }
    const delta = edits.delta();
    if (delta.length > 0) edit(found.shared, [{ retain: found.shared.segments.startOf(found.segment) + 1 }, ...delta]);
    return end - from;
  };

  // ---- The form the editor shows (see shown-form.ts) -------------------------------------------
  //
  // Everything above and the remote path below work in what is stored. A block the schema doesn't
  // allow where it is shows in another form: the editor's operations on it are translated before
  // they are applied, and operations for the editor in `sendStored`. Only such blocks have state here.

  const noChanges = (): FormChanges => ({ placed: new Set(), retyped: new Set(), written: new Set() });

  /** The stored offset of an offset in the text the editor shows; inside an atom shown as text, the atom's. */
  const storedOffset = (id: BlockId, offset: number): number => {
    let before = 0;
    for (const { at, text } of limitedTexts.get(id)?.spans ?? []) {
      if (at + before >= offset) break;
      if (offset < at + before + text.length) return at;
      before += text.length - 1;
    }
    return offset - before;
  };

  /** The offset in the text the editor shows of a stored offset. */
  const shownOffset = (id: BlockId, offset: number): number => {
    let shown = offset;
    for (const { at, text } of limitedTexts.get(id)?.spans ?? []) {
      if (at >= offset) break;
      shown += text.length - 1;
    }
    return shown;
  };

  /** Moves the spans of a text as `removed` offsets at `at` go and `inserted` come, with the atoms among them shown as `spans`. */
  const spliceSpans = (text: LimitedText, at: number, removed: number, inserted: number, spans: readonly AtomSpan[] = []): void => {
    if (text.spans.length === 0 && spans.length === 0) return;
    text.spans = [
      ...text.spans.filter((span) => span.at < at),
      ...spans.map((span) => ({ ...span, at: span.at + at })),
      ...text.spans.filter((span) => span.at >= at + removed).map((span) => ({ ...span, at: span.at + inserted - removed })),
    ];
  };

  /** Marks changed on the stored offsets `from` to `to`. */
  const forgetSpanMarks = (text: LimitedText, from: number, to: number): void => {
    if (text.spans.some(({ at }) => at >= from && at < to)) text.spans = text.spans.map((span) => (span.at >= from && span.at < to ? { ...span, marks: undefined } : span));
  };

  /**
   * An edit inside an atom shown as text stores the atom as that text (see editOffset), which arrives
   * as the text inserted before the atom, and the atom removed. The editor has most of that text
   * already: these ops change only the rest, so carets beside it and in it stay. `length` is how much is
   * removed after the inserted text; undefined when no atom shown as text is at either end of that.
   */
  const keepingAtomText = (spans: readonly AtomSpan[], { blockId, offset }: InsertInline, inlines: readonly Inline[], length: number): Operation[] | undefined => {
    if (!inlines.every((inline) => "text" in inline)) return undefined;
    const first = spans.find((span) => span.at === offset);
    const last = spans.find((span) => span.at === offset + length - 1);
    if (first === undefined && last === undefined) return undefined;
    const inserted = inlines.map((inline) => (inline as TextRun).text).join("");
    /** How much of the inserted text, from its start or its end, is the atom's, with at least its marks. */
    const sharedWith = (span: AtomSpan | undefined, most: number, fromEnd: boolean): number => {
      if (span?.marks === undefined) return 0;
      const charAt = (text: string, i: number): string => text.charAt(fromEnd ? text.length - 1 - i : i);
      let shared = 0;
      for (const inline of fromEnd ? [...inlines].reverse() : inlines) {
        if (!span.marks.every((mark) => inline.marks?.some((other) => isSameJson(mark, other)))) break;
        const end = Math.min(most, span.text.length, shared + (inline as TextRun).text.length);
        while (shared < end && charAt(inserted, shared) === charAt(span.text, shared)) shared++;
        if (shared < end || end === most || end === span.text.length) break;
      }
      // Never between the two halves of a character.
      const cut = fromEnd ? inserted.length - shared : shared;
      const cutInSpan = fromEnd ? span.text.length - shared : shared;
      const isCut = (text: string, at: number): boolean => at > 0 && at < text.length && isHighSurrogate(text.charCodeAt(at - 1)) && isLowSurrogate(text.charCodeAt(at));
      return shared > 0 && (isCut(inserted, cut) || isCut(span.text, cutInSpan)) ? shared - 1 : shared;
    };
    const start = sharedWith(first, inserted.length, false);
    const end = sharedWith(last, Math.min(inserted.length - start, first === last ? last!.text.length - start : Infinity), true);
    if (start + end === 0) return undefined;
    const at = shownOffset(blockId, offset);
    const removed = shownOffset(blockId, offset + length) - at - start - end;
    const middle = sliceText(inlines as readonly TextRun[], start, inserted.length - end);
    const ops: Operation[] = [];
    if (middle.length > 0) ops.push({ type: "insert_inline", blockId, offset: at + start, inlines: middle });
    if (removed > 0) ops.push({ type: "remove_inline", blockId, offset: at + inserted.length - end, length: removed });
    // Marks the text got as the atom became it.
    let from = 0;
    for (const { text, marks } of inlines as readonly TextRun[]) {
      const to = from + text.length;
      for (const [span, low, high] of [[first, 0, start], [last, inserted.length - end, inserted.length]] as const) {
        const [a, b] = [Math.max(from, low), Math.min(to, high)];
        if (a < b) for (const mark of marks ?? []) if (!span!.marks!.some((other) => isSameJson(mark, other))) ops.push({ type: "add_mark", blockId, from: at + a, to: at + b, mark });
      }
      from = to;
    }
    return ops;
  };

  /** The stored offset of an offset the editor's operation names. An edit inside an atom shown as text first makes it that text. */
  const editOffset = (id: BlockId, offset: number): number => {
    const text = limitedTexts.get(id)!;
    const at = storedOffset(id, offset);
    const into = offset - shownOffset(id, at);
    const span = into === 0 ? undefined : text.spans.find((each) => each.at === at);
    if (span === undefined) return at;
    let before = 0;
    const atom = storedContentOf(id).find((inline) => {
      const isIt = before === at;
      before += contentSize([inline]);
      return isIt;
    });
    applyOne({ type: "insert_inline", blockId: id, offset: at, inlines: [textRun(span.text, atom?.marks ?? [], undefined)] });
    applyOne({ type: "remove_inline", blockId: id, offset: at + span.text.length, length: 1 });
    spliceSpans(text, at, 1, span.text.length);
    return at + into;
  };

  /** Applies one operation the editor made on the document it shows. */
  const applyShown = (op: Operation, changed: FormChanges): void => {
    switch (op.type) {
      case "insert_inline": {
        const text = limitedTexts.get(op.blockId);
        if (text === undefined) return applyOne(op);
        const offset = editOffset(op.blockId, op.offset);
        applyOne({ ...op, offset });
        return spliceSpans(text, offset, 0, contentSize(op.inlines));
      }
      case "remove_inline": {
        const text = limitedTexts.get(op.blockId);
        if (text === undefined) return applyOne(op);
        // The end first: making an atom there its text leaves the start where it is.
        editOffset(op.blockId, op.offset + op.length);
        const from = editOffset(op.blockId, op.offset);
        const length = storedOffset(op.blockId, op.offset + op.length) - from;
        applyOne({ ...op, offset: from, length });
        return spliceSpans(text, from, length, 0);
      }
      case "add_mark":
      case "remove_mark": {
        if (!limitedTexts.has(op.blockId)) return applyOne(op);
        editOffset(op.blockId, op.to);
        const from = editOffset(op.blockId, op.from);
        const to = storedOffset(op.blockId, op.to);
        forgetSpanMarks(limitedTexts.get(op.blockId)!, from, to);
        return applyOne({ ...op, from, to });
      }
      case "split_block": {
        const text = limitedTexts.get(op.blockId);
        const shown = shownTypes.get(op.blockId);
        const offset = text === undefined ? op.offset : editOffset(op.blockId, op.offset);
        const { newBlockType: type = shown?.type, newBlockAttrs: attrs = shown?.attrs, ...rest } = op;
        // A half that keeps the type shown for the block keeps the stored one with it.
        const keepsType = shown !== undefined && type === shown.type;
        const keepsAttrs = keepsType && isSameJson(attrs ?? {}, shown.attrs ?? {});
        applyOne(keepsType ? { ...rest, offset, ...(keepsAttrs ? {} : { newBlockAttrs: attrs ?? {} }) } : { ...op, offset });
        if (keepsType) shownTypes.set(op.newBlockId, { type: type!, attrs });
        if (text !== undefined) {
          limitedTexts.set(op.newBlockId, { limits: text.limits, spans: text.spans.filter((span) => span.at >= offset).map((span) => ({ ...span, at: span.at - offset })) });
          text.spans = text.spans.filter((span) => span.at < offset);
          changed.written.add(op.newBlockId);
        }
        changed.placed.add(op.newBlockId);
        return;
      }
      case "merge_block": {
        const [into, merged] = [limitedTexts.get(op.intoBlockId), limitedTexts.get(op.blockId)];
        if (into === undefined && merged === undefined) return applyOne(op);
        const intoLength = lineLength(op.intoBlockId);
        const limits = into !== undefined && merged !== undefined ? (into.limits === merged.limits ? into.limits : null) : (into ?? merged)!.limits;
        const plain = into === undefined ? op.intoBlockId : merged === undefined ? op.blockId : undefined;
        // Text without a form of its own is shown as stored: the same under these limits only if they hide nothing of it.
        const isAlike = limits !== null && (plain === undefined || !isHidingAny(storedContentOf(plain), limits));
        const spans = [...(into?.spans ?? []), ...(merged?.spans ?? []).map((span) => ({ ...span, at: span.at + intoLength }))];
        applyOne(op);
        limitedTexts.set(op.intoBlockId, { limits: isAlike ? limits : null, spans });
        changed.placed.add(op.intoBlockId);
        changed.written.add(op.intoBlockId);
        return;
      }
      case "insert_block":
        applyOne(op);
        for (const id of blockIdsNamedBy(op)) {
          changed.placed.add(id);
          changed.written.add(id);
        }
        return;
      case "move_block":
        applyOne(op);
        changed.placed.add(op.blockId);
        return;
      case "set_block": {
        const shown = shownTypes.get(op.blockId);
        if (op.blockType === undefined && op.attrs === undefined) return applyOne(op);
        const before = shown ?? typeAndAttrsOf(op.blockId);
        const type = op.blockType ?? before.type;
        changed.placed.add(op.blockId);
        if (type !== before.type) changed.retyped.add(op.blockId);
        if (shown === undefined) return applyOne(op);
        const attrs = op.attrs ?? shown.attrs;
        if (type !== shown.type) applyOne({ ...op, blockType: type, attrs: attrs ?? {} });
        else {
          // The type shown is not a change to the one stored, and attrs the shown type can't have stay.
          if (op.suggestion !== undefined) applyOne({ type: "set_block", blockId: op.blockId, suggestion: op.suggestion });
          if (!isSameJson(attrs ?? {}, shown.attrs ?? {})) storeShownAttrs(op.blockId, shown, attrs);
        }
        shownTypes.set(op.blockId, { type, attrs });
        return;
      }
      default:
        return applyOne(op);
    }
  };

  /** Stores the attrs the editor gave a block shown in another form, next to those that form doesn't show. */
  const storeShownAttrs = (id: BlockId, shown: TypeAndAttrs, attrs: Attrs | undefined): void => {
    const stored = typeAndAttrsOf(id);
    const hidden = Object.entries(stored.attrs ?? {}).filter(([name]) => !Object.hasOwn(shown.attrs ?? {}, name));
    const next = readPeerAttrs(Object.fromEntries([...hidden, ...Object.entries(attrs ?? {})]));
    entryOf(id).set(field.attrs, toStoredFields(next));
    typesAndAttrs.set(id, { type: stored.type, attrs: next });
  };

  /** Sends operations worked out from what is stored to the editor, as they are on the document it shows. */
  const sendStored = (ops: readonly Operation[], origin: unknown): void => send(shownOperations(ops), origin);

  const send = (ops: readonly Operation[], origin: unknown): void => {
    if (ops.length > 0) options.onRemoteTransaction({ ops, actor: remoteActor, addToHistory: false }, origin);
  };

  const shownOperations = (ops: readonly Operation[]): Operation[] => {
    const shown: Operation[] = [];
    const changed = noChanges();
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      const text = op.type === "insert_block" || op.type === "move_block" || op.type === "remove_block" ? undefined : limitedTexts.get(op.blockId);
      switch (op.type) {
        case "insert_inline": {
          if (text === undefined || text.limits === null) {
            shown.push(op);
            if (op.inlines.some((inline) => !("text" in inline) || (inline.marks?.length ?? 0) > 0)) changed.written.add(op.blockId);
            break;
          }
          const inlines = shownContent(op.inlines, text.limits);
          const next = ops[i + 1];
          if (next?.type === "remove_inline" && next.blockId === op.blockId && next.offset === op.offset + contentSize(op.inlines)) {
            const kept = keepingAtomText(text.spans, op, inlines, next.length);
            if (kept !== undefined) {
              shown.push(...kept);
              spliceSpans(text, op.offset, next.length, contentSize(op.inlines), atomSpans(op.inlines, text.limits));
              i++;
              break;
            }
          }
          shown.push({ ...op, offset: shownOffset(op.blockId, op.offset), inlines: [...inlines] });
          spliceSpans(text, op.offset, 0, contentSize(op.inlines), atomSpans(op.inlines, text.limits));
          break;
        }
        case "remove_inline": {
          if (text === undefined) {
            shown.push(op);
            break;
          }
          const from = shownOffset(op.blockId, op.offset);
          shown.push({ ...op, offset: from, length: shownOffset(op.blockId, op.offset + op.length) - from });
          spliceSpans(text, op.offset, op.length, 0);
          break;
        }
        case "add_mark":
        case "remove_mark": {
          if (text === undefined) {
            shown.push(op);
            if (op.type === "add_mark") changed.written.add(op.blockId);
          } else if (text.limits?.hidesMark(op.type === "add_mark" ? op.mark.type : op.markType) !== true) {
            shown.push({ ...op, from: shownOffset(op.blockId, op.from), to: shownOffset(op.blockId, op.to) });
            forgetSpanMarks(text, op.from, op.to);
          }
          break;
        }
        case "split_block": {
          shown.push(text === undefined ? op : { ...op, offset: shownOffset(op.blockId, op.offset) });
          shownTypes.delete(op.newBlockId);
          limitedTexts.delete(op.newBlockId);
          if (text !== undefined) {
            limitedTexts.set(op.newBlockId, { limits: text.limits, spans: text.spans.filter((span) => span.at >= op.offset).map((span) => ({ ...span, at: span.at - op.offset })) });
            text.spans = text.spans.filter((span) => span.at < op.offset);
          }
          changed.placed.add(op.newBlockId);
          changed.written.add(op.newBlockId);
          break;
        }
        case "merge_block": {
          shown.push(op);
          const joining = joinedTexts.get(op);
          if (joining !== undefined) {
            const into = limitedTexts.get(op.intoBlockId);
            const spans = (joining.text?.spans ?? []).map((span) => ({ ...span, at: span.at + joining.at }));
            limitedTexts.set(op.intoBlockId, { limits: (into ?? joining.text)!.limits, spans: [...(into?.spans ?? []), ...spans] });
          }
          changed.placed.add(op.intoBlockId);
          changed.written.add(op.intoBlockId);
          break;
        }
        case "insert_block":
          shown.push(op);
          for (const id of blockIdsNamedBy(op)) {
            shownTypes.delete(id);
            limitedTexts.delete(id);
            changed.placed.add(id);
            changed.written.add(id);
          }
          break;
        case "set_block":
          shown.push(op);
          if (op.blockType === undefined) break;
          changed.placed.add(op.blockId);
          if (shownTypes.has(op.blockId) || op.previous?.blockType !== op.blockType) changed.retyped.add(op.blockId);
          shownTypes.set(op.blockId, { type: op.blockType, attrs: op.attrs });
          break;
        case "move_block":
          shown.push(op);
          changed.placed.add(op.blockId);
          break;
        default:
          shown.push(op);
      }
    }
    shown.push(...settleForms(changed));
    return shown;
  };

  /**
   * Works out again the form of the blocks a change can have given another one, and returns the ops
   * that bring the editor from the form it shows them in to that one. Parents first, since a block's
   * form follows its parent's: a block whose type changed has its children looked at too.
   */
  const settleForms = ({ placed, retyped, written }: FormChanges): Operation[] => {
    const ops: Operation[] = [];
    const levels: Set<BlockId>[] = [];
    const levelOf = (id: BlockId): number => {
      let level = 0;
      for (let above = shownParent.get(id) ?? null; above !== null && level <= MAX_BLOCK_DEPTH; above = shownParent.get(above) ?? null) level++;
      return level;
    };
    const queue = (level: number, id: BlockId): void => void (levels[level] ??= new Set()).add(id);
    for (const id of new Set([...placed, ...written])) if (shownParent.has(id) && entries.has(id)) queue(levelOf(id), id);
    for (let level = 0; level < levels.length; level++) {
      for (const id of levels[level] ?? []) {
        // Of another kind now: it is taken out and put back in its own form (see `operationsFromYEvents`).
        if (isKindChanged(id)) continue;
        const stored = typeAndAttrsOf(id);
        const before = shownTypeOf(id);
        const parent = shownParent.get(id) ?? null;
        const after = forms.typeUnder(parent === null ? null : shownTypeOf(parent).type, stored, kindNow(id));
        if (after === stored) {
          shownTypes.delete(id);
        } else shownTypes.set(id, after);
        if (before.type !== after.type || !isSameJson(before.attrs ?? {}, after.attrs ?? {})) {
          ops.push({ type: "set_block", blockId: id, blockType: after.type, attrs: after.attrs ?? {}, previous: { blockType: before.type, ...attrsField(before.attrs) } });
          editorTypesAndAttrs.delete(id);
        }
        const isRetyped = before.type !== after.type || retyped.has(id);
        if (isRetyped) for (const child of childrenOf.get(id) ?? []) queue(level + 1, child.id);
        if (isRetyped || written.has(id)) ops.push(...settleText(id, forms.limitsOf(after.type)));
      }
    }
    return ops;
  };

  /** The ops that bring a block's text from how the editor shows it to how a block with `limits` shows it. */
  const settleText = (id: BlockId, limits: ContentLimits | undefined): Operation[] => {
    const text = limitedTexts.get(id);
    if (text === undefined && limits === undefined) return [];
    const content = storedContentOf(id);
    const shownLength = shownOffset(id, contentSize(content));
    if (limits !== undefined && isHidingAny(content, limits)) limitedTexts.set(id, { limits, spans: atomSpans(content, limits) });
    else limitedTexts.delete(id);
    if (text?.limits === limits) return [];
    return text?.limits === null ? wholeText(id, content, shownLength, limits) : textFormOps(id, content, shownLength, text, limits);
  };

  const wholeText = (id: BlockId, content: readonly Inline[], shownLength: number, limits: ContentLimits | undefined): Operation[] => [
    ...(shownLength === 0 ? [] : [{ type: "remove_inline", blockId: id, offset: 0, length: shownLength } as const]),
    ...(content.length === 0 ? [] : [{ type: "insert_inline", blockId: id, offset: 0, inlines: limits === undefined ? content : shownContent(content, limits) } as const]),
  ];

  /** The ops that turn text shown as `from` says (undefined: as stored) into the same text under `to`. */
  const textFormOps = (id: BlockId, content: readonly Inline[], shownLength: number, from: LimitedText | undefined, to: ContentLimits | undefined): Operation[] => {
    // By its spans: an atom the editor itself just put in shows as an atom, whatever the block was before.
    const textAt = new Map(from?.spans.map(({ at, text }) => [at, text]));
    let at = 0;
    const atomOps: Operation[] = [];
    const hidden = new Set<string>();
    const back: MarkOperation[] = [];
    // Offsets under `from` for the atoms, and under `to` for the marks, which go after them.
    let before = 0;
    let after = 0;
    for (const inline of content) {
      const atom = "text" in inline ? undefined : (inline as InlineAtom);
      const [old, now] = [textAt.get(at), atom && to?.textOf(atom)];
      const sizeBefore = atom === undefined ? contentSize([inline]) : (old?.length ?? 1);
      const sizeAfter = atom === undefined ? sizeBefore : (now?.length ?? 1);
      if (old !== now) {
        // The new form goes in right after the old one, before that leaves: a caret on either side stays there.
        const inlines = to === undefined ? [inline] : [...shownContent([inline], to)];
        atomOps.unshift({ type: "insert_inline", blockId: id, offset: before + sizeBefore, inlines }, { type: "remove_inline", blockId: id, offset: before, length: sizeBefore });
      }
      for (const mark of inline.marks ?? []) {
        const [wasHidden, isHidden] = [from?.limits?.hidesMark(mark.type) === true, to?.hidesMark(mark.type) === true];
        if (isHidden && !wasHidden) hidden.add(mark.type);
        if (wasHidden && !isHidden) back.push({ type: "add_mark", blockId: id, from: after, to: after + sizeAfter, mark });
      }
      at += contentSize([inline]);
      before += sizeBefore;
      after += sizeAfter;
      if (atomOps.length + back.length > maxFormOps) return wholeText(id, content, shownLength, to);
    }
    return [...atomOps, ...[...hidden].map((markType): Operation => ({ type: "remove_mark", blockId: id, from: 0, to: after, markType })), ...coalesceMarkOps(back)];
  };

  // How the editor, whose Doc equals `readDoc`, shows each block at the start.
  settleForms({ placed: new Set(shownParent.keys()), retyped: new Set(), written: new Set(shownParent.keys()) });

  /**
   * Before a local change of the stored parent of a block in a broken parent cycle, or its removal, writes `parent: null` for
   * the block shown at the top level because of that cycle. Otherwise the change would end the cycle
   * and that block would fall back under its stored parent, which the editor does not expect.
   */
  const settleCycleAround = (id: BlockId): void => {
    if (hoisted.size === 0) return;
    const cycle = placerOfStored().cycleOf(id);
    if (cycle === undefined || !cycle.includes(id)) return;
    for (const top of cycle) {
      if (top === id || !hoisted.has(top)) continue;
      const entry = entries.get(top);
      const order = positions.get(top)?.order;
      if (entry === undefined || order === undefined) continue;
      writePosition(entry, null, order);
      setStored(top, { parent: null, order });
      hoisted.delete(top);
    }
  };

  /** Blocks a local move_block or insert_block placed in the current local transaction. */
  let placedLocally: BlockId[] = [];

  /**
   * A shown stored block as the editor would get it, with its stored children that placement
   * shows, each placed as it is added. Bounded: shown blocks sit at most MAX_BLOCK_DEPTH deep.
   */
  const revealed = (id: BlockId, placer: Placer): Block => {
    const { type, attrs } = typeAndAttrsOf(id);
    shownKinds.set(id, kindNow(id));
    const { attrs: _storedAttrs, suggestion: _storedSuggestion, ...shallow } = readShallowBlock(id, entries.get(id)!, kindNow(id), storedContentOf(id));
    const suggestion = suggestionOf(id);
    const block: Block = { ...shallow, type, ...attrsField(attrs), ...(suggestion === undefined ? {} : { suggestion }) };
    if (block.children === undefined) return block;
    const shown: Sibling[] = [];
    for (const child of storedChildren.get(id) ?? []) {
      if (!shownParent.has(child) && entries.has(child) && placer.placementOf(child).isShown) shown.push({ id: child, order: sortKeyOf(child) });
    }
    shown.sort(sortSiblings);
    const children = shown.map((child) => {
      place(child.id, id, child.order);
      return revealed(child.id, placer);
    });
    return { ...block, children };
  };

  /**
   * After a local move or insert, stored blocks below the placed one that were hidden (past
   * MAX_BLOCK_DEPTH, or kept through a remove and undo) can now be shown. Peers show them (they
   * place from stored state), so this replica shows them too, as a remote transaction.
   */
  const revealBelow = (moved: readonly BlockId[], origin: unknown): void => {
    const ops: Operation[] = [];
    if (moved.length === 0) return;
    // Stored positions do not change here, so one placer serves the whole pass.
    const placer = placerOfStored();
    // A hidden block has no sort key from its text yet (only shown blocks get one), so derive them for the
    // texts of the blocks about to show, with this pass's placer, before any is placed by its key.
    const toShow = new Set<string>();
    const queue = moved.filter((top) => shownParent.has(top)).flatMap(shownSubtree);
    for (let i = 0; i < queue.length; i++) {
      for (const child of storedChildren.get(queue[i]!) ?? []) {
        if (shownParent.has(child) || !entries.has(child)) continue;
        const placement = placer.placementOf(child);
        if (!placement.isShown || placement.parent !== queue[i]) continue;
        const text = places.get(child)?.text;
        if (text !== undefined) toShow.add(text);
        queue.push(child);
      }
    }
    for (const key of toShow) resortText(key, placedParentIn(placer));
    for (const top of moved) {
      if (!shownParent.has(top)) continue;
      for (const id of shownSubtree(top)) {
        for (const child of [...(storedChildren.get(id) ?? [])]) {
          if (shownParent.has(child) || !entries.has(child)) continue;
          const placement = placer.placementOf(child);
          if (!placement.isShown || placement.parent !== id) continue;
          const index = place(child, id, sortKeyOf(child));
          ops.push({ type: "insert_block", parentId: id, index, block: revealed(child, placer) });
        }
      }
    }
    sendStored(ops, origin);
  };

  /** The line an operation takes text from, the one it gives it to, and how much the first is left with. */
  const linesOf = (op: Operation): [from?: BlockId, to?: BlockId, fromLength?: number] => (op.type === "split_block" ? [wellFormed(op.blockId), wellFormed(op.newBlockId), limitedTexts.has(wellFormed(op.blockId)) ? undefined : op.offset] : op.type === "merge_block" ? [wellFormed(op.blockId), wellFormed(op.intoBlockId)] : []);

  const applyOperations = (ops: readonly Operation[], origin?: unknown, keepsLateText = false): void => {
    if (ops.length === 0) return;
    isKeepingLateText = keepsLateText;
    keptLines = [];
    restacked = new Set();
    restackedBlocks = new Set();
    editedRuns = new Map();
    placedLocally = [];
    editorTypesAndAttrs.clear();
    editorSuggestions.clear();
    heldBack = undefined;
    fitting = new WeakMap();
    storedOtherwise.clear();
    straysInside = undefined;
    lastSplit = undefined;
    linesAt = undefined;
    lastInsert = undefined;
    keptKeys.clear();
    const renamed = new Set<BlockId>();
    const changed = noChanges();
    let hasHeldUpdates = false;
    try {
      ydoc.transact((transaction) => {
        heardTransactions.add(transaction);
        if (placeholder !== undefined && ops.some((op) => blockIdsNamedBy(op).includes(placeholder!.block.id))) {
          const { block, textKey, order } = placeholder;
          if (isUsed(ydoc, placeholder)) {
            // A peer's change this binding hasn't heard of yet took its names: stored like any new block.
            takePlaceholder();
            writeBlock(block, null, 0, order);
          } else {
            hasHeldUpdates = storePlaceholder(transaction, placeholder);
            placeholder = undefined;
            const text = textsMap.get(textKey)!;
            register(textKey, text, SegmentedText.from(readContent(text, currentReviewIndex())));
            readStored(block.id);
            shownKinds.set(block.id, kindNow(block.id));
          }
        }
        // Stored as Yjs encodes strings, so the writer and its peers agree on ids, types and text.
        for (const op of ops) for (const id of blockIdsNamedBy(op)) if (wellFormed(id) !== id) renamed.add(wellFormed(id));
        if (homes.size > 0) for (const op of ops) for (const id of blockIdsNamedBy(op)) for (const each of [wellFormed(id), ...heldIn(wellFormed(id))]) claimText(each);
        for (let i = 0; i < ops.length; ) {
          const together = applyTogether(ops, i);
          if (together === 0) applyShown(wellFormedOperation(ops[i]!), changed);
          if (isRuleDue()) settleHeld(...linesOf(ops[i]!));
          i += Math.max(1, together);
          // Only texts where a block was placed, moved or removed (see `restacked`); typing settles nothing.
          if (restacked.size > 0) settleSortKeys();
          else {
            restackedBlocks = new Set();
            editedRuns = new Map();
          }
        }
        settleSurrogates(transaction);
      }, origin ?? null);
    } catch (error) {
      // A listener of the app can throw, after the edit is stored.
      if (hasHeldUpdates) applyHeldUpdates(ydoc);
      throw error;
    }
    const moved = placedLocally;
    placedLocally = [];
    // The editor has these blocks under the id as given, so it would refuse a change to the stored one (#162).
    for (const id of renamed) {
      editorTypesAndAttrs.delete(id);
      editorSuggestions.delete(id);
    }
    heldBack = undefined;
    for (const id of renamed) changed.placed.delete(id);
    send(settleForms(changed), origin ?? null);
    giveStoredAttrs(origin ?? null);
    revealBelow(moved, origin ?? null);
    const taken = takePlaceholder();
    const rootsBefore = siblingsOf(null).length;
    // What a block holds can decide its kind, and the change can have altered that.
    for (const id of inDoubt) if (isKindChanged(id)) storedOtherwise.add(id);
    if (occupied.size > 0 && !ops.every(isTextOperation)) for (const id of strays()) storedOtherwise.add(id);
    // The change can have made room for loose text, or taken it.
    for (const id of settleHomes([...ops.flatMap(blockIdsNamedBy).map(wellFormed), ...keptLines])) storedOtherwise.add(id);
    // As for a peer's change of their types: they can also be hidden now, or no longer fit.
    const corrections = storedOtherwise.size === 0 ? [] : operationsFromYEvents([], [], new Set(), new Set());
    const changes = withPlaceholder(corrections, taken, rootsBefore);
    sendStored(changes, origin ?? null);
    // They may have waited for the placeholder. The editor gets them as a peer's change, after its own.
    if (hasHeldUpdates) applyHeldUpdates(ydoc);
  };

  /**
   * Gives the editor the stored type and attrs of each block the batch gave attrs stored otherwise,
   * and the stored suggestion of each block it gave a suggestion stored otherwise. The type and
   * attrs correction leaves the suggestion as it is; the suggestion's goes after it.
   */
  const giveStoredAttrs = (origin: unknown): void => {
    const ops: Operation[] = [];
    for (const [id, editor] of editorTypesAndAttrs) {
      const stored = typesAndAttrs.get(id);
      if (!shownParent.has(id) || stored === undefined || shownTypes.has(id)) continue;
      ops.push({ type: "set_block", blockId: id, blockType: stored.type, attrs: stored.attrs ?? {}, previous: { blockType: editor.type, ...attrsField(editor.attrs) } });
    }
    for (const [id, editor] of editorSuggestions) {
      if (!shownParent.has(id)) continue;
      const { type, attrs } = typeAndAttrsOf(id);
      ops.push({ type: "set_block", blockId: id, suggestion: suggestionOf(id) ?? null, previous: { blockType: type, ...attrsField(attrs), ...(editor === undefined ? {} : { suggestion: editor }) } });
    }
    editorTypesAndAttrs.clear();
    editorSuggestions.clear();
    sendStored(ops, origin);
  };

  /**
   * Whether Yjs will join `left` and `right` into one string item when `transaction` ends, so it
   * encodes their text as one string. It joins adjacent string items this client wrote in the
   * transaction when the second was inserted right after the first (Yjs's `Item.mergeWith`).
   */
  const isJoinedAtEnd = (left: Y.Item | null, right: Y.Item | null, before: number): boolean =>
    left !== null &&
    right !== null &&
    left.right === right &&
    left.id.clock >= before &&
    left.id.client === right.id.client &&
    left.id.clock + left.length === right.id.clock &&
    Y.compareIDs(right.origin, left.lastId) &&
    Y.compareIDs(left.rightOrigin, right.rightOrigin) &&
    !left.deleted &&
    !right.deleted &&
    left.redone === null &&
    right.redone === null &&
    left.content instanceof Y.ContentString &&
    right.content instanceof Y.ContentString;

  /**
   * Replaces each surrogate half this transaction wrote that Yjs will encode alone with U+FFFD,
   * as peers will read it. `wellFormedOperation` leaves only an inserted text's first low half
   * and last high half; one of those stays only when Yjs joins its item with the neighbour that
   * holds the other half, as when one batch inserts the two halves of a pair one after the other.
   * Visits only the items this transaction wrote, plus one walk and one edit of a shared text that
   * needs a fix.
   */
  const settleSurrogates = (transaction: Y.Transaction): void => {
    const before = transaction.beforeState.get(ydoc.clientID) ?? 0;
    const structs = (ydoc.store.clients.get(ydoc.clientID) ?? []) as ReadonlyArray<Y.Item | Y.GC>;
    const lone = new Map<SharedText, Map<Y.Item, number[]>>();
    for (let i = structs.length - 1; i >= 0 && structs[i]!.id.clock >= before; i--) {
      const item = structs[i]!;
      if (!(item instanceof Y.Item) || item.deleted || !(item.content instanceof Y.ContentString)) continue;
      const shared = item.parent instanceof Y.Text ? byYText.get(item.parent) : undefined;
      if (shared === undefined) continue;
      const { str } = item.content;
      const offsets: number[] = [];
      if (isLowSurrogate(str.charCodeAt(0))) {
        const left = item.left;
        const isPaired = isJoinedAtEnd(left, item, before) && isHighSurrogate((left!.content as Y.ContentString).str.charCodeAt(left!.length - 1));
        if (!isPaired) offsets.push(0);
      }
      const last = str.length - 1;
      if (isHighSurrogate(str.charCodeAt(last))) {
        const right = item.right;
        const isPaired = isJoinedAtEnd(item, right, before) && isLowSurrogate((right!.content as Y.ContentString).str.charCodeAt(0));
        if (!isPaired) offsets.push(last);
      }
      if (offsets.length === 0) continue;
      const items = lone.get(shared) ?? new Map<Y.Item, number[]>();
      items.set(item, offsets);
      lone.set(shared, items);
    }
    for (const [shared, items] of lone) {
      // Where each lone half is in the shared text, and the formatting it has there.
      const fixes: Array<{ at: number; attributes: Attributes }> = [];
      const attributes = new Map<string, unknown>();
      const index = currentReviewIndex();
      const budget = { work: reviewLimits.work };
      let position = 0;
      for (let item = shared.text._start; item !== null; item = item.right) {
        if (item.deleted) continue;
        if (item.content instanceof Y.ContentFormat) {
          if (item.content.value === null) attributes.delete(item.content.key);
          else attributes.set(item.content.key, item.content.value);
          continue;
        }
        // The replacement keeps the half's marks, review marks included (they are records on its id).
        for (const offset of items.get(item) ?? []) {
          const [piece] = index.pieces(item.id.client, item.id.clock + offset, 1, Object.fromEntries(attributes), budget);
          fixes.push({ at: position + offset, attributes: piece!.attributes });
        }
        if (item.countable) position += item.length;
      }
      if (fixes.length === 0) continue;
      // One edit for all of them: each replaces one code unit with one, so the offsets stay valid.
      const delta: DeltaOp[] = [];
      let done = 0;
      for (const { at, attributes: formatting } of fixes) {
        if (at > done) delta.push({ retain: at - done });
        delta.push({ delete: 1 }, { insert: "\uFFFD", attributes: formatting });
        done = at + 1;
      }
      edit(shared, delta);
    }
  };

  // ---- Y.Doc events → operations ------------------------------------------------------------

  /**
   * Shared texts where an item this transaction brought in sits next to a U+FFFD: Yjs may have cut a
   * surrogate pair there, which its event leaves out when the item shows nothing (formatting the text
   * already has, or text deleted since). Visits only the transaction's items.
   */
  const textsWithCutPairs = (transaction: Y.Transaction): Set<SharedText> => {
    const texts = new Set<SharedText>();
    const note = (id: Y.ID | null): void => {
      if (id === null) return;
      const item = Y.getItem(ydoc.store, id);
      if (!(item instanceof Y.Item) || !(item.content instanceof Y.ContentString) || !(item.parent instanceof Y.Text)) return;
      if (item.content.str.charCodeAt(id.clock - item.id.clock) !== 0xfffd) return;
      const shared = byYText.get(item.parent);
      if (shared !== undefined) texts.add(shared);
    };
    for (const [client, end] of transaction.afterState) {
      const start = transaction.beforeState.get(client) ?? 0;
      if (end <= start) continue;
      const structs = ydoc.store.clients.get(client)!;
      for (let i = structs.length - 1; i >= 0 && structs[i]!.id.clock >= start; i--) {
        const struct = structs[i]!;
        if (!(struct instanceof Y.Item)) continue;
        note(struct.origin);
        note(struct.rightOrigin);
      }
    }
    return texts;
  };

  /** The entries and shared texts that some transactions changed. */
  const changedIn = ({ transactions }: UnheardChanges): { readonly entries: Set<BlockId>; readonly textKeys: Set<string>; readonly texts: Set<SharedText> } => {
    const [entries, textKeys, texts] = [new Set<BlockId>(), new Set<string>(), new Set<SharedText>()];
    for (const { changed } of transactions) {
      for (const [type, keys] of changed as ReadonlyMap<unknown, ReadonlySet<string | null>>) {
        if (type === storedEntries) for (const key of keys) entries.add(key!);
        else if (type === textsMap) for (const key of keys) textKeys.add(key!);
        else if (type instanceof Y.Map && type._item?.parent === storedEntries && type._item.parentSub !== null) entries.add(type._item.parentSub);
        else if (type instanceof Y.Text && byYText.has(type)) texts.add(byYText.get(type)!);
      }
    }
    return { entries, textKeys, texts };
  };

  const operationsFromYEvents = (events: readonly Y.YEvent<any>[], textEvents: readonly Y.YEvent<any>[], reviewTexts: ReadonlySet<SharedText> | "all", cutTexts: ReadonlySet<SharedText>, unheard?: UnheardChanges): Operation[] => {
    strayTexts = [];
    movedText = [];
    const ops: Operation[] = [];
    const structural = new Set<BlockId>();
    const retyped = new Set<BlockId>();
    const resuggested = new Set<BlockId>();
    const touched = new Set<BlockId>();
    for (const event of events) {
      if (event.target === storedEntries && event instanceof Y.YMapEvent) {
        for (const key of event.keysChanged) structural.add(key);
        for (const [key, change] of event.changes.keys) {
          // Two replicas re-inserted the same removed id: one entry replaced the other.
          if (change.action === "update") {
            retyped.add(key);
            resuggested.add(key);
          }
        }
        continue;
      }
      const id = event.path[0];
      if (typeof id !== "string" || !(event instanceof Y.YMapEvent) || event.path.length !== 1) continue;
      if (event.keysChanged.has(field.parent) || event.keysChanged.has(field.order) || event.keysChanged.has(field.sortsByText) || event.keysChanged.has(field.joined) || event.keysChanged.has(field.removed) || event.keysChanged.has(field.kind)) structural.add(id);
      if (event.keysChanged.has(field.type) || event.keysChanged.has(field.attrs)) retyped.add(id);
      if (event.keysChanged.has(field.suggestion)) resuggested.add(id);
      if (event.keysChanged.has(field.boundary) || event.keysChanged.has(field.text)) touched.add(id);
      if (involved.has(id)) isRuleStale = true;
    }

    const changed = unheard && changedIn(unheard);
    for (const id of changed?.entries ?? []) for (const changes of [structural, retyped, resuggested, touched]) changes.add(id);

    for (const id of storedOtherwise) {
      structural.add(id);
      retyped.add(id);
    }
    storedOtherwise.clear();

    // Keys that were missing while the Y.Doc held updates back and still are were deleted.
    if (!isHoldingUpdates()) {
      for (const id of readWhileWaiting) {
        structural.add(id);
        retyped.add(id);
        resuggested.add(id);
      }
      readWhileWaiting.clear();
    }

    // 1. Text: update the segments of every shared text that changed, and note whose text changed.
    // A shared text created in this transaction has no event of its own; it is read whole.
    const changes: TextChange[] = [];
    // For each changed shared text, the segment before this transaction of each token a change
    // touched (undefined: none). Other tokens' segments did not change.
    const textsBefore = new Map<string, Map<string, Segment | undefined>>();
    // Shared texts where a block boundary appeared or went; plain typing changes no boundary.
    const reshaped = new Set<string>();
    const record = (key: string, change: TextChange): void => {
      changes.push(change);
      noteMarkers(key, change.consumed, [...change.rebuilt.keys()]);
      let before = textsBefore.get(key);
      if (before === undefined) textsBefore.set(key, (before = new Map()));
      for (const [token, segment] of change.before) if (!before.has(token)) before.set(token, segment);
      if (!reshaped.has(key) && boundariesChanged(change)) reshaped.add(key);
    };
    const created = new Set<string>();
    const changedKeys = textEvents.filter((event) => event.target === textsMap && event instanceof Y.YMapEvent).map((event) => (event as Y.YMapEvent<unknown>).keysChanged as Set<string>);
    if (changed) changedKeys.push(changed.textKeys);
    for (const keys of changedKeys) {
      for (const key of keys) {
        const value: unknown = textsMap.get(key);
        const known = sharedTexts.get(key);
        if (known !== undefined && known.text === value) continue;
        created.add(key);
        if (known !== undefined) {
          // Replaced or deleted (only a hostile or broken peer does that): its segments are gone.
          sharedTexts.delete(key);
          byYText.delete(known.text);
          record(key, { consumed: new Set(known.segments.all()), rebuilt: new Map(), before: known.segments.segmentsByToken(), from: 0, to: 0 });
        }
        if (value instanceof Y.Text) record(key, register(key, value, new SegmentedText()).segments.apply(readContent(value, currentReviewIndex())));
      }
    }
    // The attributes come from reading the text again: review marks are records, which can change
    // what text shows without a text event (a peer's accept), or arrive in another update than it.
    const reread = new Set<SharedText>();
    // One for each change to a text, in order. There are more when an earlier one wasn't told of (see `afterTransaction`).
    const deltas = new Map<SharedText, DeltaOp[][]>();
    const addDelta = (shared: SharedText, delta: DeltaOp[]): void => void (deltas.get(shared)?.push(delta) ?? deltas.set(shared, [delta]));
    for (const event of textEvents) {
      const key = event.path[0];
      if (!(event instanceof Y.YTextEvent) || typeof key !== "string" || created.has(key)) continue;
      const shared = sharedTexts.get(key);
      if (shared !== undefined && shared.text === event.target) addDelta(shared, textDeltas.get(event)!);
    }
    for (const shared of changed?.texts ?? []) if (!created.has(shared.key) && sharedTexts.get(shared.key) === shared) addDelta(shared, deltaSince(shared.text, unheard!));
    for (const [shared, inOrder] of deltas) {
      reread.add(shared);
      // Without records (and none just removed from it), the text shows its formatting: Yjs's delta
      // is already what it shows, unless a pair was cut without it saying so.
      const isAsItsEventSays = unheard === undefined && inOrder.length === 1 && reviewRecords.length === 0 && reviewTexts !== "all" && !reviewTexts.has(shared) && !cutTexts.has(shared);
      const last = inOrder.pop()!;
      for (const delta of inOrder) record(shared.key, shared.segments.apply(delta));
      record(shared.key, shared.segments.apply(isAsItsEventSays ? last : effectiveDelta(last, cellsOf(shared.segments.all()), readContent(shared.text, currentReviewIndex()))));
    }
    const marked = reviewTexts === "all" ? sharedTexts.values() : reviewTexts;
    for (const shared of marked) {
      if (reread.has(shared) || created.has(shared.key) || sharedTexts.get(shared.key) !== shared) continue;
      reread.add(shared);
      const delta = effectiveDelta([], cellsOf(shared.segments.all()), readContent(shared.text, currentReviewIndex()));
      if (delta.length > 0) record(shared.key, shared.segments.apply(delta));
    }
    entriesChange();
    guestsBefore.clear();
    const rebuilt = new Map<Segment, readonly Piece[]>();
    const touch = (segment: Segment): void => {
      if (segment.boundary === null) return;
      touched.add(segment.boundary.block);
      const claimant = guests.get(segment.boundary.token) ?? claimantIn(segment);
      if (claimant !== undefined) touched.add(claimant);
    };
    const wasShown = new Set<BlockId>();
    for (const change of changes) {
      for (const { boundary } of change.consumed) if (boundary !== null && shownParent.has(boundary.block)) wasShown.add(boundary.block);
    }
    for (const change of changes) {
      for (const segment of change.consumed) touch(segment);
      for (const [segment, pieces] of change.rebuilt) {
        rebuilt.set(segment, pieces);
        touch(segment);
      }
    }
    /** A block's segment before this change, from where its entry said its text was. */
    const remnantsBefore = remnants;
    const segmentBefore = (id: BlockId, place = previousPlaces.has(id) ? previousPlaces.get(id) : places.get(id)): Segment | undefined => {
      place ??= remnantsBefore.get(id);
      if (place === undefined) return undefined;
      const changed = textsBefore.get(place.text);
      const before = changed?.has(place.token) === true ? changed.get(place.token) : sharedTexts.get(place.text)?.segments.segmentOf(place.token);
      if (remnantsBefore.has(id)) return before;
      const owner = guestsBefore.has(place.token) ? guestsBefore.get(place.token) : guests.get(place.token);
      return before !== undefined && (owner ?? before.boundary?.block) === id ? before : undefined;
    };
    for (const [key, segments] of textsBefore) for (const token of segments.keys()) toReview.set(token, key);
    for (const id of [...structural, ...touched]) {
      const place = storedText(id)?.place;
      if (place !== undefined) toReview.set(place.token, place.text);
      const last = places.get(id);
      if (last !== undefined) toReview.set(last.token, last.text);
    }
    for (const id of settleHomes([...structural, ...touched])) {
      structural.add(id);
      retyped.add(id);
      resuggested.add(id);
      touched.add(id);
    }

    // 2. Entries.
    // How the blocks that go were shown: reading their entries forgets it, and a join below needs it.
    const goneForms = new Map<BlockId, { readonly type: string; readonly text: LimitedText | undefined }>();
    const previousTypes = new Map<BlockId, TypeAndAttrs | undefined>();
    for (const id of retyped) previousTypes.set(id, typesAndAttrs.get(id));
    const previousSuggestions = new Map<BlockId, BlockSuggestion | undefined>();
    for (const id of resuggested) previousSuggestions.set(id, suggestionOf(id));
    const previousPlaces = new Map<BlockId, TextPlace | undefined>();
    for (const id of [...structural, ...retyped, ...resuggested, ...touched]) previousPlaces.set(id, places.get(id));
    // A block that leaves or joins a parent (shown or not) can leave it without shown children, or give it one (see createPlacer).
    const affectedParents = new Set<BlockId>();
    for (const id of previousPlaces.keys()) {
      const parent = positions.get(id)?.parent;
      if (parent !== undefined && parent !== null) affectedParents.add(parent);
    }
    for (const id of previousPlaces.keys()) {
      if (!entries.has(id) && shownParent.has(id)) goneForms.set(id, { type: shownTypeOf(id).type, text: limitedTexts.get(id) });
      if (positions.has(id) || storedEntries.has(id) || refused.has(id) || removedPlaces.has(id)) readStored(id);
    }
    // A block whose new parent waits keeps its last place only while its type may be there: its new
    // type, or its last parent's, can land first. Otherwise it is not placed, as `readDoc` has it,
    // until its parent lands (#736). A type that waits itself gives way instead (see settleUntyped).
    const dropMisfit = (id: BlockId): void => {
      const entry = entries.get(id);
      const parent = positions.get(id)?.parent;
      if (!readWhileWaiting.has(id) || entry === undefined || parent === undefined || entry.has(field.parent) || !entry.has(field.type)) return;
      const holder: unknown = parent === null ? null : entries.get(parent);
      // A peer can put anything in the map; only Y.Maps are blocks.
      if (holder !== null && !(holder instanceof Y.Map && holder.has(field.type))) return;
      if (allowsChild(holder === null ? null : readType(holder as Y.Map<unknown>), readType(entry))) return;
      if (parent !== null) affectedParents.add(parent);
      if (!previousPlaces.has(id)) previousPlaces.set(id, places.get(id));
      structural.add(id);
      setStored(id, undefined);
    };
    if (readWhileWaiting.size > 0) {
      for (const id of new Set([...structural, ...retyped])) {
        dropMisfit(id);
        for (const child of [...(storedChildren.get(id) ?? [])]) dropMisfit(child);
      }
    }
    // A new child, even one that is hidden, can keep a parent from being left without shown children, or the reverse.
    for (const id of previousPlaces.keys()) {
      const parent = positions.get(id)?.parent;
      if (parent !== undefined && parent !== null) affectedParents.add(parent);
    }

    /** What the lines that changed were made of, where one of them held a block, and the line each segment was in. */
    const partsBefore = new Map<BlockId, LinePart[]>();
    const lineBefore = new Map<Segment, BlockId>();
    /** The lines whose text to compare, when a block was or is held in them. */
    const relined = new Set<BlockId>();
    const newlyHeld: BlockId[] = [];
    if (hasMarkers()) {
      const heldBefore = held;
      const ownersOfRemnants = remnantOwners;
      const now = isRuleDue() ? heldNow() : held;
      const affected = new Set([...touched, ...structural]);
      if (ownersOfRemnants.size + remnantOwners.size > 0) {
        for (const changed of textsBefore.values()) for (const token of changed.keys()) for (const owners of [ownersOfRemnants, remnantOwners]) if (owners.has(token)) affected.add(owners.get(token)!);
      }
      held = now;
      if (now !== heldBefore) {
        for (const id of new Set([...heldBefore.holderOf.keys(), ...now.holderOf.keys()])) {
          if (heldBefore.holderOf.get(id) !== now.holderOf.get(id)) affected.add(id);
          const isHeld = now.holderOf.has(id);
          if (heldBefore.holderOf.has(id) === isHeld || remnants.has(id) || remnantsBefore.has(id)) continue;
          if (!previousPlaces.has(id)) previousPlaces.set(id, places.get(id));
          structural.add(id);
          if (!isHeld) readStored(id);
          const parent = positionOf(id)?.parent;
          if (parent !== undefined && parent !== null) affectedParents.add(parent);
          if (!isHeld) continue;
          if (shownParent.has(id)) {
            goneForms.set(id, { type: shownTypeOf(id).type, text: limitedTexts.get(id) });
            newlyHeld.push(id);
          }
          hide(id);
        }
      }
      for (const id of affected) {
        const [was, is] = [heldBefore.lineOf(id), now.lineOf(id)];
        for (const line of [was, is]) {
          if (!heldBefore.isHolding(line)) continue;
          relined.add(line);
          const own = partsBefore.has(line) || heldBefore.holderOf.has(line) ? undefined : segmentBefore(line);
          if (own === undefined) continue;
          const parts = lineParts(line, own, heldBefore, segmentBefore);
          partsBefore.set(line, parts);
          for (const { segment } of parts) lineBefore.set(segment, line);
        }
        if (now.isHolding(is) || heldBefore.holderOf.has(is)) relined.add(is);
      }
      const apart = new Map(rebuilt);
      for (const id of relined) for (const { block, segment } of partsNow(id)) if (block !== id) rebuilt.delete(segment);
      for (const id of relined) {
        const segment = shownSegmentOf(id);
        if (segment === undefined || now.holderOf.has(id)) continue;
        const pieces: Piece[] = [];
        const piecesIn = new Map<Segment, readonly Piece[]>();
        for (const part of partsNow(id)) {
          let own = piecesIn.get(part.segment);
          if (own === undefined) piecesIn.set(part.segment, (own = apart.get(part.segment) ?? unchangedPieces(part.segment)));
          // Text ends where a marker is, so no piece is on both sides of one.
          let at = 0;
          for (const piece of own) {
            if (at >= part.from && at < part.to) pieces.push(piece);
            at += piece.kind === "text" ? piece.text.length : 1;
          }
        }
        rebuilt.set(segment, pieces);
      }
    }
    /** Whether a segment was text of a line that is still there. */
    const wasTextOf = (id: BlockId, segment: Segment): boolean => textChanges.get(id)?.before === segment || (lineBefore.get(segment) === id && textChanges.has(id));

    // 3. A shown text block whose text is now somewhere else (its entry names another boundary,
    // or its boundary appeared or went) leaves and comes back as a new block. The others whose
    // segment changed get text ops at the end.
    const textChanges = new Map<BlockId, { before: Segment; after: Segment }>();
    // Shown parents that blocks left in this transaction: each may have no shown child now.
    const left = new Set<BlockId>();
    const leaves = (id: BlockId): void => {
      const parent = shownParent.get(id) ?? null;
      if (parent !== null) left.add(parent);
    };
    const retexted: BlockId[] = [];
    const ownersBefore = new Map<Segment, BlockId>();
    for (const [id, placeBefore] of previousPlaces) {
      if (!shownParent.has(id)) continue;
      const had = segmentBefore(id, placeBefore);
      if (had !== undefined) ownersBefore.set(had, id);
      const after = segmentOf(id)?.segment;
      if (placeBefore?.token !== places.get(id)?.token || (had === undefined) !== (after === undefined)) retexted.push(id);
      else if (had !== undefined && after !== undefined && had !== after) textChanges.set(id, { before: had, after });
    }
    const isRetexted = new Set(retexted);
    for (const [segment, id] of lineBefore) if (shownParent.has(id)) ownersBefore.set(segment, id);
    for (const id of relined) {
      const [had, after] = [segmentBefore(id), shownSegmentOf(id)];
      if (shownParent.has(id) && had !== undefined && after !== undefined && !held.holderOf.has(id) && !isRetexted.has(id)) textChanges.set(id, { before: had, after });
    }
    for (const id of newlyHeld) {
      textChanges.delete(id);
      if (!isRetexted.has(id)) retexted.push(id);
    }
    // So does a block that is of another kind now: the engine has no operation for that.
    const rekinded = new Set([...previousPlaces.keys(), ...inDoubt].filter(isKindChanged));
    for (const id of stale) {
      textChanges.delete(id);
      if (shownParent.has(id)) rekinded.add(id);
    }
    stale.clear();
    // For each block that a split or join below takes text from or gives text to: the parts its text in the editor's
    // Doc is made of, in order. And the same parts by the segment they are of.
    const textOf = new Map<BlockId, SegmentPart[]>();
    const partsOfSegment = new Map<Segment, SegmentPart[]>();
    const trackText = (id: BlockId, segment: Segment): SegmentPart[] => {
      const parts = (partsBefore.get(id) ?? [{ segment, from: 0, to: segment.length }]).map((part) => ({ blockId: id, segment: part.segment, from: part.from, to: part.to }));
      textOf.set(id, parts);
      for (const part of parts) partsOfSegment.set(part.segment, []);
      for (const part of parts) partsOfSegment.get(part.segment)!.push(part);
      return parts;
    };
    // A block that is gone, with text of it now in another block, is joined to that block, so carets, selections and
    // undo steps follow the text (#730). After the removals: a caret in a block removed between the two goes to where
    // they meet.
    const joined = new Map<BlockId, { readonly into: BlockId; readonly segment: Segment }>();
    const vanished = new Map<Segment, BlockId>();
    for (const id of retexted) {
      const before = segmentBefore(id, previousPlaces.get(id));
      if (before === undefined || (entries.has(id) && !held.holderOf.has(id))) continue;
      vanished.set(before, id);
      for (const { segment } of partsBefore.get(id) ?? []) vanished.set(segment, id);
    }
    // One form can't stand for text shown under different limits. So blocks with different ones join only while all of
    // their text is shown as stored (the form is then worked out after the change); else the text is removed and inserted.
    const groups = new Map<BlockId, { hasForm: boolean; isMixed: boolean }>();
    const canJoin = (into: BlockId, gone: BlockId): boolean => {
      // It is taken out and put back with all its text.
      if (rekinded.has(into)) return false;
      const [text, joining] = [limitedTexts.get(into), goneForms.get(gone)];
      const type = shownTypes.get(into)?.type ?? (previousTypes.get(into) ?? typeAndAttrsOf(into)).type;
      const isAlike = (text?.limits ?? forms.limitsOf(type)) === (joining?.text?.limits ?? forms.limitsOf(joining?.type ?? ""));
      const group = groups.get(into) ?? { hasForm: text !== undefined, isMixed: false };
      const hasForm = group.hasForm || joining?.text !== undefined;
      const isMixed = group.isMixed || !isAlike;
      if (hasForm && isMixed) return false;
      groups.set(into, { hasForm, isMixed });
      return true;
    };
    if (vanished.size > 0) {
      const joinsInto = new Map<BlockId, number>();
      for (const [segment, pieces] of rebuilt) {
        const id = ownerOf(segment);
        let into = id !== undefined && textChanges.get(id)?.after === segment ? id : undefined;
        for (const { origin } of pieces) {
          if (origin === null) continue;
          const from = origin.segment;
          const gone = vanished.get(from);
          if (gone === undefined || joined.has(gone)) {
            // A new block has no text yet: what follows this piece joins the block the piece is in, which is split below.
            const owner = gone === undefined ? (lineBefore.get(from) ?? ownerOf(from)) : joined.get(gone)!.into;
            if (into === undefined && owner !== undefined && (gone !== undefined || wasTextOf(owner, from))) into = owner;
            continue;
          }
          const count = into === undefined ? 0 : (joinsInto.get(into) ?? 0);
          if (into === undefined || count >= maxJoinsPerBlock || !canJoin(into, gone)) continue;
          joinsInto.set(into, count + 1);
          joined.set(gone, { into, segment: from });
        }
      }
    }
    for (const id of [...retexted.filter((each) => !joined.has(each)), ...rekinded, ...joined.keys()]) {
      if (!shownParent.has(id)) continue;
      leaves(id);
      const join = joined.get(id);
      if (join === undefined) ops.push({ type: "remove_block", blockId: id });
      else {
        const merge: Operation = { type: "merge_block", blockId: id, intoBlockId: join.into };
        ops.push(merge);
        if (!textOf.has(join.into)) trackText(join.into, textChanges.get(join.into)!.before);
        const text = goneForms.get(id)?.text;
        if (text !== undefined || limitedTexts.has(join.into)) {
          joinedTexts.set(merge, { at: textOf.get(join.into)!.reduce((length, { from, to }) => length + to - from, 0), text });
        }
        const parts = trackText(id, join.segment);
        for (const part of parts) part.blockId = join.into;
        textOf.delete(id);
        textOf.get(join.into)!.push(...parts);
      }
      for (const gone of shownSubtree(id).reverse()) {
        // By identity: its place among equal keys may have changed with its text.
        const list = siblingsOf(shownParent.get(gone) ?? null);
        list.splice(list.indexOf(shownSibling.get(gone)!), 1);
        shownParent.delete(gone);
        shownSibling.delete(gone);
        childrenOf.delete(gone);
        structural.add(gone);
      }
    }

    // 4. Placement. Which blocks may now sit somewhere else: changed ones, anything near a cycle,
    // the stored children of every block that appears or disappears, and childless blocks whose type
    // came or went: whether a block with no stored child is shown depends on its type (see needsStoredChild).
    // Stored positions and the shown tree do not change in this loop, so levels are worked out
    // once per block from its parent's (see createPlacer).
    const next = new Map<BlockId, Placement>();
    const childless = [...retyped].filter((id) => (storedChildren.get(id)?.size ?? 0) === 0 && !places.has(id));
    // Where a block in a removed container shows depends on the blocks around that, and whether it does on what is in it.
    const canChangePlaces = (): boolean => {
      if (structural.size > 0 || retyped.size > 0 || relined.size > 0) return true;
      for (const [id, before] of previousPlaces) if (before?.token !== places.get(id)?.token) return true;
      for (const [key, before] of textsBefore) {
        const segments = sharedTexts.get(key)?.segments;
        for (const [token, segment] of before) if ((segment?.length ?? 0) === 0 !== ((segments?.segmentOf(token)?.length ?? 0) === 0)) return true;
      }
      return false;
    };
    const reconsidered = occupied.size > 0 && canChangePlaces() ? [...strays(), ...placesOfStrays()] : [];
    const queue = [...structural, ...hoisted, ...affectedParents, ...left, ...childless, ...inDoubt, ...reconsidered];
    const placer = placerOfStored();
    // A cycle's members are queued once, not once for every block below the cycle.
    const queuedCycles = new Set<readonly BlockId[]>();
    const shownLevels = new Map<BlockId, number>();
    const shownLevelBefore = (id: BlockId): number => {
      const chain: BlockId[] = [];
      let level = 0;
      for (let current: BlockId | null = id; current !== null && chain.length <= MAX_BLOCK_DEPTH; current = shownParent.get(current) ?? null) {
        const found = shownLevels.get(current);
        if (found !== undefined) {
          level = found;
          break;
        }
        chain.push(current);
      }
      for (let i = chain.length - 1; i >= 0; i--) shownLevels.set(chain[i]!, ++level);
      return shownLevels.get(id)!;
    };
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (next.has(id)) continue;
      const placement = placer.placementOf(id);
      next.set(id, placement);
      const cycle = placer.cycleOf(id);
      if (cycle !== undefined && !queuedCycles.has(cycle)) {
        queuedCycles.add(cycle);
        for (const member of cycle) if (!next.has(member)) queue.push(member);
      }
      // A block that appears, disappears or moves can leave its parents without shown children,
      // or give them one (they are shown only while one of their children is).
      if (shownParent.has(id) !== placement.isShown || (placement.isShown && shownParent.get(id) !== placement.parent)) {
        for (const parent of [positions.get(id)?.parent, shownParent.get(id), placement.isShown ? placement.parent : null]) if (parent !== undefined && parent !== null && !next.has(parent)) queue.push(parent);
      }
      // Blocks stored under one that can't hold them follow it wherever it goes.
      const below = storedChildren.get(id);
      if (below !== undefined && below.size > 0 && positions.has(id) && (rekinded.has(id) || !canHoldBlocks(id))) for (const child of below) if (!next.has(child)) queue.push(child);
      // A block that appears, disappears or changes level moves its stored children's level too,
      // which can take them past MAX_BLOCK_DEPTH or back.
      if (shownParent.has(id) !== placement.isShown || (placement.isShown && placement.level !== shownLevelBefore(id))) {
        for (const child of storedChildren.get(id) ?? []) if (!next.has(child)) queue.push(child);
      }
    }
    for (const [id, placement] of next) {
      if (placement.isShown && placement.parent === null && placement.after === undefined && positions.get(id)?.parent !== null) hoisted.add(id);
      else hoisted.delete(id);
      if (placement.after !== undefined) shownAfter.set(id, placement.after);
      else shownAfter.delete(id);
    }

    // Sort keys of blocks that sort by their text, in every shared text whose blocks changed; the
    // shown ones whose key changed move.
    // Only texts whose keys can change: a boundary or an entry's place, position or flag changed.
    const resorted = new Set<string>([...reshaped, ...created]);
    for (const [id, before] of previousPlaces) {
      const after = places.get(id);
      if (before?.token === after?.token && before?.text === after?.text && !structural.has(id)) continue;
      if (before !== undefined) resorted.add(before.text);
      if (after !== undefined) resorted.add(after.text);
    }
    for (const id of next.keys()) {
      const text = places.get(id)?.text;
      if (text !== undefined) resorted.add(text);
    }
    for (const key of resorted) {
      resortText(key, placedParentIn(placer));
      for (const segment of sharedTexts.get(key)?.segments.all() ?? []) {
        const id = ownerOf(segment);
        if (id !== undefined && !next.has(id) && shownSibling.has(id) && !isSameKey(shownSibling.get(id)!.order, sortKeyOf(id))) next.set(id, placer.placementOf(id));
      }
    }

    // Typing changes nobody's place.
    if (next.size > 0 || resorted.size > 0) for (const id of shownAfter.keys()) {
      if (!next.has(id) && shownSibling.has(id) && !isSameKey(shownSibling.get(id)!.order, sortKeyOf(id))) next.set(id, placer.placementOf(id));
    }

    const inserted = new Set<BlockId>();
    const moved: BlockId[] = [];
    const removed = new Set<BlockId>();
    for (const [id, placement] of next) {
      const wasShown = shownParent.has(id);
      if (placement.isShown && !wasShown) inserted.add(id);
      else if (!placement.isShown && wasShown) removed.add(id);
      else if (placement.isShown) {
        if (shownParent.get(id) !== placement.parent || !isSameKey(shownSibling.get(id)?.order, sortKeyOf(id))) moved.push(id);
      }
    }
    for (const id of [...moved, ...removed]) leaves(id);
    const finalParent = (id: BlockId): BlockId | null => {
      const placement = next.get(id);
      return placement?.isShown ? placement.parent : (shownParent.get(id) ?? null);
    };

    // The editor refuses any op that nests blocks past MAX_BLOCK_DEPTH, so every op below leaves
    // the shown tree within it: removals first, then moves and new blocks, shallowest final level
    // first, each into a parent already at its final level.
    const pendingMoves = new Set(moved);
    /** Moves a shown block to the top level, where it and its subtree are always within the limit. */
    const moveToTop = (id: BlockId): void => {
      const from = { parentId: shownParent.get(id) ?? null, index: unplace(id) };
      const index = place(id, null, sortKeyOf(id));
      ops.push({ type: "move_block", blockId: id, parentId: null, index, from });
      if (!pendingMoves.has(id)) {
        pendingMoves.add(id);
        moved.push(id);
      }
    };

    // 4a. Removals: only the topmost; descendants go with them, except blocks that stay shown,
    // which first go to the top level and move to their place in 4b.
    for (const id of removed) {
      if (!shownParent.has(id)) continue;
      const parent = shownParent.get(id) ?? null;
      if (parent !== null && removed.has(parent)) continue;
      const inside = [id];
      for (let i = 0; i < inside.length; i++) {
        // A copy: moveToTop takes the child out of this very list.
        for (const child of (childrenOf.get(inside[i]!) ?? []).slice()) {
          if (next.get(child.id)?.isShown === true) moveToTop(child.id);
          else inside.push(child.id);
        }
      }
      ops.push({ type: "remove_block", blockId: id });
      for (const gone of shownSubtree(id).reverse()) {
        unplace(gone);
        childrenOf.delete(gone);
      }
    }

    // 4b. Moves and new blocks, shallowest final level first, so each one's final parent is in
    // place before it arrives and no move puts a block inside itself. A new block's new children
    // travel inside it.
    const newChildren = new Map<BlockId | null, Sibling[]>();
    for (const id of inserted) {
      const parent = finalParent(id);
      const list = newChildren.get(parent) ?? [];
      list.push({ id, order: sortKeyOf(id) });
      newChildren.set(parent, list);
    }
    for (const list of newChildren.values()) list.sort(sortSiblings);
    // A new block that takes over text of a shown block is written as a split of it (then a move, when it belongs
    // somewhere else), so carets, selections and undo steps follow the text (#720).
    const splits = new Map<Segment, number>();
    /** The parts of a segment that blocks in the editor's Doc have, or undefined when no shown block has its text. */
    const partsOf = (segment: Segment): SegmentPart[] | undefined => {
      const id = lineBefore.get(segment) ?? ownerOf(segment);
      if (!partsOfSegment.has(segment) && id !== undefined && wasTextOf(id, segment)) trackText(id, segment);
      const parts = partsOfSegment.get(segment);
      return parts?.every(({ blockId }) => shownParent.has(blockId)) ? parts : undefined;
    };
    /** Where the first text a new block takes over was, or undefined when it takes none, or a split would cost too much. */
    const takenFrom = (id: BlockId): Origin | undefined => {
      const segment = segmentOf(id)?.segment;
      const pieces = segment && rebuilt.get(segment);
      const first = pieces?.find(({ origin }) => origin !== null && partsOf(origin.segment) !== undefined)?.origin;
      if (!first) return undefined;
      const count = splits.get(first.segment) ?? 0;
      if (count >= maxSplitsPerSegment) return undefined;
      splits.set(first.segment, count + 1);
      return first;
    };
    /** The ops that put a new block, already placed, where it belongs by splitting the block that has its text. */
    const splitInto = (block: Block, taken: Origin): Operation[] => {
      const part = partsOfSegment.get(taken.segment)!.find(({ from, to }) => taken.offset >= from && taken.offset < to)!;
      const original = part.blockId;
      const text = textOf.get(original)!;
      const at = text.indexOf(part);
      const offset = text.slice(0, at).reduce((length, { from, to }) => length + to - from, taken.offset - part.from);
      // The new block takes the rest of that part, and the parts after it.
      const rest: SegmentPart = { ...part, from: taken.offset };
      partsOfSegment.get(taken.segment)!.push(rest);
      part.to = taken.offset;
      const tail = [rest, ...text.splice(at + 1)];
      for (const each of tail) each.blockId = block.id;
      textOf.set(block.id, tail);
      const parentId = shownParent.get(block.id) ?? null;
      const index = indexOfShown(block.id);
      const beside = shownParent.get(original) ?? null;
      const place = indexOfShown(original);
      // The new block is in the list already, but not yet in the editor's Doc.
      const from = { parentId: beside, index: (beside === parentId && index < place ? place - 1 : place) + 1 };
      const ops: Operation[] = [
        {
          type: "split_block",
          blockId: original,
          offset,
          newBlockId: block.id,
          newBlockType: block.type,
          newBlockAttrs: block.attrs ?? {},
          ...(block.extra === undefined ? {} : { newBlockExtra: block.extra }),
        },
      ];
      if (beside !== parentId || from.index !== index) ops.push({ type: "move_block", blockId: block.id, parentId, index, from });
      if (block.suggestion !== undefined) ops.push({ type: "set_block", blockId: block.id, suggestion: block.suggestion, previous: { blockType: block.type, ...attrsField(block.attrs) } });
      return ops;
    };
    /** New blocks inside the snapshot being taken that are split off after it, in document order. */
    let toSplitOff: { readonly block: Block; readonly taken: Origin }[] = [];
    const snapshot = (id: BlockId): Block => {
      const { type, attrs } = typeAndAttrsOf(id);
      shownKinds.set(id, kindNow(id));
      // Stored attrs may be briefly missing (see readStored), so use the last known ones.
      const { attrs: _storedAttrs, suggestion: _storedSuggestion, ...shallow } = readShallowBlock(id, entries.get(id)!, kindNow(id), storedContentOf(id));
      const suggestion = suggestionOf(id);
      const block: Block = { ...shallow, type, ...attrsField(attrs), ...(suggestion === undefined ? {} : { suggestion }) };
      if (block.children === undefined) return block;
      const children: Block[] = [];
      for (const { id: child, order } of newChildren.get(id) ?? []) {
        place(child, id, order);
        const block = snapshot(child);
        const taken = takenFrom(child);
        if (taken === undefined) children.push(block);
        else toSplitOff.push({ block, taken });
      }
      return { ...block, children };
    };
    const depths = new Map<BlockId, number>();
    const depthOf = (id: BlockId): number => {
      const known = depths.get(id);
      if (known !== undefined) return known;
      const parent = finalParent(id);
      const depth = parent === null ? 0 : depthOf(parent) + 1;
      depths.set(id, depth);
      return depth;
    };
    // Each block waiting to move, under the nearest block above it that also waits to move.
    const waitingBelow = new Map<BlockId, BlockId[]>();
    for (const id of moved) {
      let above = shownParent.get(id) ?? null;
      for (let steps = 0; above !== null && !pendingMoves.has(above) && steps < MAX_BLOCK_DEPTH; steps++) above = shownParent.get(above) ?? null;
      if (above === null || !pendingMoves.has(above)) continue;
      const list = waitingBelow.get(above) ?? [];
      list.push(id);
      waitingBelow.set(above, list);
    }
    /**
     * Before `id` moves deeper, blocks below it that still wait to move go to the top level, so
     * they cannot take its subtree past the limit. What stays below `id` then sits as it will at
     * the end, so it fits. A block that moves up or stays at its level fits already.
     */
    const makeRoom = (id: BlockId): void => {
      let depth = 0;
      for (let above = shownParent.get(id) ?? null; above !== null && depth <= MAX_BLOCK_DEPTH; above = shownParent.get(above) ?? null) depth++;
      if (depthOf(id) <= depth) return;
      for (const waiting of waitingBelow.get(id) ?? []) if (pendingMoves.has(waiting)) moveToTop(waiting);
    };
    const arrivals = [...moved, ...inserted].sort((a, b) => depthOf(a) - depthOf(b));
    for (const id of arrivals) {
      const parent = finalParent(id);
      if (inserted.has(id)) {
        if (shownParent.has(id)) continue; // inside a new parent's snapshot
        const index = place(id, parent, sortKeyOf(id));
        const block = snapshot(id);
        const taken = takenFrom(id);
        if (taken !== undefined) toSplitOff.push({ block, taken });
        else {
          // Such lines as empty ones, and then what was typed in them: an undo can then tell that their former text didn't come back (#1302).
          const typed: Operation[] = [];
          ops.push({ type: "insert_block", parentId: parent, index, block: removedKeepingText.size === 0 ? block : withoutLateText(block, typed) }, ...typed);
        }
        for (const each of toSplitOff) ops.push(...splitInto(each.block, each.taken));
        toSplitOff = [];
        continue;
      }
      pendingMoves.delete(id);
      makeRoom(id);
      const from = { parentId: shownParent.get(id) ?? null, index: unplace(id) };
      const index = place(id, parent, sortKeyOf(id));
      if (from.parentId === parent && from.index === index) continue;
      ops.push({ type: "move_block", blockId: id, parentId: parent, index, from });
    }

    // 5. Type and attrs, then text, for blocks that were shown before and still are. A block
    // whose kept type no longer fits also changes type, new blocks included (after their insert).
    const settled = settleUntyped([...retyped, ...inserted, ...moved], left);
    const setBlock = (id: BlockId, before: TypeAndAttrs | undefined): void => {
      const after = typesAndAttrs.get(id);
      if (before === undefined || after === undefined) return;
      if (before.type === after.type && canonicalJson(before.attrs ?? {}) === canonicalJson(after.attrs ?? {})) return;
      ops.push({
        type: "set_block",
        blockId: id,
        blockType: after.type,
        attrs: after.attrs ?? {},
        previous: { blockType: before.type, ...attrsField(before.attrs) },
      });
    };
    for (const id of retyped) {
      if (shownParent.has(id) && !inserted.has(id)) setBlock(id, previousTypes.get(id));
    }
    for (const [id, kept] of settled) {
      if (!retyped.has(id) || inserted.has(id)) setBlock(id, kept);
    }
    // The suggestion on its own, after the type: a peer may have changed either one, or both.
    for (const id of resuggested) {
      if (!shownParent.has(id) || inserted.has(id)) continue;
      const before = previousSuggestions.get(id);
      const after = suggestionOf(id);
      if (isSameJson(before ?? null, after ?? null)) continue;
      const { type, attrs } = typeAndAttrsOf(id);
      ops.push({ type: "set_block", blockId: id, suggestion: after ?? null, previous: { blockType: type, ...attrsField(attrs), ...(before === undefined ? {} : { suggestion: before }) } });
    }
    for (const [id, { before, after }] of textChanges) {
      if (!shownParent.has(id) || inserted.has(id)) continue;
      // A segment this change did not build (a duplicate boundary that became the first): all new.
      if (!textOf.has(id)) ops.push(...textOperations(id, partsBefore.get(id) ?? [{ segment: before, from: 0, to: before.length }], rebuilt.get(after) ?? piecesOf(after), encoding));
    }
    for (const [id, parts] of textOf) {
      if (!shownParent.has(id)) continue;
      const after = segmentOf(id)!.segment;
      ops.push(...textOperations(id, parts, rebuilt.get(after) ?? piecesOf(after), encoding));
    }
    ops.push(...settleAwaitingTypes());
    noteMovedText(rebuilt, ownersBefore, partsBefore);
    for (const [segment, pieces] of rebuilt) {
      const { boundary } = segment;
      if (boundary === null || (isShownSegment(segment) && !isStray(boundary.block))) continue;
      let offset = 0;
      for (const piece of pieces) {
        const from = piece.origin?.segment.boundary?.block;
        if (from !== undefined && from !== boundary.block && wasShown.has(from)) {
          for (const { key, segments } of sharedTexts.values()) if (segments.segmentOf(boundary.token) === segment) strayTexts.push({ key, token: boundary.token, offset });
          break;
        }
        offset += piece.kind === "text" ? piece.text.length : 1;
      }
    }
    return ops;
  };

  const isShownSegment = (segment: Segment): boolean => {
    const id = ownerOf(segment);
    return id !== undefined && shownParent.has(held.lineOf(id)) && segmentOf(id)?.segment === segment;
  };

  /**
   * Text that a remote change left in another shown block than before. Text it left in a suggested new one isn't new with that
   * (#786); only here can that be told, since nothing stored says where text was.
   */
  let movedText: MovedText[] = [];
  const noteMovedText = (rebuilt: ReadonlyMap<Segment, readonly Piece[]>, ownersBefore: ReadonlyMap<Segment, BlockId>, partsBefore: ReadonlyMap<BlockId, readonly LinePart[]>): void => {
    for (const [segment, pieces] of rebuilt) {
      const blockId = ownerOf(segment);
      if (blockId === undefined || !isShownSegment(segment)) continue;
      let offset = 0;
      for (const piece of pieces) {
        const end = offset + (piece.kind === "text" ? piece.text.length : 1);
        const before = piece.origin?.segment;
        const source = before && (ownersBefore.get(before) ?? before.boundary?.block);
        const parts = source === undefined ? undefined : partsBefore.get(source);
        const sourceFrom = parts === undefined ? (piece.origin?.offset ?? 0) : offsetInParts(parts, before!, piece.origin!.offset);
        if (source !== undefined && source !== blockId) {
          const last = movedText[movedText.length - 1];
          if (last?.blockId === blockId && last.source === source && last.to === offset && last.sourceFrom + offset - last.from === sourceFrom) movedText[movedText.length - 1] = { ...last, to: end };
          else movedText.push({ source, sourceFrom, blockId, from: offset, to: end });
        }
        offset = end;
      }
    }
  };
  const takeMovedText = (): MovedText[] => {
    const taken = movedText;
    movedText = [];
    return taken;
  };

  /**
   * Text that was shown until a remote change and is now in the segment of a block that isn't, from
   * `offset` on. A join deletes what lies between the two blocks' texts. When someone split a removed
   * block there at the same moment, their boundary is still in the way: the joined text is behind it,
   * in a block that went with the rest (#787), or is shown in a removed container's place (#775).
   */
  let strayTexts: { readonly key: string; readonly token: string; readonly offset: number }[] = [];
  const returnStrayText = (): void => {
    const found = strayTexts;
    strayTexts = [];
    for (const { key, token, offset } of found) {
      const shared = sharedTexts.get(key);
      const segment = shared?.segments.segmentOf(token);
      if (shared === undefined || segment === undefined || offset > segment.length) continue;
      const isShown = isShownSegment(segment);
      // A line kept for what was typed in it (see `isKeepingLateText`) shows the joined text too.
      if (isShown && (!isStray(segment.boundary!.block) || homes.has(segment.boundary!.block))) continue;
      const { segments, text } = shared;
      let ordinal = segments.ordinal(segment) - 1;
      let isJoinedAcross = segment.joined.length > 0;
      while (ordinal >= 0 && !isShownSegment(segments.at(ordinal)!)) {
        const between = segments.at(ordinal)!.boundary?.block;
        isJoinedAcross &&= between !== undefined && removedPlaces.has(positions.get(between)?.parent ?? "");
        ordinal--;
      }
      const before = segments.at(ordinal);
      if (ordinal < 0 || before === undefined) continue;
      // In a removed container's place it stays, unless it was joined into the block before: that join also deleted
      // the boundaries it saw in between, where removing a block keeps them.
      // Nor does it go to a line kept for what was typed in it: the join was made without knowing that this one was split off that.
      if (isShown && (!isJoinedAcross || homes.has(before.boundary?.block ?? ""))) continue;
      // As a join does: what lies between goes, with what was typed in blocks that are gone.
      const from = segments.startOf(before) + before.size;
      // Not one of this binding's own transactions: the editor hears of it like of any other change.
      ydoc.transact(() => text.delete(from, segments.indexIn(segment, offset) - from));
    }
  };

  // The events of one transaction come from two observers; they are collected and turned into
  // operations together once all observers have run.
  let pendingEntryEvents: Y.YEvent<any>[] = [];
  let pendingTextEvents: Y.YEvent<any>[] = [];
  const collect = (into: Y.YEvent<any>[]) => (events: Y.YEvent<any>[], transaction: Y.Transaction): void => {
    if (heardTransactions.has(transaction)) return;
    // Yjs computes changes lazily, and only while the transaction is being cleaned up.
    for (const event of events) {
      if (event instanceof Y.YTextEvent) textDeltas.set(event, deltaOf(event));
      else void event.changes;
    }
    into.push(...events);
  };
  const entriesObserver = (events: Y.YEvent<any>[], transaction: Y.Transaction): void => collect(pendingEntryEvents)(events, transaction);
  const textsObserver = (events: Y.YEvent<any>[], transaction: Y.Transaction): void => collect(pendingTextEvents)(events, transaction);
  // Shared texts holding characters that review mark records added or removed by peers name.
  let pendingReviewTexts: Set<SharedText> | "all" = new Set();
  const reviewObserver = (event: Y.YArrayEvent<unknown>, transaction: Y.Transaction): void => {
    reviewIndex = null;
    if (heardTransactions.has(transaction)) return;
    for (const item of event.changes.added) for (const value of item.content.getContent()) noteReach(value);
    if (pendingReviewTexts === "all") return;
    let lookups = 0;
    for (const item of [...event.changes.added, ...event.changes.deleted]) {
      for (const value of item.content.getContent()) {
        const record = readRecord(value);
        for (let i = 0; record !== undefined && i < record.runs.length; i += 3) {
          const client = record.runs[i]!;
          // Characters not here yet are read when their text arrives.
          const end = Math.min(record.runs[i + 1]! + record.runs[i + 2]!, Y.getState(ydoc.store, client));
          // Every item the run reaches: its ids can go on into items of another shared text.
          for (let clock = record.runs[i + 1]!; clock < end; ) {
            // Past a few thousand lookups, reading every text is cheaper.
            if (++lookups > reviewLookupLimit) {
              pendingReviewTexts = "all";
              return;
            }
            const struct = Y.getItem(ydoc.store, Y.createID(client, clock));
            const shared = struct instanceof Y.Item && struct.parent instanceof Y.Text ? byYText.get(struct.parent) : undefined;
            if (shared !== undefined) pendingReviewTexts.add(shared);
            clock = struct.id.clock + struct.length;
          }
        }
      }
    }
  };
  let leftOut: readonly BlockId[] = [];
  const reportLeftOut = (): void => {
    if (refused.size === 0 && leftOut.length === 0) return;
    const ids = leftOutBlocks(refused, (id) => storedChildren.get(id) ?? []);
    if (isSameJson(ids, leftOut)) return;
    leftOut = ids;
    options.onLeftOut?.(ids);
  };
  // How many of Yjs's current run of transactions the editor has heard of. Yjs starts a new list for each run, and only adds to it.
  let heardRun: { readonly transactions: readonly Y.Transaction[]; readonly count: number } | undefined;
  const afterTransaction = (transaction: Y.Transaction): void => {
    // A listener can have changed the Y.Doc again since, and nothing tells the two apart in what is stored now: the editor
    // gets all of it, and hears nothing more when Yjs comes to those changes (#781). Also when this one is its own: once Yjs
    // is done with it, it can clear what a later one deleted beside it.
    const run = ydoc._transactionCleanups;
    const unheard = changesSince(transaction, heardRun?.transactions === run ? heardRun.count : run.lastIndexOf(transaction), heardTransactions);
    heardRun = { transactions: run, count: run.length };
    if (unheard === undefined && heardTransactions.has(transaction)) return;
    const hasReviewChanges = pendingReviewTexts === "all" || pendingReviewTexts.size > 0;
    const hasReadsToRepeat = readWhileWaiting.size > 0 && !isHoldingUpdates();
    // A peer can write under the placeholder's client without touching a block; another is shown then, as in readDoc.
    const isPlaceholderUsed = placeholder !== undefined && isUsed(ydoc, placeholder);
    if (unheard === undefined && pendingEntryEvents.length === 0 && pendingTextEvents.length === 0 && !hasReviewChanges && !hasReadsToRepeat && !isPlaceholderUsed) return;
    // Without the events of what is read at once. A listener that threw can have kept Yjs from telling of an earlier
    // change, though: what its events say comes first.
    for (const each of unheard?.transactions ?? []) heardTransactions.add(each);
    const isLeft = (event: Y.YEvent<any>): boolean => !heardTransactions.has(event.transaction);
    const events = pendingEntryEvents.filter(isLeft);
    const textEvents = pendingTextEvents.filter(isLeft);
    let reviewTexts = pendingReviewTexts;
    pendingEntryEvents = [];
    pendingTextEvents = [];
    pendingReviewTexts = new Set();
    if (unheard?.transactions.some(({ changed }) => changed.has(reviewRecords as never))) {
      reviewIndex = null;
      for (const value of reviewRecords) noteReach(value);
      reviewTexts = "all";
    }
    const taken = takePlaceholder();
    const rootsBefore = siblingsOf(null).length;
    const ops = withPlaceholder(operationsFromYEvents(events, textEvents, reviewTexts, unheard || textEvents.length === 0 ? new Set() : textsWithCutPairs(transaction), unheard), taken, rootsBefore);
    sendStored(ops, transaction.origin);
    reportLeftOut();
  };
  storedEntries.observeDeep(entriesObserver);
  textsMap.observeDeep(textsObserver);
  reviewRecords.observe(reviewObserver);
  ydoc.on("afterTransaction", afterTransaction);
  reportLeftOut();

  // ---- Anchors for presence -----------------------------------------------------------------

  const anchorPoint = (point: Point): unknown => {
    const blockId = wellFormed(point.blockId);
    const isStored = shownParent.has(blockId) && segmentOf(blockId) !== undefined;
    let position: unknown = null;
    if (isStored) {
      const { found, offset } = placeInLine(blockId, Math.min(storedOffset(blockId, Math.max(point.offset, 0)), lineLength(blockId)));
      const index = found.shared.segments.indexIn(found.segment, offset);
      position = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(found.shared.text, index));
    }
    const anchor: Anchor = { blockId, offset: point.offset, position };
    return anchor;
  };

  const resolveAnchor = (value: unknown): Point | null => {
    // Anchors come from peers' awareness states: anything can be in them.
    const anchor = value as Partial<Anchor> | null;
    if (anchor === null || typeof anchor !== "object" || typeof anchor.blockId !== "string") return null;
    if (anchor.position !== null && anchor.position !== undefined) {
      let absolute: Y.AbsolutePosition | null = null;
      // Shared texts are not root types; a position naming a root would make Yjs create that root.
      const position = anchor.position as { tname?: unknown };
      if (typeof position === "object" && (position.tname === undefined || position.tname === null)) {
        try {
          absolute = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(anchor.position), ydoc);
        } catch {
          absolute = null;
        }
      }
      const shared = absolute === null ? undefined : byYText.get(absolute.type as Y.Text);
      if (absolute !== null && shared !== undefined) {
        const found = shared.segments.pointAt(absolute.index);
        const owner = found === undefined ? undefined : ownerOf(found.segment);
        if (found === undefined || owner === undefined || !isShownSegment(found.segment)) return null;
        const blockId = held.lineOf(owner);
        return { blockId, offset: shownOffset(blockId, held.isHolding(blockId) ? offsetInParts(partsNow(blockId), found.segment, found.offset) : found.offset) };
      }
    }
    // Before this replica has the text the position refers to, use the sent offset.
    if (!shownParent.has(anchor.blockId)) return null;
    const offset = typeof anchor.offset === "number" && Number.isFinite(anchor.offset) ? Math.trunc(anchor.offset) : 0;
    return { blockId: anchor.blockId, offset: Math.max(0, Math.min(offset, shownOffset(anchor.blockId, lineLength(anchor.blockId)))) };
  };

  return {
    applyOperations,
    anchorPoint,
    resolveAnchor,
    returnStrayText,
    takeMovedText,
    isShown: (id) => shownParent.has(wellFormed(id)),
    destroy: () => {
      storedEntries.unobserveDeep(entriesObserver);
      textsMap.unobserveDeep(textsObserver);
      reviewRecords.unobserve(reviewObserver);
      ydoc.off("afterTransaction", afterTransaction);
    },
  };
}

/**
 * Text ops that turn a block's text as the editor's Doc has it (`parts`, one after the other) into its rebuilt
 * segment's `pieces`. Pieces from those parts are kept, in order, with any change of marks; the rest is inserted:
 * new text, or text of another block that no split or join brought here.
 */
function textOperations(blockId: BlockId, parts: readonly Omit<SegmentPart, "blockId">[], pieces: readonly Piece[], encoding: MarkEncoding): Operation[] {
  /** The parts of each segment, by where they start in it, with where they start in the block. Nearly always one. */
  const starts = new Map<Segment, { readonly from: number; readonly to: number; readonly start: number }[]>();
  const joints: number[] = [];
  let length = 0;
  for (const { segment, from, to } of parts) {
    const part = { from, to, start: length };
    if (starts.get(segment)?.push(part) === undefined) starts.set(segment, [part]);
    joints.push(length);
    length += to - from;
  }
  for (const each of starts.values()) if (each.length > 1) each.sort((a, b) => a.from - b.from || a.to - b.to);
  /** Where a piece is in the block now, or undefined when it isn't. */
  const offsetOf = ({ origin }: Piece, size: number): number | undefined => {
    const inSegment = origin === null ? undefined : starts.get(origin.segment);
    if (inSegment === undefined) return undefined;
    // The last one that starts at the piece or before it.
    let [low, high] = [0, inSegment.length];
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (inSegment[middle]!.from <= origin!.offset) low = middle;
      else high = middle;
    }
    const found = inSegment[low]!;
    if (origin!.offset < found.from || origin!.offset + size > found.to) return undefined;
    return found.start + origin!.offset - found.from;
  };
  const ops: Operation[] = [];
  let markOps: MarkOperation[] = [];
  let inserting: Inline[] = [];
  let insertAt = 0;
  let at = 0;
  let kept = 0;
  const flush = (): void => {
    if (inserting.length > 0) ops.push({ type: "insert_inline", blockId, offset: insertAt, inlines: inserting });
    inserting = [];
    ops.push(...coalesceMarkOps(markOps));
    markOps = [];
  };
  let nextJoint = 0;
  /** Removes the text up to `end`, on its own for each block it came from: an undo puts it back in each, and is known by that. */
  const removeUpTo = (end: number): void => {
    while (kept < end) {
      while (nextJoint < joints.length && joints[nextJoint]! <= kept) nextJoint++;
      const to = Math.min(end, joints[nextJoint] ?? end);
      ops.push({ type: "remove_inline", blockId, offset: at, length: to - kept });
      kept = to;
    }
  };
  for (const piece of pieces) {
    const size = piece.kind === "text" ? piece.text.length : 1;
    const offset = offsetOf(piece, size);
    if (offset !== undefined && offset >= kept) {
      if (inserting.length > 0 || offset > kept) flush();
      removeUpTo(offset);
      const { attributes } = piece.origin!;
      if (!sameAttributes(attributes, piece.attributes)) markOps.push(...markChanges(blockId, at, at + size, attributes, piece.attributes, encoding));
      at += size;
      kept += size;
      continue;
    }
    if (inserting.length === 0) {
      flush();
      insertAt = at;
    }
    appendInline(inserting, pieceInline(piece, encoding));
    at += size;
  }
  flush();
  removeUpTo(length);
  return ops;
}

/** The content of a segment that a change left as it was, as pieces that were there before. */
function unchangedPieces(segment: Segment): Piece[] {
  let offset = 0;
  return piecesOf(segment).map((piece) => {
    const origin = { segment, offset, attributes: piece.attributes };
    offset += piece.kind === "text" ? piece.text.length : 1;
    return { ...piece, origin };
  });
}

/** Whether a change left the segments of `tokens` with the names they had, and every marker that holds a block in the segment it was in. */
function isSameHolds(consumed: ReadonlySet<Segment>, built: readonly Segment[], tokens: ReadonlySet<string>): boolean {
  const holdsOf = (segments: Iterable<Segment>): unknown[] => {
    const holds: unknown[] = [];
    for (const segment of segments) {
      const token = segment.boundary?.token;
      if (segment.holds.length === 0 && (token === undefined || !tokens.has(token))) continue;
      // One by one: a line can have more than a call takes arguments.
      holds.push(token);
      for (const name of segment.named) holds.push(name);
      for (const hold of segment.holds) holds.push(hold);
    }
    return holds;
  };
  const [before, after] = [holdsOf(consumed), holdsOf(built)];
  return before.length === after.length && before.every((each, i) => each === after[i]);
}

/** Where an offset in one of the segments of a line is in that line. */
function offsetInParts(parts: readonly LinePart[], segment: Segment, offset: number): number {
  let start = 0;
  let found = 0;
  for (const part of parts) {
    if (part.segment === segment) {
      if (offset < part.from) return found;
      found = start + Math.min(offset, part.to) - part.from;
      if (offset <= part.to) return found;
    }
    start += part.to - part.from;
  }
  return found;
}

function pieceInline(piece: Piece, encoding: MarkEncoding): Inline {
  const marks = attributesToMarks(piece.attributes, encoding);
  if (piece.kind === "atom") return embedToAtom(piece.embed, marks);
  return textRun(piece.text, marks, runExtra(piece.attributes));
}

function appendInline(inlines: Inline[], inline: Inline): void {
  const last = inlines[inlines.length - 1];
  if (last !== undefined && "text" in last && "text" in inline && typeof last.text === "string" && typeof inline.text === "string" && sameMarks(last.marks ?? [], inline.marks ?? []) && sameExtra(last.extra, inline.extra)) {
    inlines[inlines.length - 1] = { ...last, text: last.text + inline.text };
  } else {
    inlines.push(inline);
  }
}

/** Mark ops that turn the marks shown for `before` into those shown for `after` on [from, to). */
function markChanges(blockId: BlockId, from: number, to: number, before: Attributes, after: Attributes, encoding: MarkEncoding): MarkOperation[] {
  const identity = (mark: Mark): string => `${markKey(mark, encoding)}\u0000${canonicalJson(mark.attrs ?? {})}\u0000${canonicalJson(mark.extra ?? {})}`;
  const old = attributesToMarks(before as Record<string, unknown>, encoding);
  const now = attributesToMarks(after as Record<string, unknown>, encoding);
  const oldIds = new Set(old.map(identity));
  const nowIds = new Set(now.map(identity));
  const typesNow = new Set(now.map((mark) => mark.type));
  const ops: MarkOperation[] = [];
  for (const mark of old) {
    if (nowIds.has(identity(mark))) continue;
    if (encoding.overlapping.has(mark.type)) ops.push({ type: "remove_mark", blockId, from, to, markType: mark.type, attrs: mark.attrs ?? {} });
    // Otherwise a mark of the same type that is still shown replaces it through add_mark.
    else if (!typesNow.has(mark.type)) ops.push({ type: "remove_mark", blockId, from, to, markType: mark.type });
  }
  for (const mark of now) if (!oldIds.has(identity(mark))) ops.push({ type: "add_mark", blockId, from, to, mark });
  return ops;
}

/**
 * Joins mark ops of consecutive pieces. The pieces' ranges do not overlap and each piece's
 * removals come before its additions, so all removals can go first, then all additions.
 */
function coalesceMarkOps(ops: readonly MarkOperation[]): MarkOperation[] {
  const keyOf = (op: MarkOperation): string =>
    op.type === "add_mark" ? `${op.mark.type}\u0000${canonicalJson(op.mark.attrs ?? {})}\u0000${canonicalJson(op.mark.extra ?? {})}` : `${op.markType}\u0000${op.attrs === undefined ? "-" : canonicalJson(op.attrs)}`;
  const joined = (kind: MarkOperation["type"]): MarkOperation[] => {
    const out: MarkOperation[] = [];
    /** Where in `out` the first op that a mark's next one can go on from is, by the mark and its end. */
    const ending = new Map<string, number>();
    for (const op of ops) {
      if (op.type !== kind) continue;
      const mark = keyOf(op);
      const before = `${op.from}\u0000${mark}`;
      const at = ending.get(before);
      ending.delete(before);
      if (at === undefined) out.push(op);
      else out[at] = { ...out[at]!, to: op.to };
      ending.set(`${op.to}\u0000${mark}`, at ?? out.length - 1);
    }
    return out;
  };
  return [...joined("remove_mark"), ...joined("add_mark")];
}

/** The size of content in offsets: text in UTF-16 units, 1 per atom. */
function contentSize(content: readonly Inline[]): number {
  let size = 0;
  for (const inline of content) size += "text" in inline && typeof inline.text === "string" ? inline.text.length : 1;
  return size;
}

function nonEmpty(attrs: Attrs | undefined): Attrs | undefined {
  return attrs !== undefined && Object.keys(attrs).length > 0 ? attrs : undefined;
}

function attrsField(attrs: Attrs | undefined): { attrs?: Attrs } {
  const value = nonEmpty(attrs);
  return value === undefined ? {} : { attrs: value };
}

function missingBlock(id: BlockId): Error {
  return Object.assign(new Error(`sync: block "${id}" is not in the document`), { code: "block_not_found" });
}
