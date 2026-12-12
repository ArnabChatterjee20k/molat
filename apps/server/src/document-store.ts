/** A document as stored: the latest snapshot (if any) and the updates appended after it, oldest first. */
export interface StoredDocument {
  snapshot: Uint8Array | null;
  updates: Uint8Array[];
}

/**
 * Where rooms load and save Yjs documents. The Y.Doc is opaque here: the store only keeps bytes.
 * Calls for one document never overlap: the room runs them one at a time.
 */
export interface DocumentStore {
  load(documentId: string): Promise<StoredDocument>;
  /** Appends one Yjs update (possibly several merged) after everything appended so far. */
  appendUpdate(documentId: string, update: Uint8Array): Promise<void>;
  /** Saves `state` as the new snapshot and drops the updates it covers (every update appended so far). */
  compact(documentId: string, state: Uint8Array): Promise<void>;
  /** True when the backing services answer. Used by /readyz. */
  isReady(): Promise<boolean>;
}
