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
    const id = `empty-${client.toString(36)}`;
    if (Y.getState(ydoc.store, client) > 0 || everStored.has(id)) continue;
    const block: Block = { id, type: defaultBlock, ...(Object.keys(attrs).length > 0 ? { attrs: attrs as Attrs } : {}), content: [] };
    return { block, order: keyBetween(null, null), textKey: `${client.toString(36)}.text`, client };
  }
}

/** Stores a placeholder, as the same Yjs items on every replica that does. */
export function storePlaceholder(ydoc: Y.Doc, { block, order, textKey, client }: Placeholder): void {
  const written = new Y.Doc();
  written.clientID = client;
  written.transact(() => {
    const token = `${client.toString(36)}.start`;
    const text = new Y.Text();
    textsOf(written).set(textKey, text);
    text.applyDelta([{ insert: boundaryEmbed({ block: block.id, token }) }, { insert: endEmbed }]);
    blocksOf(written).set(block.id, createEntry(block, null, order, { text: textKey, token }));
  });
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(written));
  written.destroy();
}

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
