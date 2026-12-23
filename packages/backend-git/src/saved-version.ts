// What the local and GitHub stores say about a saved version: what the save merged, and the commit it is. Types only, so a browser can import it.
import type { Actor, Doc } from "@molat/engine";
import type { BlockConflict } from "./merge-blocks.ts";

/** What a save merged when the file had changed outside the editor since the document was loaded. */
export interface SaveMerge {
  /** The document as saved: the outside changes and ours. The caller continues from this document, not from the one it saved. */
  readonly doc: Doc;
  /** The blocks both sides touched; empty for a clean merge. */
  readonly conflicts: readonly BlockConflict[];
}

/** What a save gives back. `merge` is there only when `mergeOutsideEdits` is on and the save merged outside changes into the document. */
export interface GitSaveResult {
  readonly version: string;
  readonly merge?: SaveMerge;
}

/** One commit that touched a document. */
export interface GitHistoryEntry {
  /** The full commit id. Pass it to `loadAt` or `restore`. */
  readonly commit: string;
  readonly authorName: string;
  readonly authorEmail: string;
  /** Author date, ISO 8601. */
  readonly date: string;
  readonly subject: string;
  /**
   * Who made the change, when the commit was made by this store (from its `Molat-Actor`, `Model` and `Run-Id` trailers).
   * Anyone who can commit to the repository can write those trailers, so this is a label, not a verified identity.
   */
  readonly actor?: Actor;
}
