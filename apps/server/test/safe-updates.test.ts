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

  it("stored waiting rows with an update ahead of the one it builds on reload to the full document, without a warning", async () => {
    const rows = threeEdits(4);
    const store = createMemoryStore();
    const waitingUpdates = [rows[2]!, rows[0]!, rows[1]!].map((update, index) => ({ id: String(index + 1), update, after: 0 }));
    store.documents.set("doc", { snapshot: null, snapshotVersion: null, updates: [], waitingUpdates });
    const metrics = createMetrics();
    const events = await errorEvents(async () => {
      const room = await Room.load("doc", store, options, metrics);
      expect(room.doc.getText("t").toString()).toBe("aaaabbbbcccc");
      expect(room.doc.store.pendingStructs).toBeNull();
      expect(room.doc.store.pendingDs).toBeNull();
      await room.close();
    });
    expect(events).not.toContainEqual(expect.objectContaining({ event: "stored-data.over-limits" }));
    expect(metrics.messagesRejected.get("unsafe-stored-update")).toBeUndefined();
  });

  it("stored waiting rows that end with an update still waiting reload with nothing pending in Yjs, and the update completes when its missing part arrives", async () => {
    const [first, second, third] = threeEdits();
    const store = createMemoryStore();
    store.documents.set("doc", { snapshot: null, snapshotVersion: null, updates: [], waitingUpdates: [{ id: "1", update: third!, after: 0 }, { id: "2", update: first!, after: 0 }] });
    const room = await Room.load("doc", store, options, createMetrics());
    expect(room.doc.getText("t").toString()).toBe("aaaaa");
    expect(room.doc.store.pendingStructs).toBeNull();
    expect(room.doc.store.pendingDs).toBeNull();
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(second!));
    expect(alice.closedWith).toBeNull();
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    await room.close();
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
  /** The updates one client writes by appending `text`, one per entry. */
  function appends(texts: string[], client = 7): Uint8Array[] {
    const doc = new Y.Doc();
    doc.clientID = client;
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    for (const text of texts) doc.getText("t").insert(doc.getText("t").length, text);
    return updates;
  }

  /** Nothing the room holds is kept inside Yjs's own pending store. */
  function expectNothingPendingInYjs(room: Room): void {
    expect(room.doc.store.pendingStructs).toBeNull();
    expect(room.doc.store.pendingDs).toBeNull();
  }

  it.each([["an update message", false], ["sync step 2", true]])("%s that arrives before the update it builds on is held outside Yjs, and the document is whole once that arrives", async (_, step2) => {
    const [first, second, third] = threeEdits();
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(third!, step2));
    expectNothingPendingInYjs(room);
    room.receive(alice, syncMessage(first!, step2));
    expect(room.doc.getText("t").toString()).toBe("aaaaa");
    expectNothingPendingInYjs(room);
    room.receive(alice, syncMessage(second!, step2));
    expect(alice.closedWith).toBeNull();
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("updates that arrive in reverse order are applied together once the first arrives", async () => {
    const updates = threeEdits();
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    for (const update of [...updates].reverse()) {
      room.receive(alice, syncMessage(update));
      expectNothingPendingInYjs(room);
    }
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expect(alice.closedWith).toBeNull();
    await room.close();
  });

  it("duplicate and out-of-order sends end with the same document, and nothing pending in Yjs", async () => {
    const [first, second, third] = threeEdits();
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    for (const update of [third!, first!, second!, first!, third!]) room.receive(alice, syncMessage(update));
    expect(alice.closedWith).toBeNull();
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("an update another connection sent completes what a connection that has left was waiting on", async () => {
    const [first, second, third] = threeEdits();
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(third!));
    room.leave(alice);
    room.receive(bob, syncMessage(first!));
    room.receive(bob, syncMessage(second!));
    expect(bob.closedWith).toBeNull();
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    await room.close();
  });

  it("the 257th waiting update is refused with 4510 and closes only its connection; the 256 held still complete", async () => {
    const updates = appends(Array.from({ length: 300 }, () => "x"));
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    // One connection may hold a quarter of the queue, so four of them fill it.
    const holders = [alice, ...[1, 2, 3].map((index) => fakePeer("edit", `holder${index}`))];
    for (const holder of holders.slice(1)) room.join(holder);
    for (let i = 1; i <= 256; i++) room.receive(holders[Math.floor((i - 1) / 64)]!, syncMessage(updates[i]!));
    for (const holder of holders) expect(holder.closedWith).toBeNull();
    room.receive(bob, syncMessage(updates[257]!));
    expect(bob.closedWith?.code).toBe(4510);
    expect(alice.closedWith).toBeNull();
    expect(metrics.messagesRejected.get("wait-queue-full")).toBe(1);
    expectNothingPendingInYjs(room);
    room.receive(alice, syncMessage(updates[0]!));
    expect(room.doc.getText("t").toString()).toBe("x".repeat(257));
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("an update that would take the waiting bytes past 2 MiB is refused with 4510 and closes only its connection", async () => {
    const [first, ...chunks] = appends(["a", ...["b", "c", "d", "e", "f"].map((letter) => letter.repeat(500_000))]);
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    const holders = [alice, ...[1, 2, 3].map((index) => fakePeer("edit", `holder${index}`))];
    for (const holder of holders) room.join(holder);
    room.join(bob);
    for (const [index, holder] of holders.entries()) room.receive(holder, syncMessage(chunks[index]!));
    for (const holder of holders) expect(holder.closedWith).toBeNull();
    room.receive(bob, syncMessage(chunks[4]!));
    expect(bob.closedWith?.code).toBe(4510);
    for (const holder of holders) expect(holder.closedWith).toBeNull();
    expect(metrics.messagesRejected.get("wait-queue-full")).toBe(1);
    room.receive(alice, syncMessage(first!));
    expect(room.doc.getText("t").length).toBe(2_000_001);
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("a waiting update that turns out to put a Y type inside another one is dropped, and its sender closed with 4400", async () => {
    const array = new Y.Array<unknown>();
    const doc = new Y.Doc();
    doc.clientID = 8;
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    doc.getArray("blocks").insert(0, [array]);
    array.insert(0, [1]);
    array.insert(1, [new Y.Map()]);
    const [outer, inner, nested] = updates;
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    // Placed by a neighbour that hasn't arrived, so it can only wait.
    room.receive(alice, syncMessage(nested!));
    expect(alice.closedWith).toBeNull();
    room.receive(bob, syncMessage(Y.mergeUpdates([outer!, inner!])));
    expect(bob.closedWith).toBeNull();
    expect(alice.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(room.doc.getArray("blocks").length).toBe(1);
    expect((room.doc.getArray("blocks").get(0) as Y.Array<unknown>).length).toBe(1);
    expectNothingPendingInYjs(room);
    await room.close();
  });

  /** A struct of a client the room hasn't heard of, at clock 5: it waits. */
  function missingStruct(): Uint8Array {
    const [, second] = appends(["a", "b"], 11);
    return second!;
  }

  /** `levels` Y.Arrays nested under root "x", each built by `insert(0, [0, inner])`. */
  function arrayChainUpdate(levels: number): Uint8Array {
    const doc = new Y.Doc();
    doc.clientID = 9;
    doc.transact(() => {
      let array = new Y.Array<unknown>();
      doc.getArray("x").insert(0, [array]);
      for (let i = 1; i < levels; i++) {
        const inner = new Y.Array<unknown>();
        array.insert(0, [0, inner]);
        array = inner;
      }
    });
    return Y.encodeStateAsUpdate(doc);
  }

  it("a deep chain of nested Y.Arrays next to another client's missing struct is refused and never applied, also while the room holds waiting updates", async () => {
    const [first, second, third] = threeEdits();
    const chain = Y.mergeUpdates([arrayChainUpdate(20_000), missingStruct()]);
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    // The room holds a waiting update first, so anything that relied on "nothing is waiting" would be on.
    room.receive(alice, syncMessage(third!));
    room.receive(bob, syncMessage(chain));
    expect(bob.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(alice.closedWith).toBeNull();
    expect(room.doc.getArray("x").length).toBe(0);
    expectNothingPendingInYjs(room);
    // What was waiting is untouched and still completes.
    room.receive(alice, syncMessage(first!));
    room.receive(alice, syncMessage(second!));
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expect(() => Y.encodeStateAsUpdate(room.doc)).not.toThrow();
    await room.close();
  });

  /** A v1 update with one struct of `client` at `clock` (a plain value in root map "far") and one delete range. */
  function farStructWithRange(client: number, clock: number, range: { clock: number; len: number }): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1); // clients with structs
    encoding.writeVarUint(encoder, 1); // structs of this client
    encoding.writeVarUint(encoder, client);
    encoding.writeVarUint(encoder, clock);
    encoding.writeUint8(encoder, 8 | 32); // ContentAny, with a parent key
    encoding.writeVarUint(encoder, 1); // the parent is a root name
    encoding.writeVarString(encoder, "far");
    encoding.writeVarString(encoder, "k");
    encoding.writeVarUint(encoder, 1); // one value
    encoding.writeAny(encoder, 1);
    encoding.writeVarUint(encoder, 1); // clients in the delete set
    encoding.writeVarUint(encoder, client);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint(encoder, range.clock);
    encoding.writeVarUint(encoder, range.len);
    return encoding.toUint8Array(encoder);
  }

  it("a struct at clock 2^40 with a delete range up to it waits, and never deletes what that client writes later", async () => {
    const writer = new Y.Doc();
    writer.clientID = 12;
    const updates: Uint8Array[] = [];
    writer.on("update", (update: Uint8Array) => updates.push(update));
    writer.getText("t").insert(0, "a");
    writer.getText("t").insert(1, "b");
    writer.getText("t").insert(2, "c");
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(updates[0]!));
    const hostile = farStructWithRange(12, 2 ** 40, { clock: 1, len: 2 ** 40 - 1 });
    expect(hostile.byteLength).toBeLessThan(64);
    room.receive(alice, syncMessage(hostile));
    expect(alice.closedWith).toBeNull();
    expectNothingPendingInYjs(room);
    room.receive(alice, syncMessage(updates[1]!));
    room.receive(alice, syncMessage(updates[2]!));
    expect(room.doc.getText("t").toString()).toBe("abc");
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("a delete range far past the clocks known waits like any other, and holds nothing in Yjs", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint(encoder, 99);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint(encoder, 0);
    encoding.writeVarUint(encoder, 2 ** 50);
    room.receive(alice, syncMessage(encoding.toUint8Array(encoder)));
    expect(alice.closedWith).toBeNull();
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("a client that holds pending structs of its own is not closed, and all its edits reach the room once the missing part has (#388)", async () => {
    const [first, second, third] = threeEdits();
    const client = new Y.Doc();
    Y.applyUpdate(client, second!);
    Y.applyUpdate(client, third!);
    expect(client.store.pendingStructs).not.toBeNull();
    const own = new Y.Doc();
    own.getText("u").insert(0, "mine");
    Y.applyUpdate(client, Y.encodeStateAsUpdate(own));
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer();
    const bob = fakePeer("edit", "bob");
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(Y.encodeStateAsUpdate(client, Y.encodeStateVector(room.doc)), true));
    expect(alice.closedWith).toBeNull();
    expectNothingPendingInYjs(room);
    room.receive(bob, syncMessage(first!));
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expect(room.doc.getText("u").toString()).toBe("mine");
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("keeps the room's own Yjs free of pending content through a compaction while an update waits, and completes it later", async () => {
    const [first, second, third] = threeEdits();
    const store = createMemoryStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 0, compactAfterUpdates: 1 }, createMetrics());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(third!));
    await room.flush();
    expect(store.snapshotsWritten).toBe(1);
    expectNothingPendingInYjs(room);
    room.receive(alice, syncMessage(first!));
    room.receive(alice, syncMessage(second!));
    expect(room.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expectNothingPendingInYjs(room);
    await room.close();
  });

  it("answers a read-only connection with 4403 before any safety check", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const viewer = fakePeer("read", "vera");
    room.join(viewer);
    room.receive(viewer, syncMessage(deepMarkUpdate()));
    expect(viewer.closedWith?.code).toBe(closeCode.readOnly);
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
