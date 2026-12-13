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

describe("stored data over the peer limits", () => {
  afterEach(() => vi.restoreAllMocks());

  function storeWithOverLimitSnapshot() {
    const snapshot = Y.encodeStateAsUpdate(documentWithOneOverLimitMark());
    expect(isSafePeerUpdate(snapshot, { maxBytes: Number.POSITIVE_INFINITY })).toBe(false);
    const store = createMemoryStore();
    store.documents.set("doc", { snapshot, snapshotVersion: 1, updates: [] });
    return { store, snapshot };
  }

  it("loads unchecked, so the room holds all its content, and warns an operator with the document id", async () => {
    const { store } = storeWithOverLimitSnapshot();
    const metrics = createMetrics();
    const events = await errorEvents(async () => {
      const room = await Room.load("doc", store, options, metrics);
      expect(room.doc.getText("t").toString()).toBe("a whole document of text");
      await room.close();
    });
    expect(events).toContainEqual(expect.objectContaining({ level: "warn", event: "stored-data.over-limits", documentId: "doc" }));
    expect(metrics.messagesRejected.get("unsafe-stored-update")).toBe(1);
  });

  it("a stored row that fails the check is loaded too, and the room keeps compacting", async () => {
    const old = documentWithOneOverLimitMark();
    const row = Y.encodeStateAsUpdate(old);
    const store = createMemoryStore();
    store.documents.set("doc", { snapshot: null, snapshotVersion: null, updates: [row] });
    await errorEvents(async () => {
      const room = await Room.load("doc", store, { flushIntervalMs: 0, compactAfterUpdates: 1 }, createMetrics());
      const alice = fakePeer();
      room.join(alice);
      const edit = new Y.Doc();
      Y.applyUpdate(edit, Y.encodeStateAsUpdate(room.doc));
      const before = Y.encodeStateVector(edit);
      edit.getText("t").insert(0, "x");
      room.receive(alice, syncMessage(Y.encodeStateAsUpdate(edit, before)));
      await room.flush();
      await room.close();
    });
    expect(store.snapshotsWritten).toBeGreaterThan(0);
    const reread = new Y.Doc();
    Y.applyUpdate(reread, store.documents.get("doc")!.snapshot!);
    expect(reread.getText("t").toString()).toBe("xa whole document of text");
  });

  it("a client that already holds the content reconnects with its offline edit and is not closed", async () => {
    const { store, snapshot } = storeWithOverLimitSnapshot();
    const client = new Y.Doc();
    Y.applyUpdate(client, snapshot);
    client.getText("t").insert(0, "offline ");
    await errorEvents(async () => {
      const room = await Room.load("doc", store, options, createMetrics());
      const alice = fakePeer();
      room.join(alice);
      room.receive(alice, syncMessage(Y.encodeStateAsUpdate(client, Y.encodeStateVector(room.doc)), true));
      expect(alice.closedWith).toBeNull();
      expect(room.doc.getText("t").toString()).toBe("offline a whole document of text");
      await room.close();
    });
  });

  it("a stored log with an update ahead of the one it builds on reloads to the full document, without a warning", async () => {
    const doc = new Y.Doc();
    const rows: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => rows.push(update));
    doc.getText("t").insert(0, "one ");
    doc.getText("t").insert(4, "two ");
    doc.getText("t").insert(8, "three");
    const store = createMemoryStore();
    store.documents.set("doc", { snapshot: null, snapshotVersion: null, updates: [rows[2]!, rows[0]!, rows[1]!] });
    const metrics = createMetrics();
    const events = await errorEvents(async () => {
      const room = await Room.load("doc", store, options, metrics);
      expect(room.doc.getText("t").toString()).toBe("one two three");
      expect(room.doc.store.pendingStructs).toBeNull();
      await room.close();
    });
    expect(events).not.toContainEqual(expect.objectContaining({ event: "stored-data.over-limits" }));
    expect(metrics.messagesRejected.get("unsafe-stored-update")).toBeUndefined();
  });

  it("a snapshot the store returns at compaction that fails the check is applied, with a warning", async () => {
    const memory = createMemoryStore();
    const otherWriter = Y.encodeStateAsUpdate(documentWithOneOverLimitMark());
    // Like the Postgres store, compaction folds in rows other writers saved; here one of them is over the limit.
    const store = { ...memory, compact: (documentId: string, state: Uint8Array, basedOn: number | null) => memory.compact(documentId, Y.mergeUpdates([state, otherWriter]), basedOn) };
    const room = await Room.load("doc", store, { flushIntervalMs: 0, compactAfterUpdates: 1 }, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    const events = await errorEvents(async () => {
      const doc = new Y.Doc();
      doc.getText("t").insert(0, "one ");
      room.receive(alice, syncMessage(Y.encodeStateAsUpdate(doc)));
      await room.flush();
      await room.close();
    });
    expect(room.doc.getText("t").toString()).toContain("a whole document of text");
    expect(events).toContainEqual(expect.objectContaining({ level: "warn", event: "stored-data.over-limits", documentId: "doc" }));
  });
});

describe("peer updates that depend on state the room lacks", () => {
  /** Three edits of one client, in order, each a separate update. */
  function threeEdits(textLength = 5): Uint8Array[] {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    const text = doc.getText("t");
    text.insert(0, "a".repeat(textLength));
    text.insert(textLength, "b".repeat(textLength));
    text.insert(2 * textLength, "c".repeat(textLength));
    return updates;
  }

  it.each([["an update message", false], ["sync step 2", true]])("%s that arrives before the update it builds on is held, and the document is whole once that arrives", async (_, step2) => {
    const [first, second, third] = threeEdits();
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(third!, step2));
    room.receive(alice, syncMessage(first!, step2));
    expect(room.doc.getText("t").toString()).toBe("aaaaa");
    room.receive(alice, syncMessage(second!, step2));
    expect(alice.closedWith).toBeNull();
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expect(room.doc.store.pendingStructs).toBeNull();
    await room.close();
  });

  it.each([["an update message", false], ["sync step 2", true]])("%s past the pending cap is refused with a retry-later code, and only that connection is closed", async (_, step2) => {
    const [first, second, third] = threeEdits(100);
    const metrics = createMetrics();
    // Room for one of these updates held back, not two.
    const room = await Room.load("doc", createMemoryStore(), { ...options, maxPendingBytes: third!.byteLength + 20 }, metrics);
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(third!, step2));
    expect(alice.closedWith).toBeNull();
    room.receive(bob, syncMessage(second!, step2));
    expect(bob.closedWith).toEqual({ code: 4510, reason: "update out of sync" });
    expect(alice.closedWith).toBeNull();
    expect(metrics.messagesRejected.get("unsafe-update")).toBe(1);
    // The refused update was not kept: the one held back still waits for the update it needs.
    room.receive(alice, syncMessage(first!, step2));
    expect(room.doc.getText("t").toString()).toBe("a".repeat(100));
    await room.close();
  });

  it("a client that holds pending structs of its own gets its other edits into the room (#388)", async () => {
    const [, second, third] = threeEdits();
    const client = new Y.Doc();
    Y.applyUpdate(client, second!);
    Y.applyUpdate(client, third!);
    expect(client.store.pendingStructs).not.toBeNull();
    const own = new Y.Doc();
    own.getText("u").insert(0, "mine");
    Y.applyUpdate(client, Y.encodeStateAsUpdate(own));
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(Y.encodeStateAsUpdate(client, Y.encodeStateVector(room.doc)), true));
    expect(alice.closedWith).toBeNull();
    expect(room.doc.getText("u").toString()).toBe("mine");
    await room.close();
  });

  it("an update that makes Yjs throw closes only that connection with a retry-later code; the room goes on", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    // A listener that throws once makes Y.applyUpdate throw, as Yjs does for an update it cannot handle.
    const fail = () => {
      room.doc.off("update", fail);
      throw new Error("boom");
    };
    room.doc.on("update", fail);
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "hi");
    room.receive(alice, syncMessage(Y.encodeStateAsUpdate(doc)));
    expect(alice.closedWith).toEqual({ code: 4510, reason: "update failed" });
    expect(bob.closedWith).toBeNull();
    expect(room.peerCount).toBe(1);
    const other = new Y.Doc();
    other.getText("u").insert(0, "ok");
    room.receive(bob, syncMessage(Y.encodeStateAsUpdate(other)));
    expect(bob.closedWith).toBeNull();
    expect(room.doc.getText("u").toString()).toBe("ok");
    await room.close();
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

describe("delete ranges for clocks that haven't arrived", () => {
  /** A v1 update with no structs and one delete range, written by hand. */
  function rangeOnly(client: number, clock: number, len: number): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0); // clients with structs
    encoding.writeVarUint(encoder, 1); // clients in the delete set
    encoding.writeVarUint(encoder, client);
    encoding.writeVarUint(encoder, 1); // ranges
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarUint(encoder, len);
    return encoding.toUint8Array(encoder);
  }

  it("a range reaching far past the clocks known closes that connection with 4510, and the room keeps nothing pending", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(rangeOnly(99, 0, 2 ** 50)));
    expect(alice.closedWith).toEqual({ code: 4510, reason: "update out of sync" });
    expect(room.doc.store.pendingDs).toBeNull();
    await room.close();
  });

  it("a range within the cap is held", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(rangeOnly(99, 0, 10)));
    expect(alice.closedWith).toBeNull();
    expect(room.doc.store.pendingDs).not.toBeNull();
    await room.close();
  });
});
