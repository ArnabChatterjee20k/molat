// Text a DocumentStore didn't take, kept until it does. It lies beside the local copies, so signing out clears both.
import * as Y from "yjs";
import { LocalStore, LocalStoreError } from "./local-store.ts";

export interface UnsavedTextPlace {
  readonly documentId: string;
  readonly databaseName: string;
}

export interface UnsavedText {
  readonly key: IDBValidKey;
  readonly text: string;
}

const field = "text";

async function inStore<T>({ documentId, databaseName }: UnsavedTextPlace, work: (store: LocalStore) => Promise<T>): Promise<T> {
  if (typeof indexedDB !== "object") throw new LocalStoreError("unavailable", "IndexedDB is not available");
  // Not the id a realtime copy of the same document has.
  const store = await LocalStore.open(`unsaved:${documentId}`, { indexedDB, databaseName });
  try {
    return await work(store);
  } finally {
    store.close();
  }
}

/** Keeps `text`, in the place of the one under `replaces`. Two tabs that each keep one don't overwrite each other's. */
export function keepUnsavedText(place: UnsavedTextPlace, text: string, replaces: IDBValidKey | null): Promise<IDBValidKey> {
  // As a Yjs update, like everything else in that store, so the code that reads and clears it needs no second format.
  const ydoc = new Y.Doc();
  ydoc.getMap(field).set(field, text);
  const update = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return inStore(place, async (store) => (await store.replaceRecord(replaces, update))!);
}

/** The text kept longest, or null. */
export function readUnsavedText(place: UnsavedTextPlace): Promise<UnsavedText | null> {
  return inStore(place, async (store) => {
    const record = (await store.loadRecords())[0];
    if (!record) return null;
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, record.bytes);
    const text = ydoc.getMap(field).get(field);
    ydoc.destroy();
    return typeof text === "string" ? { key: record.key, text } : null;
  });
}

export async function dropUnsavedText(place: UnsavedTextPlace, key: IDBValidKey): Promise<void> {
  await inStore(place, (store) => store.replaceRecord(key, null));
}
