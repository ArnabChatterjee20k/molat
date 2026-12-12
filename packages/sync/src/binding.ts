import * as Y from "yjs";
import type { Actor, Attrs, Block, BlockId, Inline, Operation, SchemaSpec, Transaction } from "@molat/engine";
import {
  attributesToMarks,
  blocksOf,
  canonicalJson,
  contentOf,
  createEntry,
  deltaLength,
  deltaToInlines,
  field,
  inlinesToDelta,
  markEncodingFor,
  markFromAttribute,
  markKey,
  marksToAttributes,
  markTypeOfKey,
  readAttrs,
  readInlines,
  readOrder,
  readParent,
  readShallowBlock,
  readType,
  writePosition,
  writeTypeAndAttrs,
  type DeltaInsert,
  type MarkEncoding,
} from "./layout.ts";
import { keyBetween, keysBetween } from "./order-key.ts";
import { comesBefore, cycleAbove, placementOf, type Placement, type StoredPosition } from "./placement.ts";

export interface BindingOptions {
  /** Called once per Y.Doc transaction this binding did not make, with the same change as Molat operations. */
  readonly onRemoteTransaction: (transaction: Transaction, origin: unknown) => void;
  /** Mark types with `allowsOverlap` are stored so that several of them can cover the same text. */
  readonly schema?: SchemaSpec;
  /** Actor given to remote transactions. Yjs updates do not say who made them. */
  readonly remoteActor?: Actor;
}

/** A Y.Doc kept in step with one editor's Molat Doc. */
export interface YDocBinding {
  /**
   * Writes operations the editor has already applied to its Doc into the Y.Doc, in one Yjs
   * transaction. Operations must be valid for the Doc as the binding last saw it.
   */
  applyOperations(ops: readonly Operation[], origin?: unknown): void;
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

/**
 * Binds a Y.Doc to an editor. The editor's Doc must equal `readDoc(ydoc)` at this moment.
 * Local changes go in through `applyOperations`; every other change to the Y.Doc comes out as
 * a transaction (`addToHistory: false`) through `onRemoteTransaction`.
 */
export function bindYDoc(ydoc: Y.Doc, options: BindingOptions): YDocBinding {
  const entries = blocksOf(ydoc);
  const encoding = markEncodingFor(options.schema);
  const remoteActor = options.remoteActor ?? defaultRemoteActor;
  const ownTransactions = new WeakSet<Y.Transaction>();

  // Every stored block, shown or not.
  const positions = new Map<BlockId, StoredPosition>();
  const storedChildren = new Map<BlockId | null, Set<BlockId>>();
  const typesAndAttrs = new Map<BlockId, TypeAndAttrs>();
  // Each text block's length as the editor has it. Yjs zeroes a deleted Y.Text's length, so a
  // replaced entry's old length has to be known from here.
  const textLengths = new Map<BlockId, number>();
  const positionOf = (id: BlockId): StoredPosition | undefined => positions.get(id);
  // The tree as the editor's Doc has it: placement and sorted siblings of every shown block.
  const shownParent = new Map<BlockId, BlockId | null>();
  const shownSibling = new Map<BlockId, Sibling>();
  const childrenOf = new Map<BlockId | null, Sibling[]>();
  // Shown at the top level only because a parent cycle was broken there.
  const hoisted = new Set<BlockId>();

  const setStored = (id: BlockId, position: StoredPosition | undefined): void => {
    const before = positions.get(id);
    if (before !== undefined) storedChildren.get(before.parent)?.delete(id);
    if (position === undefined) {
      positions.delete(id);
      typesAndAttrs.delete(id);
      textLengths.delete(id);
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
    const text = contentOf(entry);
    if (text !== undefined) textLengths.set(id, text.length);
    else textLengths.delete(id);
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

  /** How many siblings come before a block with this order key and id. */
  const insertionIndex = (list: readonly Sibling[], item: Sibling): number => {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (comesBefore(list[mid]!, item)) low = mid + 1;
      else high = mid;
    }
    return low;
  };

  const indexOfShown = (id: BlockId): number => {
    const sibling = shownSibling.get(id);
    if (sibling === undefined) throw missingBlock(id);
    return insertionIndex(siblingsOf(shownParent.get(id) ?? null), sibling);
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

  // ---- Initial state ------------------------------------------------------------------------

  for (const id of entries.keys()) readStored(id);
  for (const id of positions.keys()) {
    const placement = placementOf(id, positionOf);
    if (!placement.isShown) continue;
    const sibling = { id, order: positions.get(id)!.order };
    siblingsOf(placement.parent).push(sibling);
    shownParent.set(id, placement.parent);
    shownSibling.set(id, sibling);
    if (placement.parent === null && positions.get(id)!.parent !== null) hoisted.add(id);
  }
  for (const list of childrenOf.values()) list.sort((a, b) => (comesBefore(a, b) ? -1 : comesBefore(b, a) ? 1 : 0));

  // ---- Local operations → Y.Doc -------------------------------------------------------------

  const entryOf = (id: BlockId): Y.Map<unknown> => {
    const entry = entries.get(id);
    if (entry === undefined || !shownParent.has(id)) throw missingBlock(id);
    return entry;
  };

  // Text blocks the current local transaction created or edited. Yjs fires no event for a Y.Text
  // created in the same transaction, so their lengths are refreshed when the transaction ends.
  const touchedTexts = new Set<BlockId>();

  const textOf = (id: BlockId): Y.Text => {
    touchedTexts.add(id);
    const text = contentOf(entryOf(id));
    if (text === undefined) throw new Error(`sync: block "${id}" is not a text block`);
    return text;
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

  const writeBlock = (block: Block, parent: BlockId | null, order: string): void => {
    if (entries.has(block.id)) {
      if (shownParent.has(block.id)) throw new Error(`sync: block id "${block.id}" is already in the document`);
      // Re-inserting a removed id (undo): a hidden leftover with that id gives way.
      dropHidden(block.id);
    }
    entries.set(block.id, createEntry(block, parent, order, encoding));
    setStored(block.id, { parent, order });
    typesAndAttrs.set(block.id, { type: block.type, attrs: nonEmpty(block.attrs) });
    if (block.content !== undefined) touchedTexts.add(block.id);
    place(block.id, parent, order);
    const children = block.children ?? [];
    // Blocks a peer put under this id while it was removed are hidden; the inserted block
    // replaces them, so delete them rather than let them reappear on other replicas only.
    const inserted = new Set(children.map((child) => child.id));
    for (const stored of [...(storedChildren.get(block.id) ?? [])]) {
      if (!inserted.has(stored) && !shownParent.has(stored)) dropHidden(stored);
    }
    const keys = keysBetween(null, null, children.length);
    children.forEach((child, i) => writeBlock(child, block.id, keys[i]!));
  };

  const removeBlock = (id: BlockId): void => {
    entryOf(id);
    for (const removed of shownSubtree(id).reverse()) {
      entries.delete(removed);
      unplace(removed);
      setStored(removed, undefined);
      childrenOf.delete(removed);
    }
  };

  const insertInlines = (text: Y.Text, offset: number, inlines: readonly Inline[]): void => {
    let at = offset;
    for (const { insert, attributes } of inlinesToDelta(inlines, encoding)) {
      if (typeof insert === "string") text.insert(at, insert, attributes ?? {});
      else text.insertEmbed(at, insert, attributes ?? {});
      at += deltaLength(insert);
    }
  };

  const applyOne = (op: Operation): void => {
    switch (op.type) {
      case "insert_inline":
        return insertInlines(textOf(op.blockId), op.offset, op.inlines);
      case "remove_inline":
        return textOf(op.blockId).delete(op.offset, op.length);
      case "add_mark": {
        // One formatting key per mark type replaces a same-type mark; overlapping types get a key per attrs.
        const text = textOf(op.blockId);
        // It also removes conflicting marks, and with them any marks those were hiding (see remove_mark).
        const conflicting = encoding.conflicts.get(op.mark.type);
        if (conflicting !== undefined) {
          clearMarks(text, op.from, op.to, encoding, (key, _value, shown) => !shown.has(key) || conflicting.has(markTypeOfKey(key)));
        }
        return text.format(op.from, op.to - op.from, marksToAttributes([op.mark], encoding));
      }
      case "remove_mark": {
        const wanted = op.attrs === undefined ? undefined : canonicalJson(op.attrs);
        const text = textOf(op.blockId);
        // Also drop marks hidden by a conflicting mark, so removing that mark cannot reveal them.
        return clearMarks(text, op.from, op.to, encoding, (key, value, shown) => {
          if (!shown.has(key)) return true;
          if (markTypeOfKey(key) !== op.markType) return false;
          return wanted === undefined || canonicalJson(markFromAttribute(key, value).attrs ?? {}) === wanted;
        });
      }
      case "insert_block": {
        if (op.parentId !== null) entryOf(op.parentId);
        return writeBlock(op.block, op.parentId, keyAt(op.parentId, op.index));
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
        const text = textOf(op.blockId);
        const tail = sliceInlines(readInlines(text, encoding), op.offset);
        const parent = shownParent.get(op.blockId) ?? null;
        const index = indexOfShown(op.blockId) + 1;
        const newBlock: Block = {
          id: op.newBlockId,
          type: op.newBlockType ?? typeAndAttrsOf(op.blockId).type,
          ...attrsField(op.newBlockAttrs !== undefined ? op.newBlockAttrs : typeAndAttrsOf(op.blockId).attrs),
          content: tail,
        };
        writeBlock(newBlock, parent, keyAt(parent, index));
        text.delete(op.offset, text.length - op.offset);
        return;
      }
      case "merge_block": {
        settleCycleAround(op.blockId);
        const moved = readInlines(textOf(op.blockId), encoding);
        const into = textOf(op.intoBlockId);
        insertInlines(into, into.length, moved);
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
    ydoc.transact((transaction) => {
      ownTransactions.add(transaction);
      touchedTexts.clear();
      for (const op of ops) applyOne(op);
      for (const id of touchedTexts) {
        const text = positions.has(id) ? contentOf(entries.get(id)!) : undefined;
        if (text !== undefined) textLengths.set(id, text.length);
      }
      touchedTexts.clear();
    }, origin ?? null);
  };

  // ---- Y.Doc events → operations ------------------------------------------------------------

  const operationsFromYEvents = (events: readonly Y.YEvent<any>[]): Operation[] => {
    const structural = new Set<BlockId>();
    const retyped = new Set<BlockId>();
    const textEvents = new Map<BlockId, Y.YTextEvent>();
    // Ids whose entry was replaced by another (two replicas re-inserted the same removed id).
    const replaced = new Set<BlockId>();
    for (const event of events) {
      if (event.target === entries && event instanceof Y.YMapEvent) {
        for (const key of event.keysChanged) structural.add(key);
        for (const [key, change] of event.changes.keys) {
          if (change.action === "update") {
            replaced.add(key);
            retyped.add(key);
          }
        }
        continue;
      }
      const id = event.path[0];
      if (typeof id !== "string") continue;
      if (event instanceof Y.YTextEvent) {
        textEvents.set(id, event);
      } else if (event instanceof Y.YMapEvent && event.path.length === 1) {
        if (event.keysChanged.has(field.parent) || event.keysChanged.has(field.order)) structural.add(id);
        if (event.keysChanged.has(field.type) || event.keysChanged.has(field.attrs)) retyped.add(id);
      }
    }

    const ops: Operation[] = [];
    const previousTypes = new Map<BlockId, TypeAndAttrs | undefined>();
    for (const id of retyped) previousTypes.set(id, typesAndAttrs.get(id));
    const previousLengths = new Map<BlockId, number>();
    for (const id of replaced) previousLengths.set(id, textLengths.get(id) ?? 0);
    for (const id of structural) readStored(id);
    for (const id of retyped) readStored(id);

    // Which blocks may now sit somewhere else: changed ones, anything near a cycle, and the
    // stored children of every block that appears or disappears.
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

    const inserted = new Set<BlockId>();
    const moved: BlockId[] = [];
    const removed = new Set<BlockId>();
    for (const [id, placement] of next) {
      const wasShown = shownParent.has(id);
      if (placement.isShown && !wasShown) inserted.add(id);
      else if (!placement.isShown && wasShown) removed.add(id);
      else if (placement.isShown) {
        if (shownParent.get(id) !== placement.parent || shownSibling.get(id)?.order !== positions.get(id)!.order) moved.push(id);
      }
    }
    const finalParent = (id: BlockId): BlockId | null => {
      const placement = next.get(id);
      return placement?.isShown ? placement.parent : (shownParent.get(id) ?? null);
    };

    // 1. New blocks, parents first. A new block's new children travel inside it.
    const newChildren = new Map<BlockId | null, Sibling[]>();
    for (const id of inserted) {
      const parent = finalParent(id);
      const list = newChildren.get(parent) ?? [];
      list.push({ id, order: positions.get(id)!.order });
      newChildren.set(parent, list);
    }
    for (const list of newChildren.values()) list.sort((a, b) => (comesBefore(a, b) ? -1 : 1));
    const snapshot = (id: BlockId): Block => {
      const { type, attrs } = typeAndAttrsOf(id);
      // Stored attrs may be briefly missing (see readStored), so use the last known ones.
      const { attrs: _storedAttrs, ...shallow } = readShallowBlock(id, entries.get(id)!, encoding);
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
      const index = place(id, parent, positions.get(id)!.order);
      ops.push({ type: "insert_block", parentId: parent, index, block: snapshot(id) });
    };
    for (const id of inserted) insertShown(id);

    // 2. Moves, shallowest final depth first, so no move puts a block inside itself.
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
      const index = place(id, parent, positions.get(id)!.order);
      if (from.parentId === parent && from.index === index) continue;
      ops.push({ type: "move_block", blockId: id, parentId: parent, index, from });
    }

    // 3. Removals: only the topmost; descendants go with them.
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

    // 4. Type and attrs, then text, for blocks that were shown before and still are.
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
    for (const id of replaced) {
      if (!shownParent.has(id) || inserted.has(id)) continue;
      const oldLength = previousLengths.get(id) ?? 0;
      if (oldLength > 0) ops.push({ type: "remove_inline", blockId: id, offset: 0, length: oldLength });
      const text = contentOf(entries.get(id)!);
      const inlines = text === undefined ? [] : readInlines(text, encoding);
      if (inlines.length > 0) ops.push({ type: "insert_inline", blockId: id, offset: 0, inlines });
    }
    for (const [id, event] of textEvents) {
      if (!shownParent.has(id) || inserted.has(id) || replaced.has(id)) continue;
      ops.push(...operationsFromTextDelta(id, event.delta as TextDelta, event.target as Y.Text, encoding));
    }
    return ops;
  };

  const observer = (events: Y.YEvent<any>[], transaction: Y.Transaction): void => {
    const ops = ownTransactions.has(transaction) ? [] : operationsFromYEvents(events);
    for (const event of events) {
      const id = event.path[0];
      if (event instanceof Y.YTextEvent && typeof id === "string" && positions.has(id)) textLengths.set(id, (event.target as Y.Text).length);
    }
    if (ops.length > 0) options.onRemoteTransaction({ ops, actor: remoteActor, addToHistory: false }, transaction.origin);
  };
  entries.observeDeep(observer);

  return {
    applyOperations,
    destroy: () => entries.unobserveDeep(observer),
  };
}

type TextDelta = readonly { insert?: string | object; retain?: number; delete?: number; attributes?: Record<string, unknown> }[];

/**
 * Text ops for one Y.Text change. Positions in a delta are positions in the text after the
 * change for everything already passed, so `after` (the text now) gives the marks of a range.
 */
function operationsFromTextDelta(blockId: BlockId, delta: TextDelta, after: Y.Text, encoding: MarkEncoding): Operation[] {
  const ops: Operation[] = [];
  let afterDelta: DeltaInsert[] | undefined;
  let at = 0;
  for (const change of delta) {
    if (change.insert !== undefined) {
      const inlines = deltaToInlines([{ insert: change.insert, attributes: change.attributes } as DeltaInsert], encoding);
      if (inlines.length > 0) ops.push({ type: "insert_inline", blockId, offset: at, inlines });
      at += deltaLength(change.insert);
    } else if (change.delete !== undefined) {
      ops.push({ type: "remove_inline", blockId, offset: at, length: change.delete });
    } else if (change.retain !== undefined) {
      const changedTypes = new Set(Object.keys(change.attributes ?? {}).map(markTypeOfKey));
      const affected = new Set(changedTypes);
      for (const type of changedTypes) for (const other of encoding.conflicts.get(type) ?? []) affected.add(other);
      if ([...changedTypes].some((type) => encoding.conflicts.has(type))) {
        // Marks that exclude each other are involved: what shows can differ from what changed,
        // so restate the affected mark types on this range from the text as it is now.
        afterDelta ??= after.toDelta() as DeltaInsert[];
        ops.push(...restateMarks(blockId, at, at + change.retain, [...affected].sort(), afterDelta, encoding));
        at += change.retain;
        continue;
      }
      for (const [key, value] of Object.entries(change.attributes ?? {})) {
        const from = at;
        const to = at + change.retain;
        if (value === null || value === undefined) {
          const markType = markTypeOfKey(key);
          ops.push(
            key === markType
              ? { type: "remove_mark", blockId, from, to, markType }
              : { type: "remove_mark", blockId, from, to, markType, attrs: attrsOfOverlapKey(key) ?? {} },
          );
        } else {
          ops.push({ type: "add_mark", blockId, from, to, mark: markFromAttribute(key, value) });
        }
      }
      at += change.retain;
    }
  }
  return ops;
}

/** Removes the given mark types from [from, to), then adds back the ones `text` shows there. */
function restateMarks(blockId: BlockId, from: number, to: number, types: readonly string[], text: readonly DeltaInsert[], encoding: MarkEncoding): Operation[] {
  const ops: Operation[] = types.map((markType) => ({ type: "remove_mark" as const, blockId, from, to, markType }));
  let at = 0;
  for (const { insert, attributes } of text) {
    const length = deltaLength(insert);
    const start = Math.max(at, from);
    const end = Math.min(at + length, to);
    if (start < end) {
      for (const mark of attributesToMarks(attributes, encoding)) {
        if (types.includes(mark.type)) ops.push({ type: "add_mark", blockId, from: start, to: end, mark });
      }
    }
    at += length;
    if (at >= to) break;
  }
  return ops;
}

function attrsOfOverlapKey(key: string): Attrs | undefined {
  try {
    const parsed: unknown = JSON.parse(key.slice(markTypeOfKey(key).length + 1));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Attrs) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Removes, on [from, to), every mark whose formatting key and value `matches` accepts.
 * `shown` holds the keys of marks the text shows there (see `attributesToMarks`).
 */
function clearMarks(
  text: Y.Text,
  from: number,
  to: number,
  encoding: MarkEncoding,
  matches: (key: string, value: unknown, shown: ReadonlySet<string>) => boolean,
): void {
  for (const segment of formattingIn(text, from, to)) {
    const shown = new Set(attributesToMarks(segment.attributes, encoding).map((mark) => markKey(mark, encoding)));
    const cleared: Record<string, null> = {};
    for (const [key, value] of Object.entries(segment.attributes)) if (value !== null && matches(key, value, shown)) cleared[key] = null;
    if (Object.keys(cleared).length > 0) text.format(segment.from, segment.length, cleared);
  }
}

interface FormattedSegment {
  readonly from: number;
  readonly length: number;
  readonly attributes: Record<string, unknown>;
}

/** The parts of [from, to) in a Y.Text, each with the formatting it has. */
function formattingIn(text: Y.Text, from: number, to: number): FormattedSegment[] {
  const segments: FormattedSegment[] = [];
  let at = 0;
  for (const { insert, attributes } of text.toDelta() as DeltaInsert[]) {
    const length = deltaLength(insert);
    const start = Math.max(at, from);
    const end = Math.min(at + length, to);
    if (start < end && attributes !== undefined) segments.push({ from: start, length: end - start, attributes });
    at += length;
    if (at >= to) break;
  }
  return segments;
}

/** The inlines after `offset`. */
function sliceInlines(inlines: readonly Inline[], offset: number): Inline[] {
  const tail: Inline[] = [];
  let at = 0;
  for (const inline of inlines) {
    const length = "text" in inline && typeof inline.text === "string" ? inline.text.length : 1;
    if (at + length <= offset) {
      at += length;
      continue;
    }
    if ("text" in inline && typeof inline.text === "string" && at < offset) tail.push({ ...inline, text: inline.text.slice(offset - at) });
    else tail.push(inline);
    at += length;
  }
  return tail;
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
