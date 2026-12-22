// The empty paragraph shown for a document whose blocks are all gone (see LAYOUT.md "Emptied documents").
import { defaultSchemaSpec, type Attrs, type Block, type JsonValue, type SchemaSpec } from "@molat/engine";
import * as Y from "yjs";
import { blocksOf, canonicalJson, createEntry, textsOf } from "./layout.ts";
import { keyBetween } from "./order-key.ts";
import { boundaryEmbed, endEmbed } from "./segments.ts";

/** An empty block every replica shows, under the same id, while the document has none. It is stored by the first edit to it. */
export interface Placeholder {
  readonly block: Block;
  readonly order: string;
  /** The key of its shared text once stored. */
  readonly textKey: string;
  /** The Yjs client its stored form is written as. */
  readonly client: number;
}

/** Yjs picks client ids below this, so no person's edits are ever written as a placeholder's client. */
const firstClient = 2 ** 32;

/**
 * Changes when the stored form of a placeholder does. Two replicas must never write different
 * things as one client, so another form has to go with another client.
 */
const storedForm = 1;

/**
 * The placeholder for a document that shows no block, or undefined for one that never had a block:
 * whoever opens that one first writes its starting content.
 *
 * Its client and id come from what is stored for it and from how many placeholders were stored
 * before, which all replicas share. So people who start typing at once store the very same Yjs
 * items, which merge into one block, and one that was stored and removed is never used again.
 */
export function placeholderOf(ydoc: Y.Doc, schema: SchemaSpec | undefined): Placeholder | undefined {
  // Yjs keeps the keys of removed entries here.
  const everStored = blocksOf(ydoc)._map;
  if (everStored.size === 0) return undefined;
  const { blocks, defaultBlock } = schema ?? defaultSchemaSpec;
  const attrs: Record<string, JsonValue> = {};
  for (const [name, spec] of Object.entries(blocks[defaultBlock]?.attrs ?? {})) if (spec.default !== undefined) attrs[name] = spec.default;
  for (let round = 0; ; round++) {
    const client = firstClient + hashOf(canonicalJson([storedForm, round, defaultBlock, attrs]));
    const block: Block = { id: `empty-${client.toString(36)}`, type: defaultBlock, ...(Object.keys(attrs).length > 0 ? { attrs: attrs as Attrs } : {}), content: [] };
    const placeholder = { block, order: keyBetween(null, null), textKey: `${client.toString(36)}.text`, client };
    if (!isUsed(ydoc, placeholder)) return placeholder;
  }
}

/** Whether anything was ever stored under a placeholder's names: the placeholder itself, or something else a peer wrote there. */
export function isUsed(ydoc: Y.Doc, { block, textKey, client }: Placeholder): boolean {
  return Y.getState(ydoc.store, client) > 0 || blocksOf(ydoc)._map.has(block.id) || textsOf(ydoc)._map.has(textKey);
}

/**
 * Stores a placeholder that isn't used yet, as the same Yjs items on every replica that does, inside
 * the transaction of the edit to it. Updates Yjs holds back may wait for these items. They stay held
 * back, as they are not part of the edit; returns whether there are any, for `applyHeldUpdates`.
 */
export function storePlaceholder(transaction: Y.Transaction, { block, order, textKey, client }: Placeholder): boolean {
  const written = new Y.Doc();
  written.clientID = client;
  written.transact(() => {
    const token = `${client.toString(36)}.start`;
    const text = new Y.Text();
    textsOf(written).set(textKey, text);
    text.applyDelta([{ insert: boundaryEmbed({ block: block.id, token }) }, { insert: endEmbed }]);
    blocksOf(written).set(block.id, createEntry(block, null, order, { text: textKey, token }));
  });
  const { store } = transaction.doc;
  const { pendingStructs, pendingDs } = store;
  const { local } = transaction;
  store.pendingStructs = null;
  store.pendingDs = null;
  try {
    Y.applyUpdate(transaction.doc, Y.encodeStateAsUpdate(written));
  } finally {
    store.pendingStructs = pendingStructs;
    store.pendingDs = pendingDs;
    // Yjs marks the whole transaction as a peer's. It would then take this client's own edit for another client's, and change `clientID`.
    transaction.local = local;
  }
  written.destroy();
  return pendingStructs !== null || pendingDs !== null;
}

/** Applies the updates Yjs held back that can be applied now, in a transaction of their own. */
export function applyHeldUpdates(ydoc: Y.Doc): void {
  const apply = (): void => Y.applyUpdate(ydoc, emptyUpdate);
  // Inside a caller's transaction they would pass for part of its edit. While Yjs is still telling
  // listeners about earlier transactions, the binding would hear of them only after the next edit.
  if (ydoc._transaction === null && ydoc._transactionCleanups.length === 0) apply();
  else ydoc.once("afterAllTransactions", apply);
}

/** No items and no deletions. Yjs looks at what it holds back whenever it applies an update. */
const emptyUpdate = new Uint8Array([0, 0]);

/** A 52-bit hash (two FNV-style halves), so a client made from it stays a safe integer. */
function hashOf(text: string): number {
  let high = 0x811c9dc5;
  let low = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    high = Math.imul(high ^ text.charCodeAt(i), 0x01000193);
    low = Math.imul(low ^ text.charCodeAt(i), 0x5bd1e995);
    low ^= low >>> 15;
  }
  return ((high >>> 0) & 0xfffff) * 2 ** 32 + (low >>> 0);
}
