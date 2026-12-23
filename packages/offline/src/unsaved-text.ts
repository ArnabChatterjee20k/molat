// Text a DocumentStore hasn't taken yet, kept until it does. It lies beside the local copies, so signing out clears both.
import * as Y from "yjs";
import {
  asStoreError,
  byDocument,
  clearChannelName,
  LocalStoreError,
  openDatabase,
  transact,
  unsavedTextId,
  updatesStore,
  type ClearMessage,
  type UpdateRecord,
} from "./local-store.ts";
import { leaveText, removeLeftText, textsLeft } from "./left-text.ts";
import { detectPlatform } from "./platform.ts";

export interface UnsavedText {
  readonly text: string;
  /** The draft the text belongs to after a conflict, or null. It is found under both documents. */
  readonly draftId: string | null;
}

export interface UnsavedTextStoreOptions {
  readonly databaseName: string;
  /** Whether the open document has edits that would be lost, so `clearLocalCopy` can refuse. */
  readonly hasUnsavedEdits: () => boolean;
  /** The database was deleted, by the browser or the app. What was kept is gone; the next `keep` makes a new one. */
  readonly onDatabaseLost?: () => void;
}

const field = "text";

// As a Yjs update, like everything else in that store, so the code that reads and clears it needs no second format.
function encode(text: string): Uint8Array {
  const ydoc = new Y.Doc();
  ydoc.getMap(field).set(field, text);
  const update = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return update;
}

function decode(bytes: Uint8Array): string | null {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, bytes);
    const text = ydoc.getMap(field).get(field);
    return typeof text === "string" ? text : null;
  } finally {
    ydoc.destroy();
  }
}

/**
 * The unsaved text of one open document. Every open document (each tab has its own) keeps its text in a record of
 * its own, and holds a Web Lock on it while it is open. So a text nobody holds was left by a page that is gone.
 */
export class UnsavedTextStore {
  /** False without Web Locks (a page not served over HTTPS): nobody could tell that this document is still open. */
  readonly canKeepWhileOpen: boolean;
  private readonly documentId: string;
  private readonly options: UnsavedTextStoreOptions;
  private db: IDBDatabase;
  /** Set once the database is lost: opens it again, for the next call that needs it. */
  private reopen: (() => Promise<void>) | null = null;
  private readonly locks = detectPlatform().locks;
  private readonly channel: BroadcastChannel | null;
  /** The time comes first, so the text kept longest is found first. */
  private key: IDBValidKey = `${Date.now()}-${[...crypto.getRandomValues(new Uint8Array(12))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  private release: Promise<(() => Promise<void>) | null> | null = null;
  private isWritten = false;
  private isStored = false;
  private isCleared = false;
  private isClosed = false;
  /** Counts `keep` and `drop`, so a `keep` that had to wait doesn't undo a later call. */
  private turn = 0;
  private writeCount = 0;

  private constructor(documentId: string, db: IDBDatabase, options: UnsavedTextStoreOptions) {
    this.documentId = documentId;
    this.options = options;
    this.db = this.watched(db);
    this.canKeepWhileOpen = this.locks !== null;
    const { BroadcastChannel } = detectPlatform();
    this.channel = BroadcastChannel && new BroadcastChannel(clearChannelName(options.databaseName));
    if (this.channel) this.channel.onmessage = (event: MessageEvent) => this.onMessage(event.data);
  }

  static async open(documentId: string, options: UnsavedTextStoreOptions): Promise<UnsavedTextStore> {
    const { indexedDB } = detectPlatform();
    if (!indexedDB) throw new LocalStoreError("unavailable", "IndexedDB is not available");
    const store = new UnsavedTextStore(documentId, await openDatabase(indexedDB, options.databaseName), options);
    // Before anything is written: a page can be hidden, and write, at any time.
    store.release = store.hold(store.key);
    await store.release;
    return store;
  }

  /** The text kept longest that no open document holds and `read` can use, or null. It belongs to this document from here on. */
  async takeOver<T>(read: (kept: UnsavedText) => T | null): Promise<T | null> {
    for (const key of await this.keysHere()) {
      const release = await this.hold(key);
      if (!release) continue;
      // Read once it is held: whoever held it before may have saved and dropped it.
      const taken = await this.storeLeft(key)
        .then(() => this.readKept(key, read))
        .catch(() => null);
      if (taken === null) {
        await release();
        continue;
      }
      await (await this.release)?.();
      this.key = key;
      this.release = Promise.resolve(release);
      this.isWritten = this.isStored = true;
      return taken;
    }
    return null;
  }

  /**
   * Replaces the text kept before. Resolves false when a later call took its place. `isPageLeaving` writes at once,
   * without checking first that the text wasn't cleared, and to localStorage too: a page that goes away gets no
   * answers any more, and its write to IndexedDB is often dropped.
   */
  async keep({ text, draftId }: UnsavedText, isPageLeaving = false): Promise<boolean> {
    const turn = ++this.turn;
    if (!isPageLeaving) {
      if (this.isStored && !this.isCleared && turn === this.turn) {
        const isThere = (await this.read<number>((tx) => tx.objectStore(updatesStore).count(this.key))) > 0;
        if (!isThere && turn === this.turn) this.isCleared = true;
      }
    }
    if (this.isCleared) throw new LocalStoreError("cleared", "the local copy was cleared");
    if (turn !== this.turn) return false;
    this.isWritten = true;
    const writeCount = ++this.writeCount;
    if (isPageLeaving) leaveText(this.options.databaseName, { key: this.key, documentId: this.documentId, draftId, text, writeCount });
    await this.put(this.key, this.documentId, { text, draftId }, writeCount);
    if (turn === this.turn) {
      this.isStored = true;
      removeLeftText(this.options.databaseName, this.key);
    }
    return true;
  }

  /** The backend has the text, or the user gave it up. */
  async drop(): Promise<void> {
    this.turn++;
    this.isStored = false;
    if (!this.isWritten) return;
    this.isWritten = false;
    removeLeftText(this.options.databaseName, this.key);
    await this.write((updates) => void updates.delete(this.key));
  }

  /** What is kept stays, for whoever opens the document next. */
  async close(): Promise<void> {
    this.turn++;
    this.channel?.close();
    this.isClosed = true;
    this.db.close();
    await (await this.release)?.();
  }

  private async keysHere(): Promise<IDBValidKey[]> {
    const id = unsavedTextId(this.documentId);
    const keys: IDBValidKey[] = [];
    await transact(this.db, [updatesStore], "readonly", (tx) => {
      // Every document's unsaved text, as a draft's lies under the document it came from.
      const request = tx.objectStore(updatesStore).index(byDocument).openCursor(IDBKeyRange.bound(unsavedTextId(""), unsavedTextId("\uffff")));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as UpdateRecord;
        if (record.documentId === id || record.draftId === this.documentId) keys.push(cursor.primaryKey);
        cursor.continue();
      };
    });
    for (const left of textsLeft(this.options.databaseName)) {
      if ((left.documentId === this.documentId || left.draftId === this.documentId) && !keys.includes(left.key)) keys.push(left.key);
    }
    return keys.sort((left, right) => indexedDB.cmp(left, right));
  }

  /** Moves what its page wrote while it went away over the record it had. */
  private async storeLeft(key: IDBValidKey): Promise<void> {
    const left = textsLeft(this.options.databaseName).find((each) => each.key === key);
    if (!left) return;
    const record = await this.read<UpdateRecord | undefined>((tx) => tx.objectStore(updatesStore).get(key));
    if ((record?.writeCount ?? 0) <= left.writeCount) await this.put(key, left.documentId, left, left.writeCount);
    removeLeftText(this.options.databaseName, key);
  }

  private put(key: IDBValidKey, documentId: string, { text, draftId }: UnsavedText, writeCount: number): Promise<void> {
    const record: UpdateRecord = { writeCount, documentId: unsavedTextId(documentId), iv: null, bytes: encode(text), isSaved: false, ...(draftId === null ? {} : { draftId }) };
    return this.write((updates) => void updates.put(record, key));
  }

  private async readKept<T>(key: IDBValidKey, read: (kept: UnsavedText) => T | null): Promise<T | null> {
    const record = await this.read<UpdateRecord | undefined>((tx) => tx.objectStore(updatesStore).get(key));
    const text = record && decode(record.bytes);
    this.writeCount = Math.max(this.writeCount, record?.writeCount ?? 0);
    return typeof text === "string" ? read({ text, draftId: record?.draftId ?? null }) : null;
  }

  /** The first call after the database is lost opens it again, and calls before it is open wait for the same one. */
  private watched(db: IDBDatabase): IDBDatabase {
    const onLost = (): void => {
      if (this.isClosed || this.db !== db || this.reopen) return;
      this.isWritten = this.isStored = false;
      let reopening: Promise<void> | null = null;
      this.reopen = () =>
        (reopening ??= openDatabase(indexedDB, this.options.databaseName).then(
          (again) => {
            this.db = this.watched(again);
            this.reopen = null;
            if (this.isClosed) again.close();
          },
          (error: unknown) => {
            reopening = null;
            throw error;
          },
        ));
      this.options.onDatabaseLost?.();
    };
    db.addEventListener("versionchange", onLost);
    db.addEventListener("close", onLost);
    return db;
  }

  private async read<T>(request: (tx: IDBTransaction) => IDBRequest): Promise<T> {
    if (this.reopen) await this.reopen();
    return transact(this.db, [updatesStore], "readonly", (tx) => {
      const asked = request(tx);
      return () => asked.result as T;
    });
  }

  /** Asks for everything before it returns, commit included, so the write also happens when the page is going away. */
  private async write(work: (updates: IDBObjectStore) => void): Promise<void> {
    try {
      if (this.reopen) await this.reopen();
      await transact(this.db, [updatesStore], "readwrite", (tx) => {
        work(tx.objectStore(updatesStore));
        tx.commit();
      });
    } catch (error) {
      throw asStoreError(error);
    }
  }

  /** Resolves with what lets go again, or null when another open document holds it. */
  private hold(key: IDBValidKey): Promise<(() => Promise<void>) | null> {
    const { locks } = this;
    if (!locks) return Promise.resolve(async () => {});
    return new Promise((resolve) => {
      const held: Promise<void> = locks
        .request(`molat-unsaved/${this.options.databaseName}/${String(key)}`, { ifAvailable: true }, (lock) => {
          if (!lock) return resolve(null);
          return new Promise<void>((letGo) => resolve(() => (letGo(), held)));
        })
        .then(
          () => {},
          () => resolve(null),
        );
    });
  }

  private onMessage(data: unknown): void {
    if (typeof data !== "object" || data === null) return;
    const { type, id, documentId } = data as Record<string, unknown>;
    if (documentId !== null && documentId !== this.documentId) return;
    if (type === "cleared") {
      this.isCleared = true;
      // Also what was written between the clearing and this message.
      this.drop().catch(() => {});
    }
    if (type === "pending-query" && typeof id === "string" && this.options.hasUnsavedEdits()) {
      this.channel?.postMessage({ type: "pending-reply", id, documentId: this.documentId, pendingChanges: 1 } satisfies ClearMessage);
    }
  }
}
