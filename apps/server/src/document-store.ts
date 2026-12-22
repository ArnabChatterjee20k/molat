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

/** A snapshot kept so the document can be brought back to it. */
export interface RestorePoint {
  version: number;
  createdAt: Date;
}

/** A restore, as the document's audit log records it. */
export interface RestoreRecord {
  /** The restore point the document was brought back to. */
  version: number;
  /**
   * Who asked for it, as the caller claims: free text from the request, not verified (anyone with the admin token can
   * put any name). Null when not named. Stays unverified until real auth (#65).
   */
  requestedBy: string | null;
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
  /**
   * The same, but every update equal to one of `keptRows` stays as it is and is not merged into the snapshot. `state`
   * doesn't hold them: they wait for other updates, or could not be used. Optional, and nothing is lost without it: the
   * snapshot then holds the waiting updates too, and a document with an update that can't be used gets no new snapshot.
   */
  compactExcept?(documentId: string, state: Uint8Array, basedOnVersion: number | null, keptRows: readonly Uint8Array[]): Promise<Snapshot>;
  /** True when the backing services answer. Used by /readyz. */
  isReady(): Promise<boolean>;
  /** The document's restore points, newest first. Stores without restore points leave these out. */
  listRestorePoints?(documentId: string): Promise<RestorePoint[]>;
  /** The full state of one restore point, or null when the document has no such restore point. */
  loadRestorePoint?(documentId: string, version: number): Promise<Uint8Array | null>;
  /** Adds a restore to the document's audit log. */
  recordRestore?(documentId: string, record: RestoreRecord): Promise<void>;
}
