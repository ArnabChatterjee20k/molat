import * as Y from "yjs";
import type { Actor, Attrs, Block, BlockId, Inline, Mark, Operation, Point, SchemaSpec, Transaction } from "@molat/engine";
import {
  attributesToMarks,
  blocksOf,
  canonicalJson,
  createEntry,
  embedToAtom,
  field,
  inlinesToDelta,
  markEncodingFor,
  markFromAttribute,
  markKey,
  marksToAttributes,
  markTypeOfKey,
  readAttrs,
  readKind,
  readOrder,
  readParent,
  readShallowBlock,
  readSortsByText,
  readTextPlace,
  readType,
  sameMarks,
  segmentInlines,
  textsOf,
  writePosition,
  writeTextPlace,
  writeTypeAndAttrs,
  type MarkEncoding,
  type TextPlace,
} from "./layout.ts";
import { keyBetween, keysBetween } from "./order-key.ts";
import { comesBefore, cycleAbove, placementOf, textSortKeys, type Placement, type StoredPosition, type TextBlockPosition } from "./placement.ts";
import { SegmentedText, boundaryEmbed, endEmbed, piecesOf, sameAttributes, type Attributes, type DeltaOp, type Piece, type Segment, type TextChange } from "./segments.ts";

export interface BindingOptions {
  /** Called once per Y.Doc transaction this binding did not make, with the same change as Molat operations. */
  readonly onRemoteTransaction: (transaction: Transaction, origin: unknown) => void;
  /** Mark types with `allowsOverlap` are stored so that several of them can cover the same text. */
  readonly schema?: SchemaSpec;
  /** Actor given to remote transactions. Yjs updates do not say who made them. */
  readonly remoteActor?: Actor;
  /**
   * Blocks per shared Y.Text before new text blocks start another one (default 128). A remote
   * change costs Yjs a pass over the Y.Text it touches; a merge of blocks in two different texts
   * copies the text instead of joining it. Every replica may use a different value.
   */
  readonly textCapacity?: number;
}

/** A Y.Doc kept in step with one editor's Molat Doc. */
export interface YDocBinding {
  /**
   * Writes operations the editor has already applied to its Doc into the Y.Doc, in one Yjs
   * transaction. Operations must be valid for the Doc as the binding last saw it.
   */
  applyOperations(ops: readonly Operation[], origin?: unknown): void;
  /**
   * Ties a point to the text it is in, so it follows later edits on any replica (it moves into
   * the new block when its text is split off). Returns JSON to share, e.g. through awareness.
   */
  anchorPoint(point: Point): unknown;
  /** Where an anchored point is now in this editor's Doc, or null when its block is not shown. */
  resolveAnchor(anchor: unknown): Point | null;
  /** Whether the editor's Doc has this block. */
  isShown(id: BlockId): boolean;
  /** Stops listening to the Y.Doc. */
  destroy(): void;
}

const defaultRemoteActor: Actor = { kind: "system", id: "sync" };

interface Sibling {
  readonly id: BlockId;
  order: string;
}

interface TypeAndAttrs {
  readonly type: string;
  readonly attrs: Attrs | undefined;
}

interface Anchor {
  readonly blockId: BlockId;
  readonly offset: number;
  readonly position: unknown;
}

interface TextRange {
  readonly at: number;
  readonly length: number;
  readonly attributes: Attributes;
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
 * a transaction (`addToHistory: false`) through `onRemoteTransaction`.
 */
export function bindYDoc(ydoc: Y.Doc, options: BindingOptions): YDocBinding {
  const entries = blocksOf(ydoc);
  const textsMap = textsOf(ydoc);
  const encoding = markEncodingFor(options.schema);
  const remoteActor = options.remoteActor ?? defaultRemoteActor;
  const textCapacity = options.textCapacity ?? defaultTextCapacity;
  const ownTransactions = new WeakSet<Y.Transaction>();

  // Every stored block, shown or not.
  const positions = new Map<BlockId, StoredPosition>();
  const storedChildren = new Map<BlockId | null, Set<BlockId>>();
  const typesAndAttrs = new Map<BlockId, TypeAndAttrs>();
  // Where each stored text block's entry says its content is.
  const places = new Map<BlockId, TextPlace>();
  // Stored blocks split off another, which sort by their text; and the sort keys of those shown.
  const sortingByText = new Set<BlockId>();
  const textSortKey = new Map<BlockId, string>();
  // Shared texts whose blocks changed place or key during the current local operation.
  let restacked = new Set<string>();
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
    if (text instanceof Y.Text) register(key, text, SegmentedText.from(text.toDelta() as DeltaOp[]));
  }
  const positionOf = (id: BlockId): StoredPosition | undefined => positions.get(id);
  // The tree as the editor's Doc has it: placement and sorted siblings of every shown block.
  const shownParent = new Map<BlockId, BlockId | null>();
  const shownSibling = new Map<BlockId, Sibling>();
  const childrenOf = new Map<BlockId | null, Sibling[]>();
  // Shown at the top level only because a parent cycle was broken there.
  const hoisted = new Set<BlockId>();

  /** The segment holding a block's content: the one its entry names. */
  const segmentOf = (id: BlockId): Located | undefined => {
    const place = places.get(id);
    const shared = place === undefined ? undefined : sharedTexts.get(place.text);
    const segment = shared?.segments.segmentOf(place!.token);
    return shared !== undefined && segment?.boundary?.block === id ? { shared, segment } : undefined;
  };
  /** Whether a segment's boundary is the one its block's entry names (otherwise no block shows it). */
  const isLive = (segment: Segment): boolean => segment.boundary !== null && places.get(segment.boundary.block)?.token === segment.boundary.token;
  const rankOf = (id: BlockId): { text: string; ordinal: number } | undefined => {
    const found = segmentOf(id);
    return found === undefined ? undefined : { text: found.shared.key, ordinal: found.shared.segments.ordinal(found.segment) };
  };

  const setStored = (id: BlockId, position: StoredPosition | undefined): void => {
    const before = positions.get(id);
    if (before !== undefined) storedChildren.get(before.parent)?.delete(id);
    const text = places.get(id)?.text;
    if (text !== undefined) restacked.add(text);
    if (position === undefined) {
      positions.delete(id);
      typesAndAttrs.delete(id);
      places.delete(id);
      sortingByText.delete(id);
      textSortKey.delete(id);
      return;
    }
    positions.set(id, position);
    let siblings = storedChildren.get(position.parent);
    if (siblings === undefined) storedChildren.set(position.parent, (siblings = new Set()));
    siblings.add(id);
  };

  const readStored = (id: BlockId): void => {
    const entry = entries.get(id);
    if (entry === undefined) return setStored(id, undefined);
    // An update that arrives before one it depends on can delete a key's old value while its new
    // value waits, so a key can be missing for a while. Keep the last value seen until it lands.
    const known = positions.get(id);
    const parent = entry.has(field.parent) || known === undefined ? readParent(entry) : known.parent;
    const order = entry.has(field.order) || known === undefined ? readOrder(entry) : known.order;
    setStored(id, { parent, order });
    if (readSortsByText(entry)) sortingByText.add(id);
    else sortingByText.delete(id);
    const place = entry.has(field.boundary) || !places.has(id) ? readTextPlace(entry) : places.get(id);
    if (place !== undefined && readKind(entry) === "text") places.set(id, place);
    else places.delete(id);
    const typed = typesAndAttrs.get(id);
    typesAndAttrs.set(id, {
      type: entry.has(field.type) || typed === undefined ? readType(entry) : typed.type,
      attrs: entry.has(field.attrs) || typed === undefined ? readAttrs(entry) : typed.attrs,
    });
  };

  /** Type and attrs of a shown block, as the editor's Doc has them. */
  const typeAndAttrsOf = (id: BlockId): TypeAndAttrs => typesAndAttrs.get(id) ?? { type: "", attrs: undefined };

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

  const place = (id: BlockId, parent: BlockId | null, order: string): number => {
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
  const sortKeyOf = (id: BlockId): string => textSortKey.get(id) ?? positions.get(id)?.order ?? "";

  /** The shown blocks of a shared text, in text order, under the parents `parentOf` gives (undefined: not shown). */
  const shownInText = (shared: SharedText, parentOf: (id: BlockId) => BlockId | null | undefined): TextBlockPosition[] => {
    const shown: TextBlockPosition[] = [];
    for (const segment of shared.segments.all()) {
      if (!isLive(segment)) continue;
      const id = segment.boundary!.block;
      const parent = parentOf(id);
      const position = positions.get(id);
      if (parent === undefined || position === undefined || places.get(id)?.text !== shared.key) continue;
      shown.push({ id, parent, order: position.order, sortsByText: sortingByText.has(id) });
    }
    return shown;
  };

  /** Recomputes the sort keys of a shared text's blocks; `pin` as in `textSortKeys`. */
  const resortText = (key: string, parentOf: (id: BlockId) => BlockId | null | undefined, pin?: (id: BlockId, derived: string) => string | undefined): void => {
    const shared = sharedTexts.get(key);
    if (shared === undefined) return;
    for (const segment of shared.segments.all()) {
      // A leftover boundary of a block whose entry names another text must not clear the key that text gave it.
      const id = segment.boundary?.block;
      if (id !== undefined && (places.get(id)?.text ?? key) === key) textSortKey.delete(id);
    }
    for (const [id, sortKey] of textSortKeys(shownInText(shared, parentOf), pin)) textSortKey.set(id, sortKey);
  };

  const placedParent = (id: BlockId): BlockId | null | undefined => {
    const placement = placementOf(id, positionOf);
    return placement.isShown ? placement.parent : undefined;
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
    const shownParentOf = (id: BlockId): BlockId | null | undefined => (shownParent.has(id) ? shownParent.get(id)! : undefined);
    for (const key of texts) {
      resortText(key, shownParentOf, (id, derived) => {
        const current = shownSibling.get(id)!.order;
        if (current === derived) return undefined;
        pinned.set(id, current);
        return current;
      });
    }
    for (const [id, order] of pinned) {
      const entry = entries.get(id)!;
      entry.set(field.order, order);
      entry.delete(field.sortsByText);
      sortingByText.delete(id);
      textSortKey.delete(id);
      setStored(id, { parent: positions.get(id)!.parent, order });
    }
    restacked = new Set();
  };

  // ---- Initial state ------------------------------------------------------------------------

  for (const id of entries.keys()) readStored(id);
  for (const key of sharedTexts.keys()) resortText(key, placedParent);
  for (const id of positions.keys()) {
    const placement = placementOf(id, positionOf);
    if (!placement.isShown) continue;
    const sibling = { id, order: sortKeyOf(id) };
    siblingsOf(placement.parent).push(sibling);
    shownParent.set(id, placement.parent);
    shownSibling.set(id, sibling);
    if (placement.parent === null && positions.get(id)!.parent !== null) hoisted.add(id);
  }
  for (const list of childrenOf.values()) list.sort(sortSiblings);

  // ---- Local operations → Y.Doc -------------------------------------------------------------

  const entryOf = (id: BlockId): Y.Map<unknown> => {
    const entry = entries.get(id);
    if (entry === undefined || !shownParent.has(id)) throw missingBlock(id);
    return entry;
  };

  /** Applies a delta to a shared text and to its segments, which then match again. */
  const edit = ({ text, segments }: SharedText, delta: readonly DeltaOp[]): TextChange => {
    let at = 0;
    for (const op of delta) {
      if ("insert" in op) {
        // Explicit attributes: inserted content never picks up formatting from its neighbours.
        const attributes = { ...(op.attributes ?? {}) };
        if (typeof op.insert === "string") {
          if (op.insert.length > 0) text.insert(at, op.insert, attributes);
          at += op.insert.length;
        } else {
          text.insertEmbed(at, op.insert, attributes);
          at += 1;
        }
      } else if ("delete" in op) {
        if (op.delete > 0) text.delete(at, op.delete);
      } else {
        if (op.attributes !== undefined && op.retain > 0) text.format(at, op.retain, { ...op.attributes });
        at += op.retain;
      }
    }
    return segments.apply(delta);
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

  const hasRoom = (shared: SharedText): boolean => shared.segments.all().length < textCapacity;

  /** The segment of a shown text block. Writes an empty one if the block has none. */
  const textSegment = (id: BlockId): Located => {
    const entry = entryOf(id);
    if (readKind(entry) !== "text") throw new Error(`sync: block "${id}" is not a text block`);
    const found = segmentOf(id);
    if (found !== undefined) return found;
    const shared = newText();
    const token = newToken();
    edit(shared, [{ insert: boundaryEmbed({ block: id, token }) }, { insert: endEmbed }]);
    writeTextPlace(entry, { text: shared.key, token });
    const parent = shownParent.get(id) ?? null;
    const order = shownSibling.get(id)!.order;
    unplace(id);
    places.set(id, { text: shared.key, token });
    restacked.add(shared.key);
    place(id, parent, order);
    return segmentOf(id)!;
  };

  /** Order key for a new block at `index` among `parent`'s children. Re-keys siblings whose keys collide. */
  const keyAt = (parent: BlockId | null, index: number): string => {
    const list = siblingsOf(parent);
    const before = list[index - 1];
    const after = list[index];
    if (before === undefined || after === undefined || before.order !== after.order) {
      return keyBetween(before?.order ?? null, after?.order ?? null);
    }
    // `before` and `after` share a key: nothing fits between them, so give the run new keys.
    let end = index;
    while (list[end]?.order === before.order) end++;
    const keys = keysBetween(before.order, list[end]?.order ?? null, end - index + 1);
    for (let i = index; i < end; i++) {
      const sibling = list[i]!;
      const order = keys[i - index + 1]!;
      // Only the key: the block stays where it is, so a concurrent move of it still wins.
      entries.get(sibling.id)!.set(field.order, order);
      // The stored parent is unchanged; it differs from `parent` for a block shown at the top level after a cycle.
      setStored(sibling.id, { parent: positions.get(sibling.id)?.parent ?? parent, order });
      sibling.order = order;
    }
    return keys[0]!;
  };

  /** The last (or first) shown text block with a segment in a block's subtree, in reading order. */
  const edgeText = (id: BlockId, last: boolean): Located | undefined => {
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

  /** Deletes a stored block the editor does not show, and every stored block below it. */
  const dropHidden = (id: BlockId): void => {
    const ids = [id];
    for (let i = 0; i < ids.length; i++) {
      for (const child of storedChildren.get(ids[i]!) ?? []) if (!shownParent.has(child)) ids.push(child);
    }
    for (const hidden of ids) {
      entries.delete(hidden);
      setStored(hidden, undefined);
    }
  };

  /** Writes a block's entry, and its children. A text block's segment must already exist at `textPlace`. */
  const writeEntry = (block: Block, parent: BlockId | null, order: string, textPlace: TextPlace | undefined): void => {
    if (entries.has(block.id)) {
      if (shownParent.has(block.id)) throw new Error(`sync: block id "${block.id}" is already in the document`);
      // Re-inserting a removed id (undo): a hidden leftover with that id gives way.
      dropHidden(block.id);
    }
    entries.set(block.id, createEntry(block, parent, order, textPlace));
    setStored(block.id, { parent, order });
    typesAndAttrs.set(block.id, { type: block.type, attrs: nonEmpty(block.attrs) });
    if (textPlace !== undefined) {
      places.set(block.id, textPlace);
      // Blocks after it in that text may take their key from it.
      restacked.add(textPlace.text);
    }
    place(block.id, parent, order);
    const children = block.children ?? [];
    // Blocks a peer put under this id while it was removed are hidden; the inserted block
    // replaces them, so delete them rather than let them reappear on other replicas only.
    const inserted = new Set(children.map((child) => child.id));
    for (const stored of [...(storedChildren.get(block.id) ?? [])]) {
      if (!inserted.has(stored) && !shownParent.has(stored)) dropHidden(stored);
    }
    const keys = keysBetween(null, null, children.length);
    children.forEach((child, i) => writeBlock(child, block.id, i, keys[i]!));
  };

  /** Writes a new block at `index` among `parent`'s children, with its content and children. */
  const writeBlock = (block: Block, parent: BlockId | null, index: number, order: string): void => {
    let textPlace: TextPlace | undefined;
    if (block.content !== undefined) {
      // Text first: a replica then never integrates the entry before the boundary it names.
      const { shared, at } = textPlaceFor(parent, index);
      const token = newToken();
      edit(shared, [{ retain: at }, { insert: boundaryEmbed({ block: block.id, token }) }, ...inlinesToDelta(block.content, encoding), { insert: endEmbed }]);
      textPlace = { text: shared.key, token };
    }
    writeEntry(block, parent, order, textPlace);
  };

  /**
   * Deletes a text block's content. Its boundary and end markers stay, so text typed into it
   * concurrently stays hidden, and a concurrent merge of it into the block before still leaves
   * this block's end marker after the merged content.
   */
  const clearText = (id: BlockId): void => {
    const found = segmentOf(id);
    if (found === undefined || found.segment.length === 0) return;
    const delta: DeltaOp[] = [];
    let at = 0;
    for (const range of contentRanges(found, 0, found.segment.length)) {
      delta.push({ retain: range.at - at }, { delete: range.length });
      at = range.at + range.length;
    }
    edit(found.shared, delta);
  };

  const removeBlock = (id: BlockId): void => {
    entryOf(id);
    for (const removed of shownSubtree(id).reverse()) {
      clearText(removed);
      entries.delete(removed);
      unplace(removed);
      setStored(removed, undefined);
      childrenOf.delete(removed);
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

  /** Sets formatting on ranges of the shared text (null removes a key). */
  const formatRanges = (shared: SharedText, ranges: readonly TextRange[]): void => {
    const delta: DeltaOp[] = [];
    let at = 0;
    for (const range of ranges) {
      if (Object.keys(range.attributes).length === 0) continue;
      delta.push({ retain: range.at - at }, { retain: range.length, attributes: range.attributes });
      at = range.at + range.length;
    }
    if (delta.length > 0) edit(shared, delta);
  };

  /**
   * Removes, on [from, to) of a block, every mark whose formatting key and value `matches` accepts.
   * `shown` holds the keys of marks the text shows there (see `attributesToMarks`).
   */
  const clearMarks = (id: BlockId, from: number, to: number, matches: (key: string, value: unknown, shown: ReadonlySet<string>) => boolean): void => {
    const found = textSegment(id);
    const ranges = contentRanges(found, from, to).map((range) => {
      const shown = new Set(attributesToMarks(range.attributes, encoding).map((mark) => markKey(mark, encoding)));
      const cleared: Record<string, null> = {};
      for (const [key, value] of Object.entries(range.attributes)) if (value !== null && matches(key, value, shown)) cleared[key] = null;
      return { ...range, attributes: cleared };
    });
    formatRanges(found.shared, ranges);
  };

  /** Whether only hidden segments (no block shows them) separate `first` from `second` in the shared text. */
  const isRightAfter = (first: Located, second: Located): boolean => {
    if (first.shared !== second.shared) return false;
    const all = first.shared.segments.all();
    const from = all.indexOf(first.segment);
    const to = all.indexOf(second.segment);
    if (from === -1 || to <= from) return false;
    for (let i = from + 1; i < to; i++) if (isLive(all[i]!)) return false;
    return true;
  };

  const applyOne = (op: Operation): void => {
    switch (op.type) {
      case "insert_inline": {
        const { shared, segment } = textSegment(op.blockId);
        edit(shared, [{ retain: shared.segments.indexIn(segment, op.offset) }, ...inlinesToDelta(op.inlines, encoding)]);
        return;
      }
      case "remove_inline": {
        const { shared, segment } = textSegment(op.blockId);
        const from = shared.segments.indexIn(segment, op.offset);
        const to = shared.segments.indexIn(segment, op.offset + op.length);
        edit(shared, [{ retain: from }, { delete: to - from }]);
        return;
      }
      case "add_mark": {
        // One formatting key per mark type replaces a same-type mark; overlapping types get a key per attrs.
        // It also removes conflicting marks, and with them any marks those were hiding (see remove_mark).
        const conflicting = encoding.conflicts.get(op.mark.type);
        if (conflicting !== undefined) {
          clearMarks(op.blockId, op.from, op.to, (key, _value, shown) => !shown.has(key) || conflicting.has(markTypeOfKey(key)));
        }
        const attributes = marksToAttributes([op.mark], encoding);
        const found = textSegment(op.blockId);
        formatRanges(found.shared, contentRanges(found, op.from, op.to).map((range) => ({ ...range, attributes })));
        return;
      }
      case "remove_mark": {
        const wanted = op.attrs === undefined ? undefined : canonicalJson(op.attrs);
        // Also drop marks hidden by a conflicting mark, so removing that mark cannot reveal them.
        return clearMarks(op.blockId, op.from, op.to, (key, value, shown) => {
          if (!shown.has(key)) return true;
          if (markTypeOfKey(key) !== op.markType) return false;
          return wanted === undefined || canonicalJson(markFromAttribute(key, value).attrs ?? {}) === wanted;
        });
      }
      case "insert_block": {
        if (op.parentId !== null) entryOf(op.parentId);
        const order = keyAt(op.parentId, op.index);
        return writeBlock(op.block, op.parentId, op.index, order);
      }
      case "remove_block":
        settleCycleAround(op.blockId);
        return removeBlock(op.blockId);
      case "move_block": {
        const entry = entryOf(op.blockId);
        settleCycleAround(op.blockId);
        if (op.parentId !== null) entryOf(op.parentId);
        unplace(op.blockId);
        const order = keyAt(op.parentId, op.index);
        writePosition(entry, op.parentId, order);
        // Moved by hand: it now sorts by its own key.
        if (sortingByText.delete(op.blockId)) entry.delete(field.sortsByText);
        textSortKey.delete(op.blockId);
        setStored(op.blockId, { parent: op.parentId, order });
        place(op.blockId, op.parentId, order);
        return;
      }
      case "set_block": {
        const entry = entryOf(op.blockId);
        const current = typeAndAttrsOf(op.blockId);
        const type = op.blockType ?? current.type;
        const attrs = op.attrs !== undefined ? op.attrs : current.attrs;
        writeTypeAndAttrs(entry, type, attrs);
        typesAndAttrs.set(op.blockId, { type, attrs: nonEmpty(attrs) });
        return;
      }
      case "split_block": {
        // The new block's boundary goes into the original's text, so nothing is copied: text a
        // peer types into the tail at the same time lands in the new block.
        const { shared, segment } = textSegment(op.blockId);
        const parent = shownParent.get(op.blockId) ?? null;
        const token = newToken();
        const boundary: DeltaOp = { insert: boundaryEmbed({ block: op.newBlockId, token }) };
        let textPlace: TextPlace;
        let order: string;
        let sortsByText = false;
        if (op.offset < segment.length || hasRoom(shared)) {
          edit(
            shared,
            op.offset === segment.length
              ? // At the end: after the end marker, so typing at the end of the original stays there.
                [{ retain: shared.segments.startOf(segment) + segment.size }, boundary, { insert: endEmbed }]
              : [{ retain: shared.segments.indexIn(segment, op.offset) }, { insert: endEmbed }, boundary],
          );
          textPlace = { text: shared.key, token };
          // Sorts by its text: blocks split off one block stay in reading order. Its own key, the
          // original's, is used only when no block before it in the text has the same parent.
          order = shownSibling.get(op.blockId)!.order;
          sortsByText = true;
        } else {
          // At the end of a block whose text is full: an empty block in a new text, keyed after the original.
          const fresh = newText();
          edit(fresh, [boundary, { insert: endEmbed }]);
          textPlace = { text: fresh.key, token };
          order = keyAt(parent, indexOfShown(op.blockId) + 1);
        }
        const current = typeAndAttrsOf(op.blockId);
        const newBlock: Block = {
          id: op.newBlockId,
          type: op.newBlockType ?? current.type,
          ...attrsField(op.newBlockAttrs !== undefined ? op.newBlockAttrs : current.attrs),
          content: [],
        };
        writeEntry(newBlock, parent, order, textPlace);
        if (sortsByText) {
          entries.get(op.newBlockId)!.set(field.sortsByText, true);
          sortingByText.add(op.newBlockId);
          textSortKey.set(op.newBlockId, order);
        }
        return;
      }
      case "merge_block": {
        settleCycleAround(op.blockId);
        const into = textSegment(op.intoBlockId);
        const merged = textSegment(op.blockId);
        const { segments } = into.shared;
        if (isRightAfter(into, merged)) {
          // Delete what separates the two texts (hidden leftovers, the boundary), so text a peer
          // types into the merged block at the same time ends up in the result. The original's
          // end markers stay: a peer's concurrent split at its end goes after them and must
          // leave the original with one.
          const from = segments.startOf(into.segment) + into.segment.size;
          edit(into.shared, [{ retain: from }, { delete: segments.startOf(merged.segment) + 1 - from }]);
        } else {
          edit(into.shared, [{ retain: segments.indexIn(into.segment, into.segment.length) }, ...inlinesToDelta(segmentInlines(merged.segment, encoding), encoding)]);
        }
        return removeBlock(op.blockId);
      }
    }
  };

  /**
   * Before a local move or removal of a block in a broken parent cycle, writes `parent: null` for
   * the block shown at the top level because of that cycle. Otherwise the move would end the cycle
   * and that block would fall back under its stored parent, which the editor does not expect.
   */
  const settleCycleAround = (id: BlockId): void => {
    for (const top of [...hoisted]) {
      if (top === id || !cycleAbove(top, positionOf).includes(id)) continue;
      const entry = entries.get(top);
      const order = positions.get(top)?.order;
      if (entry === undefined || order === undefined) continue;
      writePosition(entry, null, order);
      setStored(top, { parent: null, order });
      hoisted.delete(top);
    }
  };

  const applyOperations = (ops: readonly Operation[], origin?: unknown): void => {
    if (ops.length === 0) return;
    restacked = new Set();
    ydoc.transact((transaction) => {
      ownTransactions.add(transaction);
      for (const op of ops) {
        applyOne(op);
        // Only texts where a block was placed, moved or removed (see `restacked`); typing settles nothing.
        if (restacked.size > 0) settleSortKeys();
      }
    }, origin ?? null);
  };

  // ---- Y.Doc events → operations ------------------------------------------------------------

  const operationsFromYEvents = (events: readonly Y.YEvent<any>[], textEvents: readonly Y.YEvent<any>[]): Operation[] => {
    const ops: Operation[] = [];
    const structural = new Set<BlockId>();
    const retyped = new Set<BlockId>();
    const touched = new Set<BlockId>();
    for (const event of events) {
      if (event.target === entries && event instanceof Y.YMapEvent) {
        for (const key of event.keysChanged) structural.add(key);
        for (const [key, change] of event.changes.keys) {
          // Two replicas re-inserted the same removed id: one entry replaced the other.
          if (change.action === "update") retyped.add(key);
        }
        continue;
      }
      const id = event.path[0];
      if (typeof id !== "string" || !(event instanceof Y.YMapEvent) || event.path.length !== 1) continue;
      if (event.keysChanged.has(field.parent) || event.keysChanged.has(field.order) || event.keysChanged.has(field.sortsByText)) structural.add(id);
      if (event.keysChanged.has(field.type) || event.keysChanged.has(field.attrs)) retyped.add(id);
      if (event.keysChanged.has(field.boundary) || event.keysChanged.has(field.text)) touched.add(id);
    }

    // 1. Text: update the segments of every shared text that changed, and note whose text changed.
    // A shared text created in this transaction has no event of its own; it is read whole.
    const changes: TextChange[] = [];
    // Each changed shared text's segments by token before this transaction.
    const textsBefore = new Map<string, ReadonlyMap<string, Segment>>();
    // Shared texts where a block boundary appeared or went; plain typing changes no boundary.
    const reshaped = new Set<string>();
    const record = (key: string, change: TextChange): void => {
      changes.push(change);
      if (!textsBefore.has(key)) textsBefore.set(key, change.before);
      if (!reshaped.has(key) && boundariesChanged(change)) reshaped.add(key);
    };
    const created = new Set<string>();
    for (const event of textEvents) {
      if (event.target !== textsMap || !(event instanceof Y.YMapEvent)) continue;
      for (const key of event.keysChanged) {
        const value: unknown = textsMap.get(key);
        const known = sharedTexts.get(key);
        if (known !== undefined && known.text === value) continue;
        created.add(key);
        if (known !== undefined) {
          // Replaced or deleted (only a hostile or broken peer does that): its segments are gone.
          sharedTexts.delete(key);
          byYText.delete(known.text);
          record(key, { consumed: new Set(known.segments.all()), rebuilt: new Map(), before: known.segments.segmentsByToken() });
        }
        if (value instanceof Y.Text) record(key, register(key, value, new SegmentedText()).segments.apply(value.toDelta() as DeltaOp[]));
      }
    }
    for (const event of textEvents) {
      const key = event.path[0];
      if (!(event instanceof Y.YTextEvent) || typeof key !== "string" || created.has(key)) continue;
      const shared = sharedTexts.get(key);
      if (shared !== undefined && shared.text === event.target) record(key, shared.segments.apply(event.delta as DeltaOp[]));
    }
    const rebuilt = new Map<Segment, readonly Piece[]>();
    for (const change of changes) {
      for (const segment of change.consumed) if (segment.boundary !== null) touched.add(segment.boundary.block);
      for (const [segment, pieces] of change.rebuilt) {
        rebuilt.set(segment, pieces);
        if (segment.boundary !== null) touched.add(segment.boundary.block);
      }
    }
    /** A block's segment before this change, from where its entry said its text was. */
    const segmentBefore = (id: BlockId, place: TextPlace | undefined): Segment | undefined => {
      if (place === undefined) return undefined;
      const changed = textsBefore.get(place.text);
      const before = changed !== undefined ? changed.get(place.token) : sharedTexts.get(place.text)?.segments.segmentOf(place.token);
      return before?.boundary?.block === id ? before : undefined;
    };

    // 2. Entries.
    const previousTypes = new Map<BlockId, TypeAndAttrs | undefined>();
    for (const id of retyped) previousTypes.set(id, typesAndAttrs.get(id));
    const previousPlaces = new Map<BlockId, TextPlace | undefined>();
    for (const id of [...structural, ...retyped, ...touched]) previousPlaces.set(id, places.get(id));
    for (const id of previousPlaces.keys()) if (positions.has(id) || entries.has(id)) readStored(id);

    // 3. A shown text block whose text is now somewhere else (its entry names another boundary,
    // or its boundary appeared or went) leaves and comes back as a new block. The others whose
    // segment changed get text ops at the end.
    const textChanges = new Map<BlockId, { before: Segment; after: Segment }>();
    const retexted: BlockId[] = [];
    for (const [id, placeBefore] of previousPlaces) {
      if (!shownParent.has(id)) continue;
      const had = segmentBefore(id, placeBefore);
      const after = segmentOf(id)?.segment;
      if (placeBefore?.token !== places.get(id)?.token || (had === undefined) !== (after === undefined)) retexted.push(id);
      else if (had !== undefined && after !== undefined && had !== after) textChanges.set(id, { before: had, after });
    }
    for (const id of retexted) {
      if (!shownParent.has(id)) continue;
      ops.push({ type: "remove_block", blockId: id });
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
    // and the stored children of every block that appears or disappears.
    const next = new Map<BlockId, Placement>();
    const queue = [...structural, ...hoisted];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (next.has(id)) continue;
      const placement = placementOf(id, positionOf);
      next.set(id, placement);
      for (const member of cycleAbove(id, positionOf)) if (!next.has(member)) queue.push(member);
      if (shownParent.has(id) !== placement.isShown) {
        for (const child of storedChildren.get(id) ?? []) if (!next.has(child)) queue.push(child);
      }
    }
    for (const [id, placement] of next) {
      if (placement.isShown && placement.parent === null && positions.get(id)?.parent !== null) hoisted.add(id);
      else hoisted.delete(id);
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
      resortText(key, placedParent);
      for (const segment of sharedTexts.get(key)?.segments.all() ?? []) {
        const id = segment.boundary?.block;
        if (id !== undefined && !next.has(id) && shownSibling.has(id) && shownSibling.get(id)!.order !== sortKeyOf(id)) next.set(id, placementOf(id, positionOf));
      }
    }

    const inserted = new Set<BlockId>();
    const moved: BlockId[] = [];
    const removed = new Set<BlockId>();
    for (const [id, placement] of next) {
      const wasShown = shownParent.has(id);
      if (placement.isShown && !wasShown) inserted.add(id);
      else if (!placement.isShown && wasShown) removed.add(id);
      else if (placement.isShown) {
        if (shownParent.get(id) !== placement.parent || shownSibling.get(id)?.order !== sortKeyOf(id)) moved.push(id);
      }
    }
    const finalParent = (id: BlockId): BlockId | null => {
      const placement = next.get(id);
      return placement?.isShown ? placement.parent : (shownParent.get(id) ?? null);
    };

    // 4a. New blocks, parents first. A new block's new children travel inside it.
    const newChildren = new Map<BlockId | null, Sibling[]>();
    for (const id of inserted) {
      const parent = finalParent(id);
      const list = newChildren.get(parent) ?? [];
      list.push({ id, order: sortKeyOf(id) });
      newChildren.set(parent, list);
    }
    for (const list of newChildren.values()) list.sort(sortSiblings);
    const snapshot = (id: BlockId): Block => {
      const { type, attrs } = typeAndAttrsOf(id);
      // Stored attrs may be briefly missing (see readStored), so use the last known ones.
      const { attrs: _storedAttrs, ...shallow } = readShallowBlock(id, entries.get(id)!, segmentInlines(segmentOf(id)?.segment, encoding));
      const block: Block = { ...shallow, type, ...attrsField(attrs) };
      if (block.children === undefined) return block;
      const children = (newChildren.get(id) ?? []).map((child) => {
        place(child.id, id, child.order);
        return snapshot(child.id);
      });
      return { ...block, children };
    };
    const insertShown = (id: BlockId): void => {
      if (shownParent.has(id)) return;
      const parent = finalParent(id);
      if (parent !== null && inserted.has(parent)) {
        insertShown(parent);
        if (shownParent.has(id)) return;
      }
      const index = place(id, parent, sortKeyOf(id));
      ops.push({ type: "insert_block", parentId: parent, index, block: snapshot(id) });
    };
    for (const id of inserted) insertShown(id);

    // 4b. Moves, shallowest final depth first, so no move puts a block inside itself.
    const depths = new Map<BlockId, number>();
    const depthOf = (id: BlockId): number => {
      const known = depths.get(id);
      if (known !== undefined) return known;
      const parent = finalParent(id);
      const depth = parent === null ? 0 : depthOf(parent) + 1;
      depths.set(id, depth);
      return depth;
    };
    moved.sort((a, b) => depthOf(a) - depthOf(b));
    for (const id of moved) {
      const from = { parentId: shownParent.get(id) ?? null, index: unplace(id) };
      const parent = finalParent(id);
      const index = place(id, parent, sortKeyOf(id));
      if (from.parentId === parent && from.index === index) continue;
      ops.push({ type: "move_block", blockId: id, parentId: parent, index, from });
    }

    // 4c. Removals: only the topmost; descendants go with them.
    for (const id of removed) {
      if (!shownParent.has(id)) continue;
      const parent = shownParent.get(id) ?? null;
      if (parent !== null && removed.has(parent)) continue;
      ops.push({ type: "remove_block", blockId: id });
      for (const gone of shownSubtree(id).reverse()) {
        unplace(gone);
        childrenOf.delete(gone);
      }
    }

    // 5. Type and attrs, then text, for blocks that were shown before and still are.
    for (const id of retyped) {
      if (!shownParent.has(id) || inserted.has(id)) continue;
      const before = previousTypes.get(id);
      const after = typesAndAttrs.get(id);
      if (before === undefined || after === undefined) continue;
      if (before.type === after.type && canonicalJson(before.attrs ?? {}) === canonicalJson(after.attrs ?? {})) continue;
      ops.push({
        type: "set_block",
        blockId: id,
        blockType: after.type,
        attrs: after.attrs ?? {},
        previous: { blockType: before.type, ...attrsField(before.attrs) },
      });
    }
    for (const [id, { before, after }] of textChanges) {
      if (!shownParent.has(id) || inserted.has(id)) continue;
      // A segment this change did not build (a duplicate boundary that became the first): all new.
      ops.push(...textOperations(id, before, rebuilt.get(after) ?? piecesOf(after), encoding));
    }
    return ops;
  };

  // The events of one transaction come from two observers; they are collected and turned into
  // operations together once all observers have run.
  let pendingEntryEvents: Y.YEvent<any>[] = [];
  let pendingTextEvents: Y.YEvent<any>[] = [];
  const collect = (into: Y.YEvent<any>[]) => (events: Y.YEvent<any>[], transaction: Y.Transaction): void => {
    if (ownTransactions.has(transaction)) return;
    // Yjs computes changes lazily, and only while the transaction is being cleaned up.
    for (const event of events) void (event instanceof Y.YTextEvent ? event.delta : event.changes);
    into.push(...events);
  };
  const entriesObserver = (events: Y.YEvent<any>[], transaction: Y.Transaction): void => collect(pendingEntryEvents)(events, transaction);
  const textsObserver = (events: Y.YEvent<any>[], transaction: Y.Transaction): void => collect(pendingTextEvents)(events, transaction);
  const afterTransaction = (transaction: Y.Transaction): void => {
    if (ownTransactions.has(transaction) || (pendingEntryEvents.length === 0 && pendingTextEvents.length === 0)) return;
    const events = pendingEntryEvents;
    const textEvents = pendingTextEvents;
    pendingEntryEvents = [];
    pendingTextEvents = [];
    const ops = operationsFromYEvents(events, textEvents);
    if (ops.length > 0) options.onRemoteTransaction({ ops, actor: remoteActor, addToHistory: false }, transaction.origin);
  };
  entries.observeDeep(entriesObserver);
  textsMap.observeDeep(textsObserver);
  ydoc.on("afterTransaction", afterTransaction);

  // ---- Anchors for presence -----------------------------------------------------------------

  const anchorPoint = (point: Point): unknown => {
    const found = shownParent.has(point.blockId) ? segmentOf(point.blockId) : undefined;
    let position: unknown = null;
    if (found !== undefined) {
      const index = found.shared.segments.indexIn(found.segment, Math.min(Math.max(point.offset, 0), found.segment.length));
      position = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(found.shared.text, index));
    }
    const anchor: Anchor = { blockId: point.blockId, offset: point.offset, position };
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
        const blockId = found?.segment.boundary?.block;
        if (found === undefined || blockId === undefined || !shownParent.has(blockId) || segmentOf(blockId)?.segment !== found.segment) return null;
        return { blockId, offset: found.offset };
      }
    }
    // Before this replica has the text the position refers to, use the sent offset.
    if (!shownParent.has(anchor.blockId)) return null;
    const offset = typeof anchor.offset === "number" && Number.isFinite(anchor.offset) ? Math.trunc(anchor.offset) : 0;
    return { blockId: anchor.blockId, offset: Math.max(0, Math.min(offset, segmentOf(anchor.blockId)?.segment.length ?? 0)) };
  };

  return {
    applyOperations,
    anchorPoint,
    resolveAnchor,
    isShown: (id) => shownParent.has(id),
    destroy: () => {
      entries.unobserveDeep(entriesObserver);
      textsMap.unobserveDeep(textsObserver);
      ydoc.off("afterTransaction", afterTransaction);
    },
  };
}

/**
 * Text ops that turn a block's text as it was (`before`) into its rebuilt segment's `pieces`.
 * Pieces from `before` are kept, in order, with any change of marks; the rest is inserted:
 * new text, or text that joined from another block (a merge).
 */
function textOperations(blockId: BlockId, before: Segment, pieces: readonly Piece[], encoding: MarkEncoding): Operation[] {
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
  for (const piece of pieces) {
    const size = piece.kind === "text" ? piece.text.length : 1;
    if (piece.origin?.segment === before) {
      if (inserting.length > 0 || piece.origin.offset > kept) flush();
      if (piece.origin.offset > kept) {
        ops.push({ type: "remove_inline", blockId, offset: at, length: piece.origin.offset - kept });
        kept = piece.origin.offset;
      }
      if (!sameAttributes(piece.origin.attributes, piece.attributes)) {
        markOps.push(...markChanges(blockId, at, at + size, piece.origin.attributes, piece.attributes, encoding));
      }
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
  if (kept < before.length) ops.push({ type: "remove_inline", blockId, offset: at, length: before.length - kept });
  return ops;
}

function pieceInline(piece: Piece, encoding: MarkEncoding): Inline {
  const marks = attributesToMarks(piece.attributes, encoding);
  if (piece.kind === "atom") return embedToAtom(piece.embed, marks);
  return marks.length > 0 ? { text: piece.text, marks } : { text: piece.text };
}

function appendInline(inlines: Inline[], inline: Inline): void {
  const last = inlines[inlines.length - 1];
  if (last !== undefined && "text" in last && "text" in inline && typeof last.text === "string" && typeof inline.text === "string" && sameMarks(last.marks ?? [], inline.marks ?? [])) {
    inlines[inlines.length - 1] = { ...last, text: last.text + inline.text };
  } else {
    inlines.push(inline);
  }
}

/** Mark ops that turn the marks shown for `before` into those shown for `after` on [from, to). */
function markChanges(blockId: BlockId, from: number, to: number, before: Attributes, after: Attributes, encoding: MarkEncoding): MarkOperation[] {
  const identity = (mark: Mark): string => `${markKey(mark, encoding)}\u0000${canonicalJson(mark.attrs ?? {})}`;
  const old = attributesToMarks(before as Record<string, unknown>, encoding);
  const now = attributesToMarks(after as Record<string, unknown>, encoding);
  const oldIds = new Set(old.map(identity));
  const nowIds = new Set(now.map(identity));
  const ops: MarkOperation[] = [];
  for (const mark of old) {
    if (nowIds.has(identity(mark))) continue;
    if (encoding.overlapping.has(mark.type)) ops.push({ type: "remove_mark", blockId, from, to, markType: mark.type, attrs: mark.attrs ?? {} });
    // Otherwise a mark of the same type that is still shown replaces it through add_mark.
    else if (!now.some((other) => other.type === mark.type)) ops.push({ type: "remove_mark", blockId, from, to, markType: mark.type });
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
    op.type === "add_mark" ? `${op.mark.type}\u0000${canonicalJson(op.mark.attrs ?? {})}` : `${op.markType}\u0000${op.attrs === undefined ? "-" : canonicalJson(op.attrs)}`;
  const joined = (kind: MarkOperation["type"]): MarkOperation[] => {
    const out: MarkOperation[] = [];
    for (const op of ops) {
      if (op.type !== kind) continue;
      const at = out.findIndex((each) => keyOf(each) === keyOf(op) && each.to === op.from);
      if (at === -1) out.push(op);
      else out[at] = { ...out[at]!, to: op.to };
    }
    return out;
  };
  return [...joined("remove_mark"), ...joined("add_mark")];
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
