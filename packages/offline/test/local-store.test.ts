import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { clearLocalCopy, defaultMaxRecordBytes, LocalStore, LocalStoreError } from "../src/local-store.ts";

let databaseCount = 0;
const restorers: (() => void)[] = [];

afterEach(() => {
  for (const restore of restorers.splice(0)) restore();
});

function newDatabaseName(): string {
  return `agent-offline-store-${++databaseCount}`;
}

/** Edits a fresh Y.Doc and returns the update for each edit. */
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

/** Replaces a method on the fake IDBObjectStore prototype until the test ends. */
function patchObjectStore<K extends "add" | "put" | "delete">(
  method: K,
  replacement: (original: IDBObjectStore[K], store: IDBObjectStore, args: unknown[]) => IDBRequest,
): void {
  const prototype = globalThis.IDBObjectStore.prototype;
  const original = prototype[method];
  (prototype as unknown as Record<string, unknown>)[method] = function (this: IDBObjectStore, ...args: unknown[]) {
    return replacement(original, this, args);
  };
  restorers.push(() => {
    (prototype as unknown as Record<string, unknown>)[method] = original;
  });
}

async function generateKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

describe("LocalStore", () => {
  it("loads what was appended, across reopening", async () => {
    const databaseName = newDatabaseName();
    const store = await LocalStore.open("doc-a", { indexedDB, databaseName });
    for (const update of textUpdates(["Hello", ", ", "world"])) await store.append(update);
    store.close();

    const reopened = await LocalStore.open("doc-a", { indexedDB, databaseName });
    const { updates, progress } = await reopened.load();
    expect(textOf(updates)).toBe("Hello, world");
    expect(updates).toHaveLength(3);
    expect(progress).toEqual({ editCount: 0, confirmedCount: 0, lastSyncedAt: null });
    reopened.close();
  });

  it("keeps documents apart", async () => {
    const databaseName = newDatabaseName();
    const a = await LocalStore.open("doc-a", { indexedDB, databaseName });
    const b = await LocalStore.open("doc-b", { indexedDB, databaseName });
    await a.append(textUpdates(["A"])[0]!);
    await b.append(textUpdates(["B"])[0]!);
    expect(textOf((await a.load()).updates)).toBe("A");
    expect(textOf((await b.load()).updates)).toBe("B");
    a.close();
    b.close();
  });

  it("compacts every record into one snapshot with the same content", async () => {
    const store = await LocalStore.open("doc", { indexedDB, databaseName: newDatabaseName() });
    for (const update of textUpdates(["a", "b", "c", "d"])) await store.append(update);
    await store.compact();
    expect(await store.recordCount()).toBe(1);
    expect(textOf((await store.load()).updates)).toBe("abcd");
    store.close();
  });

  it("keeps updates appended while a compaction was running", async () => {
    const store = await LocalStore.open("doc", { indexedDB, databaseName: newDatabaseName() });
    const [first, second, third] = textUpdates(["1", "2", "3"]);
    await store.append(first!);
    await store.append(second!);
    const compaction = store.compact();
    await store.append(third!);
    await compaction;
    expect(textOf((await store.load()).updates)).toBe("123");
    store.close();
  });

  it("loses nothing when the process dies in the middle of the compaction write", async () => {
    const databaseName = newDatabaseName();
    const store = await LocalStore.open("doc", { indexedDB, databaseName });
    const originals = textUpdates(["one ", "two ", "three"]);
    for (const update of originals) await store.append(update);
    // The old records are deleted and the snapshot added, then the process dies before the transaction commits.
    patchObjectStore("add", (original, objectStore, args) => {
      const request = (original as (...a: unknown[]) => IDBRequest).apply(objectStore, args);
      objectStore.transaction.abort();
      return request;
    });
    await expect(store.compact()).rejects.toBeTruthy();
    store.close();
    restorers.pop()?.();

    const reopened = await LocalStore.open("doc", { indexedDB, databaseName });
    const { updates } = await reopened.load();
    expect(textOf(updates)).toBe("one two three");
    // Exactly the records from before the compaction: no half-written snapshot.
    expect(updates).toEqual(originals);
    reopened.close();
  });

  it("loses nothing when the database goes away between reading and writing a compaction", async () => {
    const databaseName = newDatabaseName();
    const store = await LocalStore.open("doc", { indexedDB, databaseName });
    for (const update of textUpdates(["x", "y"])) await store.append(update);
    const compaction = store.compact();
    store.close(); // the tab is closed while the snapshot is being merged
    await expect(compaction).rejects.toBeTruthy();

    const reopened = await LocalStore.open("doc", { indexedDB, databaseName });
    expect(textOf((await reopened.load()).updates)).toBe("xy");
    reopened.close();
  });

  it("reports a full quota as a storage-full error", async () => {
    const store = await LocalStore.open("doc", { indexedDB, databaseName: newDatabaseName() });
    patchObjectStore("add", () => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    const failure = await store.append(textUpdates(["x"])[0]!).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalStoreError);
    expect((failure as LocalStoreError).code).toBe("storage-full");
    store.close();
  });

  it("keeps a snapshot written by one tab when another tab's older compaction commits after it", async () => {
    const databaseName = newDatabaseName();
    const tabA = await LocalStore.open("doc", { indexedDB, databaseName });
    const tabB = await LocalStore.open("doc", { indexedDB, databaseName });
    const [first, second] = textUpdates(["1", "2"]);
    await tabA.append(first!);
    await tabA.append(second!);
    // Tab B stores its whole state (quota recovery) while tab A compacts what it read.
    const extra = textUpdates(["only in tab B's memory"])[0]!;
    const recovery = tabB.compact(extra);
    const compaction = tabA.compact();
    await Promise.all([recovery, compaction]);
    const { updates } = await tabA.load();
    expect(textOf(updates)).toContain("only in tab B's memory");
    tabA.close();
    tabB.close();
  });

  it("refuses to write a local copy that was cleared while open", async () => {
    const databaseName = newDatabaseName();
    const store = await LocalStore.open("doc", { indexedDB, databaseName });
    await store.append(textUpdates(["before"])[0]!);
    await clearLocalCopy({ documentId: "doc" }, { indexedDB, databaseName });
    await expect(store.append(textUpdates(["after"])[0]!)).rejects.toMatchObject({ code: "cleared" });
    await expect(store.saveProgress({ editCount: 1, confirmedCount: 0, lastSyncedAt: null })).rejects.toMatchObject({
      code: "cleared",
    });
    expect((await store.load()).updates).toHaveLength(0);
    store.close();
  });

  it("compacts into records no larger than the record limit, without losing anything", async () => {
    const databaseName = newDatabaseName();
    const maxRecordBytes = 2_000;
    const store = await LocalStore.open("doc", { indexedDB, databaseName, maxRecordBytes });
    const texts = Array.from({ length: 300 }, (_, i) => `edit ${i} `);
    for (const update of textUpdates(texts)) await store.append(update);
    await store.compact();
    const raw = await readAllRecords(databaseName);
    expect(raw.length).toBeGreaterThan(1);
    const { updates } = await store.load();
    for (const update of updates) expect(update.byteLength).toBeLessThanOrEqual(maxRecordBytes);
    expect(textOf(updates)).toBe(texts.join(""));
    store.close();
  });

  it("keeps a record already over the limit as it is during compaction, and everything after it", async () => {
    const databaseName = newDatabaseName();
    const maxRecordBytes = 1_000;
    const store = await LocalStore.open("doc", { indexedDB, databaseName, maxRecordBytes });
    const before = Array.from({ length: 100 }, (_, i) => `a${i} `);
    const large = "x".repeat(5_000);
    const after = Array.from({ length: 100 }, (_, i) => `b${i} `);
    const texts = [...before, large, ...after];
    const updates = textUpdates(texts);
    const largeUpdate = updates[before.length]!;
    expect(largeUpdate.byteLength).toBeGreaterThan(maxRecordBytes);
    for (const update of updates) await store.append(update);
    await store.compact();
    const loaded = (await store.load()).updates;
    expect(loaded.length).toBeLessThan(updates.length);
    const oversized = loaded.filter((update) => update.byteLength > maxRecordBytes);
    expect(oversized).toEqual([largeUpdate]);
    expect(textOf(loaded)).toBe(texts.join(""));
    store.close();
  });

  it("keeps the default record limit equal to the backend's default update limit", async () => {
    const { defaultMaxUpdateBytes } = await import("@molat/backend");
    expect(defaultMaxRecordBytes).toBe(defaultMaxUpdateBytes);
  });

  it("saves sync progress", async () => {
    const databaseName = newDatabaseName();
    const store = await LocalStore.open("doc", { indexedDB, databaseName });
    await store.saveProgress({ editCount: 5, confirmedCount: 3, lastSyncedAt: 1234 });
    store.close();
    const reopened = await LocalStore.open("doc", { indexedDB, databaseName });
    expect((await reopened.load()).progress).toEqual({ editCount: 5, confirmedCount: 3, lastSyncedAt: 1234 });
    reopened.close();
  });

  it("keeps another leader's unconfirmed edits pending when two leaders save over each other", async () => {
    const databaseName = newDatabaseName();
    // Two tabs lead at once for a moment (the heartbeat fallback); both loaded the same counts.
    const first = await LocalStore.open("doc", { indexedDB, databaseName });
    const second = await LocalStore.open("doc", { indexedDB, databaseName });
    await first.load();
    await second.load();
    await first.saveProgress({ editCount: 5, confirmedCount: 0, lastSyncedAt: null });
    // The second has confirmed all of its own 3 edits; its save must not store "nothing pending".
    const folded = await second.saveProgress({ editCount: 3, confirmedCount: 3, lastSyncedAt: 1 });
    expect(folded).toBe(5);
    const { progress } = await second.readProgress();
    expect(progress.editCount - progress.confirmedCount).toBe(5);
    // Once it is the only writer again, nothing more is added.
    expect(await second.saveProgress({ editCount: 8, confirmedCount: 8, lastSyncedAt: 2 })).toBe(0);
    first.close();
    second.close();
  });

  it("keeps the pending count linear when two leaders keep saving over each other", async () => {
    const databaseName = newDatabaseName();
    const first = await LocalStore.open("doc", { indexedDB, databaseName });
    const second = await LocalStore.open("doc", { indexedDB, databaseName });
    const reader = await LocalStore.open("doc", { indexedDB, databaseName });
    await first.load();
    await second.load();
    // Each leader adds the folded count to its own, as the provider does, and makes one edit per round.
    const leaders = [
      { store: first, editCount: 0 },
      { store: second, editCount: 0 },
    ];
    let realEdits = 0;
    for (let round = 0; round < 40; round++) {
      const leader = leaders[round % 2]!;
      leader.editCount += 1;
      realEdits += 1;
      leader.editCount += await leader.store.saveProgress({ editCount: leader.editCount, confirmedCount: 0, lastSyncedAt: null });
      const { progress } = await reader.readProgress();
      const pending = progress.editCount - progress.confirmedCount;
      // Counting some edits twice is the safe side; compounding is not.
      expect(pending).toBeGreaterThanOrEqual(realEdits);
      expect(pending).toBeLessThanOrEqual(realEdits * 2);
    }
    first.close();
    second.close();
    reader.close();
  });

  describe("encryption", () => {
    it("round-trips through AES-GCM and never stores the plaintext", async () => {
      const databaseName = newDatabaseName();
      const key = await generateKey();
      const store = await LocalStore.open("secret-doc", { indexedDB, databaseName, encryptionKey: key });
      for (const update of textUpdates(["top secret plan"])) await store.append(update);
      await store.compact();
      store.close();

      const raw = await readAllRecords(databaseName);
      expect(raw.length).toBeGreaterThan(0);
      for (const record of raw) expect(Buffer.from(record.bytes).includes("secret")).toBe(false);

      const reopened = await LocalStore.open("secret-doc", { indexedDB, databaseName, encryptionKey: key });
      expect(textOf((await reopened.load()).updates)).toBe("top secret plan");
      reopened.close();
    });

    it("refuses a wrong key, a missing key, and plaintext data when a key is given, leaving the data intact", async () => {
      const databaseName = newDatabaseName();
      const key = await generateKey();
      const store = await LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: key });
      await store.append(textUpdates(["kept"])[0]!);
      store.close();

      const wrongKey = LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: await generateKey() });
      await expect(wrongKey).rejects.toMatchObject({ code: "unreadable" });
      await expect(LocalStore.open("doc", { indexedDB, databaseName })).rejects.toMatchObject({ code: "unreadable" });

      const plain = await LocalStore.open("plain-doc", { indexedDB, databaseName });
      await plain.append(textUpdates(["plain"])[0]!);
      plain.close();
      await expect(LocalStore.open("plain-doc", { indexedDB, databaseName, encryptionKey: key })).rejects.toMatchObject({
        code: "unreadable",
      });

      const rightKey = await LocalStore.open("doc", { indexedDB, databaseName, encryptionKey: key });
      expect(textOf((await rightKey.load()).updates)).toBe("kept");
      rightKey.close();
    });

    it("does not decrypt a record moved to another document", async () => {
      const databaseName = newDatabaseName();
      const key = await generateKey();
      const a = await LocalStore.open("doc-a", { indexedDB, databaseName, encryptionKey: key });
      await a.append(textUpdates(["from a"])[0]!);
      a.close();
      const b = await LocalStore.open("doc-b", { indexedDB, databaseName, encryptionKey: key });
      b.close();
      await relabelRecords(databaseName, "doc-a", "doc-b");
      const reopened = await LocalStore.open("doc-b", { indexedDB, databaseName, encryptionKey: key });
      await expect(reopened.load()).rejects.toMatchObject({ code: "unreadable" });
      reopened.close();
    });
  });

  it("clears one document or all of them", async () => {
    const databaseName = newDatabaseName();
    for (const id of ["a", "b", "c"]) {
      const store = await LocalStore.open(id, { indexedDB, databaseName });
      await store.append(textUpdates([id])[0]!);
      await store.saveProgress({ editCount: 1, confirmedCount: 0, lastSyncedAt: null });
      store.close();
    }
    // Each saved progress says one edit is unconfirmed, so clearing needs force.
    await expect(clearLocalCopy({ documentId: "a" }, { indexedDB, databaseName })).rejects.toMatchObject({ code: "pending-changes" });
    await clearLocalCopy({ documentId: "a" }, { indexedDB, databaseName, force: true });
    const after = async (id: string) => {
      const store = await LocalStore.open(id, { indexedDB, databaseName });
      const loaded = await store.load();
      store.close();
      return loaded;
    };
    expect((await after("a")).updates).toHaveLength(0);
    expect((await after("a")).progress.editCount).toBe(0);
    expect(textOf((await after("b")).updates)).toBe("b");
    await clearLocalCopy("all", { indexedDB, databaseName, force: true });
    expect((await after("b")).updates).toHaveLength(0);
    expect((await after("c")).updates).toHaveLength(0);
  });
});

function openRaw(databaseName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readAllRecords(databaseName: string): Promise<{ bytes: Uint8Array }[]> {
  const db = await openRaw(databaseName);
  const records = await new Promise<{ bytes: Uint8Array }[]>((resolve) => {
    const request = db.transaction("updates").objectStore("updates").getAll();
    request.onsuccess = () => resolve(request.result as { bytes: Uint8Array }[]);
  });
  db.close();
  return records;
}

async function relabelRecords(databaseName: string, from: string, to: string): Promise<void> {
  const db = await openRaw(databaseName);
  await new Promise<void>((resolve) => {
    const tx = db.transaction("updates", "readwrite");
    const cursor = tx.objectStore("updates").openCursor();
    cursor.onsuccess = () => {
      const current = cursor.result;
      if (!current) return;
      const value = current.value as { documentId: string };
      if (value.documentId === from) current.update({ ...value, documentId: to });
      current.continue();
    };
    tx.oncomplete = () => resolve();
  });
  db.close();
}
