// Updates whose JSON nests deeper than Yjs can encode again are refused at intake, so one client
// can't leave the room's document unencodable for everyone else (#127).
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { isSafePeerUpdate } from "@molat/sync";
import type { Access } from "../src/auth.ts";
import { createMetrics } from "../src/metrics.ts";
import { closeCode, messageType, Room, type Peer } from "../src/room.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { createMemoryStore } from "./collab-client.ts";

const options = { flushIntervalMs: 0, compactAfterUpdates: 1000 };
const placeholder = "@@deep@@";
const depth = 10_000;

function fakePeer(access: Access = "edit", actor = "alice") {
  const peer = {
    authorization: { actor, access },
    sent: [] as Uint8Array[],
    closedWith: null as { code: number; reason: string } | null,
    send(message: Uint8Array) {
      peer.sent.push(message);
    },
    close(code: number, reason: string) {
      peer.closedWith = { code, reason };
    },
  } satisfies Peer & Record<string, unknown>;
  return peer;
}

function syncMessage(update: Uint8Array, step2 = false): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  if (step2) {
    encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
    encoding.writeVarUint8Array(encoder, update);
  } else syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

function varUint(n: number): number[] {
  const bytes: number[] = [];
  for (; n >= 128; n = Math.floor(n / 128)) bytes.push((n % 128) | 128);
  bytes.push(n);
  return bytes;
}

/** An update formatting text with a mark value nested `depth` levels deep (Yjs writes it as a JSON var-string). */
function deepMarkUpdate(): Uint8Array {
  const doc = new Y.Doc();
  const text = doc.getText("t");
  text.insert(0, "hello");
  const value = { a: placeholder };
  text.format(0, 5, { comment: value });
  const update = Y.encodeStateAsUpdate(doc);
  const json = JSON.stringify(value);
  const needle = Buffer.from([...varUint(Buffer.byteLength(json)), ...Buffer.from(json)]);
  const at = Buffer.from(update).indexOf(needle);
  if (at < 0) throw new Error("placeholder not found");
  const deep = Buffer.from(json.replace(JSON.stringify(placeholder), '{"a":'.repeat(depth) + "1" + "}".repeat(depth)));
  return new Uint8Array([...update.subarray(0, at), ...varUint(deep.length), ...deep, ...update.subarray(at + needle.length)]);
}

describe("updates Yjs could not encode again", () => {
  it.each([["an update message", false], ["sync step 2", true]])("%s with a 10,000-deep mark value is refused; the room still encodes for others", async (_, step2) => {
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    bob.sent.length = 0;
    room.receive(alice, syncMessage(deepMarkUpdate(), step2));
    // Nothing of it was applied, so the room's document can still be encoded.
    expect(() => Y.encodeStateAsUpdate(room.doc)).not.toThrow();
    expect(room.doc.getText("t").length).toBe(0);
    expect(alice.closedWith).toEqual({ code: closeCode.malformedMessage, reason: "unsafe-update" });
    expect(metrics.messagesRejected.get("unsafe-update")).toBe(1);
    expect(bob.sent).toEqual([]);
    // A new client still gets the document.
    const carol = fakePeer("edit", "carol");
    room.join(carol);
    room.receive(carol, syncMessage(Y.encodeStateAsUpdate(new Y.Doc()), true));
    expect(carol.closedWith).toBeNull();
    await room.close();
  });

  it("an ordinary edit still goes through", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "hi", { comment: { id: "c1" } });
    room.receive(alice, syncMessage(Y.encodeStateAsUpdate(doc)));
    expect(alice.closedWith).toBeNull();
    expect(room.doc.getText("t").toString()).toBe("hi");
    await room.close();
  });

  it("a stored update or snapshot that fails the check is skipped when the room loads, and counted", async () => {
    const store = createMemoryStore();
    const good = new Y.Doc();
    good.getText("t").insert(0, "kept");
    store.documents.set("doc", { snapshot: deepMarkUpdate(), snapshotVersion: 1, updates: [Y.encodeStateAsUpdate(good), deepMarkUpdate()] });
    const metrics = createMetrics();
    const room = await Room.load("doc", store, options, metrics);
    expect(room.doc.getText("t").toString()).toBe("kept");
    expect(metrics.messagesRejected.get("unsafe-stored-update")).toBe(2);
    expect(() => Y.encodeStateAsUpdate(room.doc)).not.toThrow();
    await room.close();
  });
});

/** A whole document of text with one mark value nested 70 levels deep: Yjs encodes it fine, but it is past `jsonLimits`. */
function documentWithOneOverLimitMark(): Y.Doc {
  const doc = new Y.Doc();
  const text = doc.getText("t");
  text.insert(0, "a whole document of text");
  let value: unknown = 1;
  for (let i = 0; i < 70; i++) value = { a: value };
  text.format(0, 1, { comment: value });
  return doc;
}

/** The error events written to stderr while `run` runs. */
async function errorEvents(run: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = [];
  const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    await run();
  } finally {
    write.mockRestore();
  }
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("stored data that fails the check is never lost", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a snapshot of real text plus one over-limit mark survives load and close; later rows are kept", async () => {
    const old = documentWithOneOverLimitMark();
    const snapshot = Y.encodeStateAsUpdate(old);
    expect(isSafePeerUpdate(snapshot, { maxBytes: Number.POSITIVE_INFINITY })).toBe(false);
    const later = new Y.Doc();
    Y.applyUpdate(later, snapshot);
    const before = Y.encodeStateVector(later);
    later.getText("t").insert(0, "x");
    const row = Y.encodeStateAsUpdate(later, before);
    const store = createMemoryStore();
    store.documents.set("doc", { snapshot, snapshotVersion: 1, updates: [row] });
    const metrics = createMetrics();
    const events = await errorEvents(async () => {
      const room = await Room.load("doc", store, options, metrics);
      expect(metrics.messagesRejected.get("unsafe-stored-update")).toBe(1);
      await room.close();
    });
    // Nothing was compacted over what the room could not load: the stored snapshot and row are untouched.
    expect(store.snapshotsWritten).toBe(0);
    const stored = store.documents.get("doc")!;
    expect(stored.snapshot).toBe(snapshot);
    expect(stored.updates).toContain(row);
    const reread = new Y.Doc();
    Y.applyUpdate(reread, stored.snapshot!);
    for (const update of stored.updates) Y.applyUpdate(reread, update);
    expect(reread.getText("t").toString()).toBe("xa whole document of text");
    // An operator can find the document to repair it.
    expect(events).toContainEqual(expect.objectContaining({ level: "error", event: "stored-update.skipped", documentId: "doc" }));
  });

  it("a snapshot the store returns at compaction that fails the check is not applied, and the room stops compacting", async () => {
    const memory = createMemoryStore();
    const otherWriter = Y.encodeStateAsUpdate(documentWithOneOverLimitMark());
    // Like the Postgres store, compaction folds in rows other writers saved; here one of them is over the limit.
    const store = { ...memory, compact: (documentId: string, state: Uint8Array, basedOn: number | null) => memory.compact(documentId, Y.mergeUpdates([state, otherWriter]), basedOn) };
    const metrics = createMetrics();
    const room = await Room.load("doc", store, { flushIntervalMs: 0, compactAfterUpdates: 1 }, metrics);
    const alice = fakePeer();
    room.join(alice);
    const edit = (text: string) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc));
      const before = Y.encodeStateVector(doc);
      doc.getText("t").insert(0, text);
      room.receive(alice, syncMessage(Y.encodeStateAsUpdate(doc, before)));
    };
    const events = await errorEvents(async () => {
      edit("one ");
      await room.flush();
      expect(memory.snapshotsWritten).toBe(1);
      expect(metrics.messagesRejected.get("unsafe-stored-update")).toBe(1);
      expect(room.doc.getText("t").toString()).toBe("one ");
      // The store's snapshot holds content the room doesn't, so the room must not write another over it.
      edit("two ");
      await room.flush();
      await room.close();
    });
    expect(memory.snapshotsWritten).toBe(1);
    const stored = memory.documents.get("doc")!;
    const reread = new Y.Doc();
    Y.applyUpdate(reread, stored.snapshot!);
    for (const update of stored.updates) Y.applyUpdate(reread, update);
    // Where the other writer's text lands among the room's edits depends on Yjs client ids, so check each part.
    for (const part of ["one ", "two ", "a whole document of text"]) expect(reread.getText("t").toString()).toContain(part);
    expect(events).toContainEqual(expect.objectContaining({ level: "error", event: "stored-update.skipped", documentId: "doc" }));
  });
});

describe("the cost of the check", () => {
  it("an 8 MiB update of attrs objects at the value limit is checked within budget", () => {
    const doc = new Y.Doc();
    const blocks = doc.getMap("blocks");
    const many = Array.from({ length: 9_000 }, (_, i) => i * 1_000);
    for (let i = 0; Y.encodeStateAsUpdate(doc).byteLength < 8 * 1024 * 1024; i++) {
      doc.transact(() => {
        for (let j = 0; j < 50; j++) blocks.set(`b${i}-${j}`, { level: 2, many });
      });
    }
    const update = Y.encodeStateAsUpdate(doc);
    expect(update.byteLength).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    const check = { doc: new Y.Doc(), maxBytes: Number.POSITIVE_INFINITY };
    isSafePeerUpdate(update, check);
    const start = performance.now();
    expect(isSafePeerUpdate(update, check)).toBe(true);
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });
});
