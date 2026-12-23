// The documents agents read, kept from one call to the next: reading one out of its Yjs state takes time in its size.
import type { Doc, SchemaSpec } from "@molat/engine";
import { readDoc } from "@molat/sync";
import { logEvent } from "./log.ts";
import type { Room } from "./room.ts";

export interface DocumentReads {
  /**
   * The room's document as it is now. The same frozen value is given until the document changes or the room closes, so
   * callers share it and cannot change it for each other.
   */
  read(room: Room): Doc;
}

export interface DocumentReadsOptions {
  schema: SchemaSpec;
  /**
   * Most kept across rooms, in bytes of the documents' encoded size; past it the one read longest ago is dropped. The last
   * one read is always kept. A kept document may use up to about seven times its size in heap; one of many small values, which
   * take more than that, counts for more.
   */
  maxKeptBytes: number;
  /** Called each time a document is read out of its Yjs state. */
  onRead?(): void;
}

export function createDocumentReads({ schema, maxKeptBytes, onRead }: DocumentReadsOptions): DocumentReads {
  /** Read longest ago first. */
  const kept = new Map<Room, { doc: Doc; bytes: number; forget: () => void }>();
  let keptBytes = 0;
  /** Rooms whose left-out blocks are in the log: once is enough. */
  const reported = new WeakSet<Room>();

  function read(room: Room): Doc {
    const known = kept.get(room);
    if (known) {
      kept.delete(room);
      kept.set(room, known);
      return known.doc;
    }
    const onLeftOut = (ids: readonly string[]): void => {
      if (reported.has(room)) return;
      reported.add(room);
      logEvent("warn", "document.blocks_left_out", { documentId: room.documentId, count: ids.length, ids: ids.slice(0, 20).map((id) => id.slice(0, 100)) });
    };
    const { value: doc, size } = freezeAndMeasure(readDoc(room.doc, schema, { onLeftOut }));
    onRead?.();
    // A closed room's document has no more events to say when to forget it.
    if (room.doc.isDestroyed) return doc;
    const bytes = Math.max(room.documentSizeBound, size);
    const forget = () => {
      room.doc.off("beforeTransaction", forget);
      room.doc.off("destroy", forget);
      kept.delete(room);
      keptBytes -= bytes;
    };
    // Before a change rather than after: a change that Yjs can't encode is in the document, and no update tells of it.
    room.doc.on("beforeTransaction", forget);
    room.doc.on("destroy", forget);
    kept.set(room, { doc, bytes, forget });
    keptBytes += bytes;
    for (const oldest of kept.values()) {
      if (keptBytes <= maxKeptBytes || kept.size === 1) break;
      oldest.forget();
    }
    return doc;
  }

  return { read };
}

/**
 * What a value adds to the size of the document that holds it, in the bytes of `maxKeptBytes`: a quarter of the heap it
 * takes on 64-bit Node.
 */
const valueSize = { object: 14, listItem: 2, property: 14 } as const;

/**
 * Freezes a value of plain objects and lists, whatever its depth. `size` is about what its objects take up, without the
 * text in them.
 */
export function freezeAndMeasure<T>(root: T): { value: T; size: number } {
  const stack: unknown[] = [root];
  let size = 0;
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== "object" || value === null || Object.isFrozen(value)) continue;
    Object.freeze(value);
    const children = Object.values(value);
    size += valueSize.object + children.length * (Array.isArray(value) ? valueSize.listItem : valueSize.property);
    for (const child of children) stack.push(child);
  }
  return { value: root, size };
}
