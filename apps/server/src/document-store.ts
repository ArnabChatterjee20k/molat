/** A saved snapshot: its version and its full Yjs state. */
export interface Snapshot {
  version: number;
  state: Uint8Array;
}

/** An update stored while it was waiting for state the room lacked, with the id of its row. */
export interface StoredWaitingUpdate {
  /** Identifies the row; pass it back to `settleWaitingUpdates`. */
  id: string;
  /** The update as the peer sent it, which nobody has checked as part of the document yet. */
  update: Uint8Array;
  /** How many of `StoredDocument.updates` come before this row in the order rows were written. */
  after: number;
}

/** A document as stored: the latest snapshot (if any) and the updates appended after it, oldest first. */
export interface StoredDocument {
  snapshot: Uint8Array | null;
  /** Version of `snapshot`; pass it back to `compact`. */
  snapshotVersion: number | null;
  /** The updates that were applied to the document when they were stored. */
  updates: Uint8Array[];
  /**
   * The updates stored while they waited, oldest first, and not settled since. A snapshot never holds them: a room
   * checks each one again when it loads. Absent when there are none.
   */
  waitingUpdates?: StoredWaitingUpdate[];
}

/** How a room ends the waiting rows it stored: the ones it has since applied, and the ones it has dropped. */
export interface WaitingUpdateOutcome {
  /** Rows whose update is now part of the room's document: they stop being waiting rows and are folded in at the next snapshot. */
  applied: string[];
  /** Rows whose update was refused or dropped: they are deleted. */
  dropped: string[];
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
  /**
   * Appends one Yjs update (possibly several merged) after everything appended so far. With `isWaiting`, the update
   * is stored as a waiting row: one the room has not applied, kept apart until the room settles it. Returns the
   * row's id.
   */
  appendUpdate(documentId: string, update: Uint8Array, options?: { isWaiting?: boolean }): Promise<string | void>;
  /**
   * Saves a new snapshot and drops the updates it covers (every update appended so far except waiting rows).
   * The snapshot is `state` merged with those updates, and with the current snapshot when it isn't
   * `basedOnVersion`, so updates from other writers survive. Waiting rows are neither merged nor deleted: they
   * stay as they are until `settleWaitingUpdates`. Returns its version and its full content, which the caller
   * applies so it holds everything the snapshot holds.
   */
  compact(documentId: string, state: Uint8Array, basedOnVersion: number | null): Promise<Snapshot>;
  /**
   * Ends waiting rows: an applied one becomes an ordinary row where it was written (it keeps its position among the
   * rows, so a later load replays it at the same place), a dropped one is deleted. Unknown ids are ignored. A row the
   * room could not apply because Yjs threw is in neither list: it stays waiting, and the next load classifies it again.
   */
  settleWaitingUpdates(documentId: string, outcome: WaitingUpdateOutcome): Promise<void>;
  /** True when the backing services answer. Used by /readyz. */
  isReady(): Promise<boolean>;
  /** The document's restore points, newest first. Stores without restore points leave these out. */
  listRestorePoints?(documentId: string): Promise<RestorePoint[]>;
  /** The full state of one restore point, or null when the document has no such restore point. */
  loadRestorePoint?(documentId: string, version: number): Promise<Uint8Array | null>;
  /** Adds a restore to the document's audit log. */
  recordRestore?(documentId: string, record: RestoreRecord): Promise<void>;
}
