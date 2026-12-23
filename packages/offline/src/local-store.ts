import * as Y from "yjs";
import type { RateLimit } from "./connection.ts";
import { removeLeftText, textsLeft } from "./left-text.ts";
import { batchUnderLimit, splitUnderLimit } from "./update-batches.ts";
import { isKeyCheckValid, open, seal, sealKeyCheck, type StoredBytes } from "./encryption.ts";

/** Bump when the stores change, and add the step to `upgrade`. */
export const databaseVersion = 1;
export const defaultDatabaseName = "molat-offline";

const documentsStore = "documents";
export const updatesStore = "updates";
export const byDocument = "byDocument";

/** Text a `DocumentStore` hasn't taken yet is kept under this id, apart from a realtime copy of the same document. */
const unsavedTextPrefix = "unsaved:";
export const unsavedTextId = (documentId: string): string => unsavedTextPrefix + documentId;

/** How far the server has confirmed this document's edits, kept across reloads. */
export interface SyncProgress {
  /** Edits counted by the tab that owns the connection, since the document was first stored. */
  editCount: number;
  /** The `editCount` the server last confirmed. */
  confirmedCount: number;
  /** Epoch ms of the last confirmation that left nothing pending, or null. */
  lastSyncedAt: number | null;
}

interface DocumentRecord extends SyncProgress {
  documentId: string;
  /** Names this local copy. Clearing deletes the record, so a store still holding the old id writes nothing more. */
  copyId: string;
  keyCheck: StoredBytes | null;
  /**
   * Edits a closing tab made that no leader reported counting. Kept apart from `editCount`, which the
   * leader overwrites, and folded into it by the leader's next save. Absent in records written before.
   */
  uncountedEdits?: number;
  /** The server's last rate limit on this document, so the next connection (any tab, after a reload) honours it. */
  rateLimit?: RateLimit;
  /** The backend's update limit as last learned (see `withLocalCopy`), so edits made offline are checked against it. */
  maxUpdateBytes?: number;
  /** True once sending stopped for good because an update is over the limit; only discarding the copy ends it. */
  isSendingStopped?: boolean;
  isSendingRefused?: boolean;
  /** Whether the backend last took this user's edits, so opening offline knows. Absent until it has said so. */
  canEdit?: boolean;
}

export interface UpdateRecord extends StoredBytes {
  documentId: string;
  /**
   * True once the backend confirmed it saved this update (or it came from the backend), false until then. Absent in
   * records of a provider, which counts what is confirmed in `SyncProgress`.
   */
  isSaved?: boolean;
  /** For unsaved text: the draft its saves go to after a conflict. */
  draftId?: string;
  /** For unsaved text: counts the times it was written, as does what a page leaves in localStorage. */
  writeCount?: number;
}

/** One stored update with the key it is stored under, and whether the backend has it. */
export interface StoredUpdate {
  key: IDBValidKey;
  bytes: Uint8Array;
  isSaved: boolean;
}

/** What `withLocalCopy` keeps beside the updates. */
export interface CopyState {
  /** The last backend limit learned, or null. */
  maxUpdateBytes: number | null;
  isSendingStopped: boolean;
  /** The backend refused an update with `too-large`: nothing is sent again, whatever the local limit says. */
  isSendingRefused: boolean;
  /** Whether the backend last took this user's edits; null when it never said. */
  canEdit: boolean | null;
}

/** `cleared`: the local copy was deleted (sign-out) while this store had it open; nothing more is written. */
/** `pending-changes`: `clearLocalCopy` refused because edits are not confirmed by the server yet (pass `force`). */
/** `in-use`: `reencryptLocalData` refused because a provider has the document open (or Web Locks are missing). */
export type LocalStoreErrorCode = "unreadable" | "storage-full" | "unavailable" | "cleared" | "pending-changes" | "in-use";

export class LocalStoreError extends Error {
  readonly code: LocalStoreErrorCode;
  /** For `pending-changes`: the documents with unconfirmed edits (at most `maxReportedDocuments`). */
  readonly documentIds: string[];
  constructor(code: LocalStoreErrorCode, message: string, options?: ErrorOptions & { documentIds?: string[] }) {
    super(message, options);
    this.name = "LocalStoreError";
    this.code = code;
    this.documentIds = options?.documentIds ?? [];
  }
}

/**
 * The largest record compaction writes, so a stored update can always be sent as it is: the backend contract's
 * `defaultMaxUpdateBytes` (512 KiB), the limit an editor assumes before it has learned the backend's.
 */
export const defaultMaxRecordBytes = 512 * 1024;

/** The most document ids a `pending-changes` refusal lists. */
export const maxReportedDocuments = 1000;

export interface LocalStoreOptions {
  indexedDB: IDBFactory;
  databaseName?: string;
  /** AES-GCM key. When given, every update is encrypted; data written without it (or with another key) is refused. */
  encryptionKey?: CryptoKey | null;
  /** Compaction writes no record larger than this, unless one stored update already is. Default `defaultMaxRecordBytes`. */
  maxRecordBytes?: number;
}

export interface LoadedDocument {
  updates: Uint8Array[];
  progress: SyncProgress;
  /** Edits closing tabs stored as uncounted, not yet folded into `progress.editCount`. */
  uncountedEdits: number;
  rateLimit: RateLimit | null;
}

/** One document's updates in IndexedDB: appended as they happen and merged into one snapshot now and then. */
export class LocalStore {
  readonly documentId: string;
  private readonly db: IDBDatabase;
  private readonly key: CryptoKey | null;
  private readonly copyId: string;
  private readonly maxRecordBytes: number;
  /** The counts as this store last read or saved them; another leader's save shows up as a difference. */
  private knownProgress: SyncProgress | null = null;

  private constructor(documentId: string, db: IDBDatabase, key: CryptoKey | null, copyId: string, maxRecordBytes: number) {
    this.documentId = documentId;
    this.db = db;
    this.key = key;
    this.copyId = copyId;
    this.maxRecordBytes = maxRecordBytes;
  }

  /** Opens the database and checks the key. Throws `LocalStoreError` ("unreadable") on a key mismatch. */
  static async open(documentId: string, options: LocalStoreOptions): Promise<LocalStore> {
    const db = await openDatabase(options.indexedDB, options.databaseName ?? defaultDatabaseName);
    const key = options.encryptionKey ?? null;
    try {
      // Sealed up front: WebCrypto can't run inside the transaction below without ending it.
      const newKeyCheck = key ? await sealKeyCheck(key, documentId) : null;
      const newCopyId = crypto.randomUUID();
      // One transaction, so two tabs opening at once agree on one record.
      const { record, updateCount } = await transact(db, [documentsStore, updatesStore], "readwrite", (tx) => {
        const documents = tx.objectStore(documentsStore);
        let record: DocumentRecord | undefined;
        let updateCount = 0;
        const get = documents.get(documentId);
        get.onsuccess = () => {
          const count = tx.objectStore(updatesStore).index(byDocument).count(documentId);
          count.onsuccess = () => {
            updateCount = count.result;
            const stored = get.result as DocumentRecord | undefined;
            record = { ...emptyRecord(documentId, newCopyId), ...stored };
            if (typeof record.copyId !== "string" || record.copyId === "") record.copyId = newCopyId;
            if (!record.keyCheck && newKeyCheck && updateCount === 0) record.keyCheck = newKeyCheck;
            documents.put(record);
          };
        };
        return () => ({ record: record!, updateCount });
      });
      if (record.keyCheck) {
        if (!isStoredBytes(record.keyCheck) || !key || !(await isKeyCheckValid(record.keyCheck, key, documentId))) {
          throw new LocalStoreError("unreadable", "the local copy was encrypted with a different key");
        }
      } else if (key && updateCount > 0) {
        throw new LocalStoreError("unreadable", "the local copy is not encrypted");
      }
      return new LocalStore(documentId, db, key, record.copyId, options.maxRecordBytes ?? defaultMaxRecordBytes);
    } catch (error) {
      db.close();
      throw asStoreError(error);
    }
  }

  /**
   * Re-seals one document's local copy from `from` to `to`; see `reencryptLocalData`. Reads and decrypts first
   * (WebCrypto can't run inside a transaction), then swaps the records and the key check in one transaction that
   * aborts if the copy changed meanwhile.
   */
  static async reencrypt(documentId: string, db: IDBDatabase, from: CryptoKey | null, to: CryptoKey, maxRecordBytes: number): Promise<void> {
    const reader = new LocalStore(documentId, db, from, "", maxRecordBytes);
    const { keys, records, record } = await reader.readAll();
    const hasRecord = record !== undefined;
    if (record?.keyCheck) {
      if (!isStoredBytes(record.keyCheck) || !from || !(await isKeyCheckValid(record.keyCheck, from, documentId))) {
        throw new LocalStoreError("unreadable", "the local copy was encrypted with a different key");
      }
    } else if (from && records.length > 0) {
      throw new LocalStoreError("unreadable", "the local copy is not encrypted");
    }
    const updates = await reader.openAll(records);
    // Saved updates merge into records under the limit; unsaved ones stay one record each, so none is lost or marked saved.
    const savedUpdates: Uint8Array[] = [];
    const unsavedUpdates: { update: Uint8Array; isSaved?: false }[] = [];
    updates.forEach((update, index) => {
      const { isSaved } = records[index]!;
      if (isSaved === true) savedUpdates.push(update);
      else unsavedUpdates.push({ update, ...(isSaved === false ? { isSaved } : {}) });
    });
    const savedChunks = savedUpdates.length > 0 ? splitUnderLimit(Y.mergeUpdates(savedUpdates), maxRecordBytes) : [];
    const newRecords: UpdateRecord[] = [];
    for (const { update, ...saved } of unsavedUpdates) newRecords.push({ documentId, ...(await seal(update, to, documentId)), ...saved });
    for (const chunk of savedChunks) newRecords.push({ documentId, ...(await seal(chunk, to, documentId)), isSaved: true });
    const newKeyCheck = await sealKeyCheck(to, documentId);
    const newCopyId = crypto.randomUUID();
    let isChanged = false;
    let workError: unknown;
    try {
      await transact(db, [documentsStore, updatesStore], "readwrite", (tx) => {
        const documents = tx.objectStore(documentsStore);
        const store = tx.objectStore(updatesStore);
        const current = documents.get(documentId);
        const currentKeys = store.index(byDocument).getAllKeys(documentId);
        current.onsuccess = () => {
          currentKeys.onsuccess = () => {
            const now = current.result as DocumentRecord | undefined;
            const isSame =
              (now === undefined) === !hasRecord &&
              now?.copyId === record?.copyId &&
              currentKeys.result.length === keys.length &&
              currentKeys.result.every((key, index) => key === keys[index]);
            if (!isSame) {
              // Edits arrived since the read; nothing is changed, the caller can retry.
              isChanged = true;
              return;
            }
            try {
              for (const key of keys) store.delete(key);
              for (const next of newRecords) store.add(next);
              const base = now ?? emptyRecord(documentId, newCopyId);
              // A fresh copyId: a store still open under the old key finds the copy "cleared" and stops, instead of
              // writing records sealed with the old key into a copy whose key check is the new one.
              documents.put({ ...base, copyId: newCopyId, keyCheck: newKeyCheck } satisfies DocumentRecord);
            } catch (error) {
              // Thrown inside a request callback (a full disk): abort, and report this error rather than the abort.
              workError = error;
              tx.abort();
            }
          };
        };
      });
    } catch (error) {
      throw asStoreError(workError ?? error);
    }
    if (isChanged) throw new LocalStoreError("unavailable", "the local copy changed while it was being re-encrypted");
  }

  /** Only the stored counts, without reading any update (for when reading the updates failed). */
  async readProgress(): Promise<Omit<LoadedDocument, "updates">> {
    let record: DocumentRecord | undefined;
    try {
      await transact(this.db, [documentsStore], "readonly", (tx) => {
        const get = tx.objectStore(documentsStore).get(this.documentId);
        get.onsuccess = () => {
          record = get.result as DocumentRecord | undefined;
        };
      });
    } catch (error) {
      throw asStoreError(error);
    }
    this.knownProgress = progressOf(record);
    return { progress: progressOf(record), uncountedEdits: uncountedOf(record), rateLimit: rateLimitOf(record) };
  }

  /** Every stored update, decrypted. Throws `LocalStoreError` ("unreadable") if any can't be read. */
  async load(): Promise<LoadedDocument> {
    const { records, record } = await this.readAll();
    const updates = await this.openAll(records);
    this.knownProgress = progressOf(record);
    return { updates, progress: progressOf(record), uncountedEdits: uncountedOf(record), rateLimit: rateLimitOf(record) };
  }

  /**
   * Every stored update, decrypted, without the counts: the counts this store knows stay the ones it last
   * loaded or saved, so another leader's save meanwhile still shows up at the next save.
   */
  async loadUpdates(): Promise<Uint8Array[]> {
    const { records } = await this.readAll();
    return this.openAll(records);
  }

  /** Decrypts and checks every record. Throws "unreadable" for one that is malformed, tampered with or under another key. */
  private async openAll(records: UpdateRecord[]): Promise<Uint8Array[]> {
    try {
      const updates = await Promise.all(
        records.map((stored) => {
          if (!isStoredBytes(stored)) throw new Error("malformed record");
          return open(stored, this.key, this.documentId);
        }),
      );
      // Decoded once here (linear in size), so a corrupt update can't throw later from deep inside Yjs.
      for (const update of updates) Y.decodeUpdate(update);
      return updates;
    } catch (error) {
      throw new LocalStoreError("unreadable", "a stored update could not be read", { cause: error });
    }
  }

  async append(update: Uint8Array): Promise<void> {
    const stored = await seal(update, this.key, this.documentId);
    await this.write([updatesStore], (tx) => {
      tx.objectStore(updatesStore).add({ documentId: this.documentId, ...stored } satisfies UpdateRecord);
    });
  }

  /** Stores one update and returns its key. `isSaved` is true for an update that came from the backend. */
  async appendRecord(update: Uint8Array, isSaved: boolean): Promise<IDBValidKey> {
    const stored = await seal(update, this.key, this.documentId);
    let key: IDBValidKey | undefined;
    await this.write([updatesStore], (tx) => {
      const request = tx.objectStore(updatesStore).add({ documentId: this.documentId, ...stored, isSaved } satisfies UpdateRecord);
      request.onsuccess = () => {
        key = request.result;
      };
    });
    if (key === undefined) throw new LocalStoreError("unavailable", "the update was not stored");
    return key;
  }

  /** Every stored update, decrypted, in storage order, with its key and whether the backend has it. */
  async loadRecords(): Promise<StoredUpdate[]> {
    const { keys, records } = await this.readAll();
    const updates = await this.openAll(records);
    return updates.map((bytes, index) => ({ key: keys[index]!, bytes, isSaved: records[index]!.isSaved === true }));
  }

  /** Marks the updates under `keys` as saved by the backend. A key that is gone (compacted away) is skipped. */
  async markSaved(keys: readonly IDBValidKey[]): Promise<void> {
    if (keys.length === 0) return;
    await this.write([updatesStore], (tx) => {
      const store = tx.objectStore(updatesStore);
      for (const key of keys) {
        const get = store.get(key);
        get.onsuccess = () => {
          const record = get.result as UpdateRecord | undefined;
          if (record && record.documentId === this.documentId) store.put({ ...record, isSaved: true }, key);
        };
      }
    });
  }

  /** Merges every saved update into one saved record, so the copy stays small. Unsaved updates are left as they are. */
  async compactSaved(): Promise<void> {
    const { keys, records } = await this.readAll();
    const indexes = records.flatMap((record, index) => (record.isSaved === true ? [index] : []));
    if (indexes.length < 2) return;
    const merged = Y.mergeUpdates(await this.openAll(indexes.map((index) => records[index]!)));
    const sealed = await seal(merged, this.key, this.documentId);
    await this.write([updatesStore], (tx) => {
      const store = tx.objectStore(updatesStore);
      for (const index of indexes) store.delete(keys[index]!);
      store.add({ documentId: this.documentId, ...sealed, isSaved: true } satisfies UpdateRecord);
    });
  }

  /** The learned limit and whether sending has stopped. */
  async readCopyState(): Promise<CopyState> {
    let record: DocumentRecord | undefined;
    try {
      await transact(this.db, [documentsStore], "readonly", (tx) => {
        const get = tx.objectStore(documentsStore).get(this.documentId);
        get.onsuccess = () => {
          record = get.result as DocumentRecord | undefined;
        };
      });
    } catch (error) {
      throw asStoreError(error);
    }
    const stored = record as DocumentRecord | undefined;
    const limit = stored?.maxUpdateBytes;
    return {
      maxUpdateBytes: typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : null,
      isSendingStopped: stored?.isSendingStopped === true,
      isSendingRefused: stored?.isSendingRefused === true,
      canEdit: typeof stored?.canEdit === "boolean" ? stored.canEdit : null,
    };
  }

  /** Keeps the learned limit, the stopped flags and/or the last access with the copy. */
  async saveCopyState(change: Partial<CopyState>): Promise<void> {
    await this.write([], (tx, record) => {
      const next: DocumentRecord = { ...record };
      if (change.maxUpdateBytes !== undefined && change.maxUpdateBytes !== null) next.maxUpdateBytes = change.maxUpdateBytes;
      if (change.isSendingStopped !== undefined) next.isSendingStopped = change.isSendingStopped;
      if (change.isSendingRefused !== undefined) next.isSendingRefused = change.isSendingRefused;
      if (typeof change.canEdit === "boolean") next.canEdit = change.canEdit;
      tx.objectStore(documentsStore).put(next);
    });
  }

  /**
   * Merges the stored updates into as few records as fit under `maxRecordBytes` each (a stored update already
   * over it stays as it is). With `extra` (the whole document, when a write failed), everything is merged and
   * split into records of the same limit, so only a single struct over it can be too large to send.
   * The swap is one transaction, so a crash leaves either the old records or the new ones, never neither.
   */
  async compact(extra?: Uint8Array): Promise<void> {
    const { keys, records } = await this.readAll();
    if (records.length === 0 && !extra) return;
    if (records.length === 1 && !extra) return;
    const updates = await this.openAll(records);
    let merged: Uint8Array[];
    if (extra) {
      updates.push(extra);
      merged = splitUnderLimit(Y.mergeUpdates(updates), this.maxRecordBytes);
    } else {
      merged = this.chunksUnderLimit(updates);
      if (merged.length >= records.length) return;
    }
    const sealed = await Promise.all(merged.map((update) => seal(update, this.key, this.documentId)));
    await this.write([updatesStore], (tx) => {
      const store = tx.objectStore(updatesStore);
      // Only the records this compaction covers are deleted (first, so quota recovery never needs room for both),
      // and the new ones go under new keys, never over another tab's. Records appended meanwhile stay.
      for (const key of keys) store.delete(key);
      for (const record of sealed) store.add({ documentId: this.documentId, ...record } satisfies UpdateRecord);
    });
  }

  /** The updates merged in order into chunks under `maxRecordBytes`, each one already over it kept on its own. */
  private chunksUnderLimit(updates: Uint8Array[]): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    let rest: readonly Uint8Array[] = updates;
    while (rest.length > 0) {
      const { batches, tooLarge, unreadable, coveredCount } = batchUnderLimit(rest, this.maxRecordBytes);
      if (unreadable) throw unreadable;
      chunks.push(...batches);
      if (!tooLarge) break;
      chunks.push(tooLarge);
      rest = rest.slice(coveredCount + 1);
    }
    return chunks;
  }

  /** How many update records the document has. */
  async recordCount(): Promise<number> {
    return transact(this.db, [updatesStore], "readonly", (tx) => {
      const count = tx.objectStore(updatesStore).index(byDocument).count(this.documentId);
      return () => count.result;
    });
  }

  /** Records edits a closing tab made that no leader reported counting; the next leader save folds them in. */
  async addUncountedEdits(count: number): Promise<void> {
    await this.write([], (tx, record) => {
      const uncountedEdits = Math.min(Number.MAX_SAFE_INTEGER, uncountedOf(record) + count);
      tx.objectStore(documentsStore).put({ ...record, uncountedEdits } satisfies DocumentRecord);
    });
  }

  /** Keeps the server's last rate limit for the next connection. */
  async saveRateLimit(rateLimit: RateLimit): Promise<void> {
    await this.write([], (tx, record) => {
      tx.objectStore(documentsStore).put({ ...record, rateLimit: { ...rateLimit } } satisfies DocumentRecord);
    });
  }

  /**
   * Saves the leader's counts, folding in any uncounted edits other tabs recorded, in one transaction.
   * Returns how many were folded in, for the leader to add to its own count.
   */
  async saveProgress(progress: SyncProgress): Promise<number> {
    let folded = 0;
    let saved: SyncProgress | null = null;
    await this.write([], (tx, record) => {
      folded = Math.min(Number.MAX_SAFE_INTEGER, uncountedOf(record) + this.othersUnconfirmed(record));
      const editCount = Math.min(Number.MAX_SAFE_INTEGER, progress.editCount + folded);
      saved = { ...progress, editCount };
      tx.objectStore(documentsStore).put({ ...record, ...progress, editCount, uncountedEdits: 0 } satisfies DocumentRecord);
    });
    this.knownProgress = saved;
    return folded;
  }

  /**
   * Another leader saved its counts since this store last read or wrote them (two tabs leading at once,
   * which the heartbeat fallback allows for a moment): how far its unconfirmed edits grew past the ones
   * this store last saw, which this save would otherwise overwrite. Only the growth: the rest is already
   * in this leader's count, and folding it again on every save would compound. Counting some twice is the safe side.
   */
  private othersUnconfirmed(record: DocumentRecord): number {
    const known = this.knownProgress;
    if (!known) return 0;
    const stored = progressOf(record);
    const storedUnconfirmed = Math.max(0, stored.editCount - stored.confirmedCount);
    const knownUnconfirmed = Math.max(0, known.editCount - known.confirmedCount);
    return Math.max(0, storedUnconfirmed - knownUnconfirmed);
  }

  close(): void {
    this.db.close();
  }

  private async readAll(): Promise<{ keys: IDBValidKey[]; records: UpdateRecord[]; record: DocumentRecord | undefined }> {
    try {
      return await transact(this.db, [documentsStore, updatesStore], "readonly", (tx) => {
        const index = tx.objectStore(updatesStore).index(byDocument);
        const keys = index.getAllKeys(this.documentId);
        const records = index.getAll(this.documentId);
        const record = tx.objectStore(documentsStore).get(this.documentId);
        return () => ({
          keys: keys.result,
          records: records.result as UpdateRecord[],
          record: record.result as DocumentRecord | undefined,
        });
      });
    } catch (error) {
      throw asStoreError(error);
    }
  }

  /** Runs `work` in a write transaction, only if this local copy still exists. Throws "cleared" if it doesn't. */
  private async write(stores: string[], work: (tx: IDBTransaction, record: DocumentRecord) => void): Promise<void> {
    let isCleared = false;
    let workError: unknown;
    try {
      await transact(this.db, [documentsStore, ...stores], "readwrite", (tx) => {
        const get = tx.objectStore(documentsStore).get(this.documentId);
        get.onsuccess = () => {
          const record = get.result as DocumentRecord | undefined;
          if (record?.copyId !== this.copyId) {
            isCleared = true;
            return;
          }
          try {
            work(tx, record);
          } catch (error) {
            // Thrown inside a request callback: abort, and report this error rather than the abort.
            workError = error;
            tx.abort();
          }
        };
      });
    } catch (error) {
      throw asStoreError(workError ?? error);
    }
    if (isCleared) throw new LocalStoreError("cleared", "the local copy was cleared");
  }
}

export interface ClearLocalCopyOptions {
  indexedDB?: IDBFactory;
  databaseName?: string;
  /** Clear even if edits are not confirmed by the server yet; they are lost. */
  force?: boolean;
  /** How long to wait for open tabs to report their pending changes. Default 150 ms. */
  pendingQueryMs?: number;
}

/**
 * Deletes the local copy of one document, or of every document (for sign-out).
 * Refuses with `LocalStoreError` ("pending-changes") while an open tab, the stored progress, or an unsent update
 * of `withLocalCopy` says there are edits the server hasn't confirmed, unless `force` is set. A local-only document (no server)
 * always has pending changes, so clearing one needs `force`.
 * Providers that still have the copy open, in any tab, stop writing to it and report `local-copy-cleared`.
 */
export async function clearLocalCopy(scope: { documentId: string } | "all", options: ClearLocalCopyOptions = {}): Promise<void> {
  const factory = options.indexedDB ?? (typeof indexedDB === "object" ? indexedDB : null);
  if (!factory) throw new LocalStoreError("unavailable", "IndexedDB is not available");
  const documentId = scope === "all" ? null : scope.documentId;
  const databaseName = options.databaseName ?? defaultDatabaseName;
  const isForced = options.force === true;
  // Documents with unconfirmed edits, as open tabs report them and then as stored.
  const pending = new Set<string>();
  if (!isForced) await collectOpenTabsPending(databaseName, documentId, options.pendingQueryMs ?? 150, pending);
  const refuse = () =>
    new LocalStoreError("pending-changes", "the local copy has edits the server hasn't confirmed", {
      documentIds: [...pending].sort(),
    });
  const left = textsLeft(databaseName).filter((text) => documentId === null || text.documentId === documentId);
  if (!isForced) for (const text of left.slice(0, maxReportedDocuments)) pending.add(text.documentId);
  if (pending.size > 0) throw refuse();
  const db = await openDatabase(factory, databaseName);
  try {
    // Checked and deleted in one transaction, so no progress is saved in between.
    await transact(db, [documentsStore, updatesStore], "readwrite", (tx) => {
      const documents = tx.objectStore(documentsStore);
      const updates = tx.objectStore(updatesStore);
      const records = documentId === null ? documents.getAll() : documents.getAll(documentId);
      records.onsuccess = () => {
        if (!isForced) {
          for (const record of records.result as DocumentRecord[]) {
            const { editCount, confirmedCount } = progressOf(record);
            const hasPending = editCount > confirmedCount || uncountedOf(record) > 0;
            if (hasPending && pending.size < maxReportedDocuments) pending.add(String(record.documentId));
          }
        }
        const clear = () => {
          if (pending.size > 0) return;
          if (documentId === null) {
            documents.clear();
            updates.clear();
            return;
          }
          for (const id of [documentId, unsavedTextId(documentId)]) {
            documents.delete(id);
            const keys = updates.index(byDocument).getAllKeys(id);
            keys.onsuccess = () => {
              for (const key of keys.result) updates.delete(key);
            };
          }
        };
        if (isForced) clear();
        else if (documentId === null) collectUnsent(updates, null, pending, clear);
        else collectUnsent(updates, documentId, pending, () => collectUnsent(updates, unsavedTextId(documentId), pending, clear));
      };
    });
  } finally {
    db.close();
  }
  if (pending.size > 0) throw refuse();
  for (const { key } of left) removeLeftText(databaseName, key);
  announce(databaseName, { type: "cleared", documentId });
}

/** Adds the documents with updates `withLocalCopy` hasn't sent to `pending`, reading one record at a time, then calls `done`. */
function collectUnsent(updates: IDBObjectStore, documentId: string | null, pending: Set<string>, done: () => void): void {
  const request = documentId === null ? updates.openCursor() : updates.index(byDocument).openCursor(documentId);
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor || pending.size >= maxReportedDocuments) return done();
    const record = cursor.value as UpdateRecord;
    if (record.isSaved === false) {
      const id = String(record.documentId);
      pending.add(id.startsWith(unsavedTextPrefix) ? id.slice(unsavedTextPrefix.length) : id);
    }
    cursor.continue();
  };
}

export interface ReencryptLocalDataOptions {
  /** The key the copy is stored under now, or null if it is stored without encryption. */
  from: CryptoKey | null;
  /** The AES-GCM key to store it under. */
  to: CryptoKey;
  indexedDB?: IDBFactory;
  databaseName?: string;
  /** Web Locks, the same API the provider takes the document's lock from. Default `navigator.locks`. */
  locks?: LockManager | null;
  /** No record written is larger than this, unless one unsaved update already is. Default `defaultMaxRecordBytes`. */
  maxRecordBytes?: number;
}

/**
 * Turns encryption on for a document's local copy (`from: null`), or moves it to another key, keeping unsent edits.
 * The records and the new key check are swapped in one transaction, so a crash leaves the copy readable with `from`.
 * Throws `LocalStoreError`: "unreadable" when `from` is not the key the copy is stored under (nothing is changed),
 * "in-use" while a provider has the document open (or when Web Locks are missing, so that can't be known).
 * A provider that elects its leader without Web Locks is not seen: close those first.
 */
export async function reencryptLocalData(documentId: string, options: ReencryptLocalDataOptions): Promise<void> {
  const factory = options.indexedDB ?? (typeof indexedDB === "object" ? indexedDB : null);
  if (!factory) throw new LocalStoreError("unavailable", "IndexedDB is not available");
  const locks = options.locks === undefined ? (typeof navigator === "object" ? (navigator.locks ?? null) : null) : options.locks;
  if (!locks) throw new LocalStoreError("in-use", "Web Locks are needed to know that no provider has the document open");
  const databaseName = options.databaseName ?? defaultDatabaseName;
  const lockName = `molat-offline/${databaseName}/${documentId}`;
  const maxRecordBytes = options.maxRecordBytes ?? defaultMaxRecordBytes;
  let failure: unknown;
  let hasFailed = false;
  const result = await locks.request(lockName, { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    const db = await openDatabase(factory, databaseName);
    try {
      await LocalStore.reencrypt(documentId, db, options.from, options.to, maxRecordBytes);
    } catch (error) {
      failure = asStoreError(error);
      hasFailed = true;
    } finally {
      db.close();
    }
    return true;
  });
  if (!result) throw new LocalStoreError("in-use", "a provider has this document open");
  if (hasFailed) throw failure;
}

/** The channel every provider of a database listens on for clears and pending-change queries. */
export function clearChannelName(databaseName: string): string {
  return `molat-offline/${databaseName}`;
}

/** Messages on the database-wide channel. `documentId` null means every document. */
export type ClearMessage =
  | { type: "cleared"; documentId: string | null }
  | { type: "pending-query"; id: string; documentId: string | null }
  | { type: "pending-reply"; id: string; documentId: string; pendingChanges: number };

/** Asks every open provider in scope for its pending changes, and adds the documents that have some to `pending`. */
async function collectOpenTabsPending(
  databaseName: string,
  documentId: string | null,
  waitMs: number,
  pending: Set<string>,
): Promise<void> {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel(clearChannelName(databaseName));
  const id = crypto.randomUUID();
  channel.onmessage = (event: MessageEvent) => {
    const reply = event.data as Partial<Extract<ClearMessage, { type: "pending-reply" }>> | null;
    if (reply?.type !== "pending-reply" || reply.id !== id) return;
    if (typeof reply.pendingChanges !== "number" || !(reply.pendingChanges > 0)) return;
    // A reply naming no usable document still refuses, under the scope that was asked about.
    const name = typeof reply.documentId === "string" && reply.documentId.length <= 1024 ? reply.documentId : (documentId ?? "");
    if (pending.size < maxReportedDocuments) pending.add(name);
  };
  try {
    channel.postMessage({ type: "pending-query", id, documentId } satisfies ClearMessage);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  } finally {
    channel.close();
  }
}

function announce(databaseName: string, message: ClearMessage): void {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel(clearChannelName(databaseName));
  channel.postMessage(message);
  channel.close();
}

export function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(name, databaseVersion);
    } catch (error) {
      reject(new LocalStoreError("unavailable", "IndexedDB could not be opened", { cause: error }));
      return;
    }
    request.onupgradeneeded = (event) => upgrade(request.result, event.oldVersion);
    request.onsuccess = () => {
      const db = request.result;
      // Let a newer version of the app upgrade the database; this connection stops working.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(new LocalStoreError("unavailable", "IndexedDB could not be opened", { cause: request.error }));
    request.onblocked = () => {};
  });
}

/** Runs each schema step the database hasn't had yet. Steps only add, so running them on any older version is safe. */
function upgrade(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore(documentsStore, { keyPath: "documentId" });
    db.createObjectStore(updatesStore, { autoIncrement: true }).createIndex(byDocument, "documentId");
  }
}

/**
 * Runs `work` in one transaction and resolves when it commits, with whatever the function `work` returns
 * reads (requests only have results once the transaction is done). Rejects if it aborts.
 */
export function transact<T = void>(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => (() => T) | void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction | undefined;
    let read: (() => T) | void;
    try {
      tx = db.transaction(stores, mode);
      read = work(tx);
    } catch (error) {
      try {
        tx?.abort();
      } catch {
        // already finished
      }
      reject(error);
      return;
    }
    const transaction = tx;
    transaction.oncomplete = () => resolve(read ? read() : (undefined as T));
    transaction.onabort = () => reject(transaction.error ?? new DOMException("transaction aborted", "AbortError"));
  });
}

export function asStoreError(error: unknown): unknown {
  if (error instanceof LocalStoreError) return error;
  if (isQuotaError(error)) return new LocalStoreError("storage-full", "the browser's storage quota is used up", { cause: error });
  return error;
}

function isQuotaError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = (error as { name?: unknown }).name;
  if (name === "QuotaExceededError") return true;
  // Firefox reports a full disk as an unknown error with this result code in older versions.
  return name === "NS_ERROR_DOM_QUOTA_REACHED";
}

function emptyRecord(documentId: string, copyId = ""): DocumentRecord {
  return { documentId, copyId, keyCheck: null, editCount: 0, confirmedCount: 0, lastSyncedAt: null };
}

/** Progress from a stored record; anything malformed reads as none. */
function progressOf(record: DocumentRecord | undefined): SyncProgress {
  const { editCount, confirmedCount, lastSyncedAt } = record ?? emptyRecord("");
  if (!isCount(editCount) || !isCount(confirmedCount)) return { editCount: 0, confirmedCount: 0, lastSyncedAt: null };
  return { editCount, confirmedCount, lastSyncedAt: isCount(lastSyncedAt) ? lastSyncedAt : null };
}

/** The stored rate limit, or null if there is none or it is malformed. */
function rateLimitOf(record: DocumentRecord | undefined): RateLimit | null {
  const rateLimit = record?.rateLimit as Partial<RateLimit> | undefined;
  if (typeof rateLimit !== "object" || rateLimit === null) return null;
  const { until, strikes, at } = rateLimit;
  if (!isCount(until) || !isCount(strikes) || !isCount(at)) return null;
  return { until, strikes, at };
}

function uncountedOf(record: DocumentRecord | undefined): number {
  return isCount(record?.uncountedEdits) ? record.uncountedEdits : 0;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStoredBytes(value: unknown): value is StoredBytes {
  if (typeof value !== "object" || value === null) return false;
  const { iv, bytes } = value as Record<string, unknown>;
  return bytes instanceof Uint8Array && (iv === null || (iv instanceof Uint8Array && iv.byteLength === 12));
}
