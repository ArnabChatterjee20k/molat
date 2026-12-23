// Reads and writes the attrs of single blocks in a Y.Doc without reading the whole document, for a server that keeps a
// few blocks current. See LAYOUT.md.
import * as Y from "yjs";
import type { Attrs, BlockId } from "@molat/engine";
import { blocksOf, field, isBlockId, readAttrs, readType, writeTypeAndAttrs } from "./layout.ts";

/** A block's id and its attrs as stored. */
export interface StoredAttrs {
  readonly id: BlockId;
  readonly attrs: Attrs;
}

/** The blocks of one type, ordered by id. One pass over the document's blocks; their text is not read. */
export function storedBlocksOfType(ydoc: Y.Doc, type: string): StoredAttrs[] {
  const found: StoredAttrs[] = [];
  for (const [id, entry] of blocksOf(ydoc)) {
    // A peer can put anything in the map; an entry without a parent is still on its way.
    if (!(entry instanceof Y.Map) || !isBlockId(id) || !entry.has(field.parent) || readType(entry) !== type) continue;
    found.push({ id, attrs: readAttrs(entry) ?? {} });
  }
  return found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Replaces the attrs of blocks, in one change with `origin`, so peers get it like any edit. A block that is not stored is skipped. */
export function writeStoredAttrs(ydoc: Y.Doc, changes: readonly StoredAttrs[], origin: unknown): void {
  const entries = blocksOf(ydoc);
  ydoc.transact(() => {
    for (const { id, attrs } of changes) {
      const entry: unknown = entries.get(id);
      if (entry instanceof Y.Map) writeTypeAndAttrs(entry as Y.Map<unknown>, readType(entry as Y.Map<unknown>), attrs);
    }
  }, origin);
}
