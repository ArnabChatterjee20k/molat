// The documents agents read, kept from one call to the next: reading one out of its Yjs state takes time in its size.
import type { Doc, SchemaSpec } from "@molat/engine";
import { readDoc } from "@molat/sync";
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
   * one read is always kept. A kept document may use about four times its encoded size in heap.
   */
  maxKeptBytes: number;
  /** Called each time a document is read out of its Yjs state. */
  onRead?(): void;
}

export function createDocumentReads({ schema, maxKeptBytes, onRead }: DocumentReadsOptions): DocumentReads {
  /** Read longest ago first. */
  const kept = new Map<Room, { doc: Doc; bytes: number; forget: () => void }>();
  let keptBytes = 0;

  function read(room: Room): Doc {
    const known = kept.get(room);
    if (known) {
      kept.delete(room);
      kept.set(room, known);
      return known.doc;
    }
    const doc = deepFreeze(readDoc(room.doc, schema));
    onRead?.();
    // A closed room's document has no more events to say when to forget it.
    if (room.doc.isDestroyed) return doc;
    const bytes = room.documentSizeBound;
    const forget = () => {
      room.doc.off("update", forget);
      room.doc.off("destroy", forget);
      kept.delete(room);
      keptBytes -= bytes;
    };
    // Yjs reports every change to the document as an update, before whoever made the change can go on.
    room.doc.on("update", forget);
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

/** Freezes a value of plain objects and lists, whatever its depth. */
export function deepFreeze<T>(root: T): T {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== "object" || value === null || Object.isFrozen(value)) continue;
    Object.freeze(value);
    for (const child of Object.values(value)) stack.push(child);
  }
  return root;
}
