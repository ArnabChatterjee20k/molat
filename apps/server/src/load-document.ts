// Builds a document from what is stored. A row that can't be read, or can't be applied, is set aside: the document opens
// with everything else, and the row stays in the store.
import * as Y from "yjs";
import type { StoredDocument } from "./document-store.ts";
import { continuesRemovedContent, isConflicting } from "./conflicting-update.ts";
import { HeldUpdates } from "./held-updates.ts";
import { isStorable } from "./storable-update.ts";

export const conflictMessage = "the update names content that is something else in the document";

export interface LoadedDocument {
  readonly doc: Y.Doc;
  readonly held: HeldUpdates;
  /** Rows the document does without, whole or in part. They must stay in the store. */
  readonly setAside: readonly { readonly row: Uint8Array; readonly error: unknown; /** Only the part that waited for other updates is missing. */ readonly wasWaiting: boolean }[];
  /** What the snapshot left waiting: no row has it. */
  readonly withoutRow: Uint8Array | undefined;
}

/** Throws only when the snapshot itself can't be read. */
export function loadDocument({ snapshot, updates }: Pick<StoredDocument, "snapshot" | "updates">): LoadedDocument {
  /** Rows to do without, by position. `rest` is only what the row left waiting; the part before it was applied. */
  const failed = new Map<number, { part: "row" | "rest"; error: unknown }>();
  for (;;) {
    /** Rows with content the document has something else for. Yjs skips that part, so only the row still has it. */
    const conflicting = new Map<number, Error>();
    const findConflicts = (position: number, { structs }: ReturnType<typeof Y.decodeUpdate>): "none" | "some" | "unusable" => {
      const isUnusable = continuesRemovedContent(doc, structs);
      if (!isUnusable && !isConflicting(doc, structs)) return "none";
      conflicting.set(position, new Error(conflictMessage));
      return isUnusable ? "unusable" : "some";
    };
    const doc = new Y.Doc();
    const held = new HeldUpdates(doc);
    if (snapshot) Y.applyUpdate(doc, snapshot);
    const fromSnapshot = new HeldUpdates(doc).take()?.update;
    const rows = fromSnapshot === undefined ? updates : [...updates, fromSnapshot];
    const positions = new Map(rows.map((row, position) => [row, position]));
    let current = { position: 0, part: "row" as "row" | "rest" };
    try {
      rows.forEach((row, position) => {
        const failure = failed.get(position);
        if (failure?.part === "row") return;
        let decoded: ReturnType<typeof Y.decodeUpdate>;
        try {
          decoded = Y.decodeUpdate(row);
          if (!isStorable(row, decoded)) throw new Error("the update can't be stored again");
        } catch (error) {
          failed.set(position, { part: "row", error });
          return;
        }
        if (findConflicts(position, decoded) === "unusable") return;
        current = { position, part: "row" };
        Y.applyUpdate(doc, row);
        if (failure) new HeldUpdates(doc).take();
        else if (row === fromSnapshot) held.takeFromSnapshot(row);
        else held.take(row);
        for (let ready = held.takeReady(); ready.length > 0; ready = held.takeReady()) {
          for (const { update, row: source } of ready) {
            const position = positions.get(source)!;
            if (findConflicts(position, Y.decodeUpdate(update)) === "unusable") continue;
            current = { position, part: "rest" };
            Y.applyUpdate(doc, update);
            held.take(source);
          }
        }
      });
      const setAside = [...[...failed].map(([position, { part, error }]) => ({ row: rows[position]!, error, wasWaiting: part === "rest" })), ...[...conflicting].map(([position, error]) => ({ row: rows[position]!, error, wasWaiting: true }))];
      return { doc, held, setAside, withoutRow: fromSnapshot };
    } catch (error) {
      // Yjs may have stopped halfway, so this copy of the document can't be used: start again without that row.
      failed.set(current.position, { part: current.part, error });
      doc.destroy();
    }
  }
}
