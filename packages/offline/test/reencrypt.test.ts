import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { OfflineProvider, reencryptLocalData } from "../src/index.ts";
import { LocalStore, LocalStoreError } from "../src/local-store.ts";

let databaseCount = 0;
const providers: OfflineProvider[] = [];
const restorers: (() => void)[] = [];

afterEach(async () => {
  for (const restore of restorers.splice(0)) restore();
  await Promise.all(providers.splice(0).map((provider) => provider.destroy()));
});

function newDatabaseName(): string {
  return `agent-reencrypt-${++databaseCount}`;
}

function generateKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** The Web Locks behaviour the provider and `reencryptLocalData` use: exclusive names, `ifAvailable`, queued requests. */
function fakeLocks(): LockManager {
  const held = new Set<string>();
  const waiting = new Map<string, (() => void)[]>();
  const run = async (name: string, callback: (lock: unknown) => unknown): Promise<unknown> => {
    held.add(name);
    try {
      return await callback({ name });
    } finally {
      const next = waiting.get(name)?.shift();
      if (next) next();
      else held.delete(name);
    }
  };
  const request = (name: string, options: unknown, callback: (lock: unknown) => unknown): Promise<unknown> => {
    if (!held.has(name)) return run(name, callback);
    if ((options as { ifAvailable?: boolean }).ifAvailable) return Promise.resolve(callback(null));
    return new Promise((resolve, reject) => {
      const queue = waiting.get(name) ?? [];
      waiting.set(name, queue);
      // The lock stays held from the releasing request straight into this one.
      queue.push(() => {
        void Promise.resolve(callback({ name })).then(resolve, reject).finally(() => {
          const next = waiting.get(name)?.shift();
          if (next) next();
          else held.delete(name);
        });
      });
    });
  };
  return { request, query: async () => ({ held: [], pending: [] }) } as unknown as LockManager;
}

function textUpdates(texts: string[]): Uint8Array[] {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  for (const text of texts) doc.getText("body").insert(doc.getText("body").length, text);
  return updates;
}

function textOf(updates: Uint8Array[]): string {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc.getText("body").toString();
}

async function write(databaseName: string, key: CryptoKey | null, texts: string[], savedCount = 0): Promise<void> {
  const store = await LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: key });
  const updates = textUpdates(texts);
  for (const [index, update] of updates.entries()) await store.appendRecord(update, index < savedCount);
  await store.saveProgress({ editCount: texts.length, confirmedCount: savedCount, lastSyncedAt: null });
  store.close();
}

async function read(databaseName: string, key: CryptoKey | null) {
  const store = await LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: key });
  const loaded = await store.load();
  const records = await store.loadRecords();
  store.close();
  return { ...loaded, records };
}

async function rawRecords(databaseName: string): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const records = await new Promise<unknown[]>((resolve, reject) => {
    const request = db.transaction("updates").objectStore("updates").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return records;
}

describe("reencryptLocalData", () => {
  it("turns encryption on for a copy written without it", async () => {
    const databaseName = newDatabaseName();
    const key = await generateKey();
    await write(databaseName, null, ["Hello", ", ", "world"]);
    await reencryptLocalData("doc", { from: null, to: key, indexedDB, databaseName, locks: fakeLocks() });

    const { updates } = await read(databaseName, key);
    expect(textOf(updates)).toBe("Hello, world");
    for (const record of (await rawRecords(databaseName)) as { iv: Uint8Array | null }[]) expect(record.iv).not.toBeNull();
    const unencrypted = await LocalStore.open("doc", { indexedDB, databaseName }).catch((error: unknown) => error);
    expect((unencrypted as LocalStoreError).code).toBe("unreadable");
  });

  it("moves a copy from one key to another", async () => {
    const databaseName = newDatabaseName();
    const [keyA, keyB] = [await generateKey(), await generateKey()];
    await write(databaseName, keyA, ["one ", "two ", "three"]);
    await reencryptLocalData("doc", { from: keyA, to: keyB, indexedDB, databaseName, locks: fakeLocks() });

    expect(textOf((await read(databaseName, keyB)).updates)).toBe("one two three");
    const withOld = await LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: keyA }).catch((error: unknown) => error);
    expect((withOld as LocalStoreError).code).toBe("unreadable");
  });

  it("refuses a wrong old key and changes nothing", async () => {
    const databaseName = newDatabaseName();
    const [keyA, keyB, wrong] = [await generateKey(), await generateKey(), await generateKey()];
    await write(databaseName, keyA, ["kept"]);
    const before = await rawRecords(databaseName);

    for (const from of [wrong, null]) {
      const failure = await reencryptLocalData("doc", { from, to: keyB, indexedDB, databaseName, locks: fakeLocks() }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LocalStoreError);
      expect((failure as LocalStoreError).code).toBe("unreadable");
    }
    expect(await rawRecords(databaseName)).toEqual(before);
    expect(textOf((await read(databaseName, keyA)).updates)).toBe("kept");
  });

  it("refuses a key given for a copy that is not encrypted, and changes nothing", async () => {
    const databaseName = newDatabaseName();
    const [keyA, keyB] = [await generateKey(), await generateKey()];
    await write(databaseName, null, ["plain"]);
    const failure = await reencryptLocalData("doc", { from: keyA, to: keyB, indexedDB, databaseName, locks: fakeLocks() }).catch((error: unknown) => error);
    expect((failure as LocalStoreError).code).toBe("unreadable");
    expect(textOf((await read(databaseName, null)).updates)).toBe("plain");
  });

  it("refuses while a provider has the document open, then works once it is closed", async () => {
    const databaseName = newDatabaseName();
    const key = await generateKey();
    const locks = fakeLocks();
    const provider = new OfflineProvider({ doc: new Y.Doc(), documentId: "doc", databaseName, platform: { locks, indexedDB } });
    providers.push(provider);
    await provider.whenLoaded;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider.isLeader).toBe(true);
    provider.doc.getText("body").insert(0, "typed");
    for (let tries = 0; (await rawRecords(databaseName)).length === 0; tries++) {
      if (tries > 100) throw new Error("the edit was not stored");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const failure = await reencryptLocalData("doc", { from: null, to: key, indexedDB, databaseName, locks }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalStoreError);
    expect((failure as LocalStoreError).code).toBe("in-use");

    providers.splice(providers.indexOf(provider), 1);
    await provider.destroy();
    await reencryptLocalData("doc", { from: null, to: key, indexedDB, databaseName, locks });
    expect(textOf((await read(databaseName, key)).updates)).toBe("typed");
  });

  it("stops a store that was left open under the old key, so no old-key record lands in the new copy", async () => {
    const databaseName = newDatabaseName();
    const [keyA, keyB] = [await generateKey(), await generateKey()];
    await write(databaseName, keyA, ["one ", "two"], 1);
    // An editor on withLocalCopy takes no Web Lock, so it is still open when the key changes.
    const stale = await LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: keyA });
    await reencryptLocalData("doc", { from: keyA, to: keyB, indexedDB, databaseName, locks: fakeLocks() });
    const before = await rawRecords(databaseName);

    const [late] = textUpdates([" late"]);
    await expect(stale.appendRecord(late!, false)).rejects.toMatchObject({ code: "cleared" });
    await expect(stale.markSaved([1])).rejects.toMatchObject({ code: "cleared" });
    stale.close();

    expect(await rawRecords(databaseName)).toEqual(before);
    expect(textOf((await read(databaseName, keyB)).updates)).toBe("one two");
  });

  it("refuses when Web Locks are missing", async () => {
    const databaseName = newDatabaseName();
    await write(databaseName, null, ["x"]);
    const failure = await reencryptLocalData("doc", { from: null, to: await generateKey(), indexedDB, databaseName, locks: null }).catch((error: unknown) => error);
    expect((failure as LocalStoreError).code).toBe("in-use");
  });

  it("leaves the old copy readable with the old key when the swap is cut off", async () => {
    const databaseName = newDatabaseName();
    const [keyA, keyB] = [await generateKey(), await generateKey()];
    await write(databaseName, keyA, ["a", "b", "c"], 3);
    const before = await rawRecords(databaseName);

    const prototype = globalThis.IDBObjectStore.prototype;
    const original = prototype.add;
    prototype.add = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["add"]>) {
      const request = original.apply(this, args);
      this.transaction.abort();
      return request;
    };
    restorers.push(() => {
      prototype.add = original;
    });
    await expect(reencryptLocalData("doc", { from: keyA, to: keyB, indexedDB, databaseName, locks: fakeLocks() })).rejects.toBeTruthy();
    restorers.pop()?.();

    expect(await rawRecords(databaseName)).toEqual(before);
    expect(textOf((await read(databaseName, keyA)).updates)).toBe("abc");
    const withNew = await LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: keyB }).catch((error: unknown) => error);
    expect((withNew as LocalStoreError).code).toBe("unreadable");
  });

  it("keeps unsent edits unsent, and the counts", async () => {
    const databaseName = newDatabaseName();
    const key = await generateKey();
    await write(databaseName, null, ["saved1 ", "saved2 ", "pending1 ", "pending2"], 2);
    await reencryptLocalData("doc", { from: null, to: key, indexedDB, databaseName, locks: fakeLocks() });

    const { updates, progress, records } = await read(databaseName, key);
    expect(textOf(updates)).toBe("saved1 saved2 pending1 pending2");
    expect(progress).toMatchObject({ editCount: 4, confirmedCount: 2 });
    const pending = records.filter((record) => !record.isSaved);
    expect(pending).toHaveLength(2);
    expect(textOf(pending.map((record) => record.bytes))).not.toContain("saved");
    expect(records.filter((record) => record.isSaved)).toHaveLength(1);
  });

  it("writes records under the limit for a large document", async () => {
    const databaseName = newDatabaseName();
    const key = await generateKey();
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    // Many small structs from separate inserts, saved and merged into one big update.
    for (let index = 0; index < 400; index++) doc.getText("body").insert(0, `line ${index} ${"x".repeat(100)}\n`);
    const whole = Y.mergeUpdates(updates);
    const maxRecordBytes = 8 * 1024;
    expect(whole.byteLength).toBeGreaterThan(maxRecordBytes * 3);
    const store = await LocalStore.open("doc", { indexedDB, databaseName });
    await store.appendRecord(whole, true);
    store.close();

    await reencryptLocalData("doc", { from: null, to: key, indexedDB, databaseName, locks: fakeLocks(), maxRecordBytes });
    const { records } = await read(databaseName, key);
    expect(records.length).toBeGreaterThan(3);
    for (const record of records) expect(record.bytes.byteLength).toBeLessThanOrEqual(maxRecordBytes);
    expect(textOf(records.map((record) => record.bytes))).toBe(doc.getText("body").toString());
  });
});
