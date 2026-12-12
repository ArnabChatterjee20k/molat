/** A saved snapshot: its version and its full Yjs state. */
export interface Snapshot {
  version: number;
  state: Uint8Array;
}

/** A document as stored: the latest snapshot (if any) and the updates appended after it, oldest first. */
export interface StoredDocument {
  snapshot: Uint8Array | null;
  /** Version of `snapshot`; pass it back to `compact`. */
  snapshotVersion: number | null;
  updates: Uint8Array[];
}

/**
 * Where rooms load and save Yjs documents. The store keeps updates as bytes and only merges them when compacting.
 * One room's calls for a document never overlap; other writers (another server) may still write concurrently.
 */
export interface DocumentStore {
  load(documentId: string): Promise<StoredDocument>;
  /** Appends one Yjs update (possibly several merged) after everything appended so far. */
  appendUpdate(documentId: string, update: Uint8Array): Promise<void>;
  /**
   * Saves a new snapshot and drops the updates it covers (every update appended so far).
   * The snapshot is `state` merged with those updates, and with the current snapshot when it isn't
   * `basedOnVersion`, so updates from other writers survive. Returns its version and its full content,
   * which the caller applies so it holds everything the snapshot holds.
   */
  compact(documentId: string, state: Uint8Array, basedOnVersion: number | null): Promise<Snapshot>;
  /** True when the backing services answer. Used by /readyz. */
  isReady(): Promise<boolean>;
}
