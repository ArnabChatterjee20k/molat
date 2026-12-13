// Updates that wait for state the room lacks are kept as rows of their own. They never reach the room's document
// through a snapshot or a reload without being checked again, and they never make the room do work in proportion to
// what is waiting (#127).
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { Access } from "../src/auth.ts";
import { createMetrics } from "../src/metrics.ts";
import { closeCode, messageType, Room, type Peer, type RoomOptions } from "../src/room.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { createMemoryStore } from "./collab-client.ts";

const options = { flushIntervalMs: 0, compactAfterUpdates: 1000 };
const compactEveryRow = { flushIntervalMs: 0, compactAfterUpdates: 1 };

function fakePeer(actor = "alice", access: Access = "edit") {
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

function syncMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

/** The updates one client writes by appending `text`, one per entry, to the text "t". */
function appends(texts: string[], client = 7): Uint8Array[] {
  const doc = new Y.Doc();
  doc.clientID = client;
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  for (const text of texts) doc.getText("t").insert(doc.getText("t").length, text);
  return updates;
}

function expectNothingPendingInYjs(room: Room): void {
  expect(room.doc.store.pendingStructs).toBeNull();
  expect(room.doc.store.pendingDs).toBeNull();
}

/** A v1 update with one struct of `client` at `clock` (a plain value in root map "far") and one delete range. */
function farStructWithRange(client: number, clock: number, range: { clock: number; len: number }): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, client);
  encoding.writeVarUint(encoder, clock);
  encoding.writeUint8(encoder, 8 | 32);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarString(encoder, "far");
  encoding.writeVarString(encoder, "k");
  encoding.writeVarUint(encoder, 1);
  encoding.writeAny(encoder, 1);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, client);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, range.clock);
  encoding.writeVarUint(encoder, range.len);
  return encoding.toUint8Array(encoder);
}

/**
 * Two updates, one per client, that wait on each other: client A's holds each array of a chain and client B's the
 * item inside the previous one. Neither can be applied alone, and together they put an array inside an array.
 */
function chainOfTwoUpdates(levels: number): [Uint8Array, Uint8Array] {
  const [a, b] = [1001, 1002];
  const doc = new Y.Doc();
  const written = new Map<number, Uint8Array[]>([[a, []], [b, []]]);
  doc.on("update", (update: Uint8Array) => written.get(doc.clientID)!.push(update));
  doc.clientID = a;
  let current = new Y.Array<unknown>();
  doc.getArray("x").insert(0, [current]);
  for (let i = 0; i < levels; i++) {
    doc.clientID = b;
    current.insert(0, [0]);
    doc.clientID = a;
    const next = new Y.Array<unknown>();
    current.insert(1, [next]);
    current = next;
  }
  return [Y.mergeUpdates(written.get(a)!), Y.mergeUpdates(written.get(b)!)];
}

async function reload(store: ReturnType<typeof createMemoryStore>, roomOptions: RoomOptions = options): Promise<Room> {
  return Room.load("doc", store, roomOptions, createMetrics());
}

describe("updates that wait, across a snapshot and a reload", () => {
  it("a snapshot written while an update waits does not hold it; after a reload it still waits, and completes when its missing part arrives", async () => {
    const [first, second, third] = appends(["aaaaa", "bbbbb", "ccccc"]);
    const store = createMemoryStore();
    const room = await reload(store, compactEveryRow);
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(third!));
    await room.flush();
    expect(store.snapshotsWritten).toBeGreaterThan(0);
    await room.close();

    const reloaded = await reload(store);
    expect(reloaded.doc.getText("t").toString()).toBe("");
    expectNothingPendingInYjs(reloaded);
    const bob = fakePeer("bob");
    reloaded.join(bob);
    reloaded.receive(bob, syncMessage(first!));
    reloaded.receive(bob, syncMessage(second!));
    expect(bob.closedWith).toBeNull();
    expect(reloaded.doc.getText("t").toString()).toBe("aaaaabbbbbccccc");
    expectNothingPendingInYjs(reloaded);
    await reloaded.close();
  });

  it("two waiting updates that would put an array inside an array are not folded into the snapshot, live or after a reload", async () => {
    const [byA, byB] = chainOfTwoUpdates(40);
    const store = createMemoryStore();
    const room = await reload(store, compactEveryRow);
    const alice = fakePeer();
    const bob = fakePeer("bob");
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(byA));
    room.receive(bob, syncMessage(byB));
    await room.flush();
    expect(alice.closedWith).toBeNull();
    expect(bob.closedWith).toBeNull();
    expect(room.doc.getArray("x").length).toBe(0);
    await room.close();

    const reloaded = await reload(store);
    expect(reloaded.doc.getArray("x").length).toBe(0);
    expectNothingPendingInYjs(reloaded);
    await reloaded.close();
  });

  it("a waiting delete range far ahead is not folded into the snapshot, so what its client writes after a reload is kept", async () => {
    const [first, second, third] = appends(["a", "b", "c"], 12);
    const store = createMemoryStore();
    const room = await reload(store, compactEveryRow);
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(first!));
    room.receive(alice, syncMessage(farStructWithRange(12, 2 ** 40, { clock: 1, len: 2 ** 40 - 1 })));
    await room.flush();
    expect(alice.closedWith).toBeNull();
    await room.close();

    const reloaded = await reload(store);
    expectNothingPendingInYjs(reloaded);
    const bob = fakePeer("bob");
    reloaded.join(bob);
    reloaded.receive(bob, syncMessage(second!));
    reloaded.receive(bob, syncMessage(third!));
    expect(reloaded.doc.getText("t").toString()).toBe("abc");
    expectNothingPendingInYjs(reloaded);
    await reloaded.close();
  });

  it("a waiting update that was refused when its neighbour arrived is not applied by a reload", async () => {
    const array = new Y.Array<unknown>();
    const doc = new Y.Doc();
    doc.clientID = 8;
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    doc.getArray("blocks").insert(0, [array]);
    array.insert(0, [1]);
    array.insert(1, [new Y.Map()]);
    const [outer, inner, nested] = updates;
    const store = createMemoryStore();
    const room = await reload(store);
    const alice = fakePeer();
    const bob = fakePeer("bob");
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(nested!));
    room.receive(bob, syncMessage(Y.mergeUpdates([outer!, inner!])));
    expect(alice.closedWith?.code).toBe(closeCode.malformedMessage);
    await room.flush();

    // Another server, or this one after a restart, loads what the store holds right now.
    const reloaded = await reload(store);
    expect(reloaded.doc.getArray("blocks").length).toBe(1);
    expect((reloaded.doc.getArray("blocks").get(0) as Y.Array<unknown>).length).toBe(1);
    expectNothingPendingInYjs(reloaded);
    await reloaded.close();
    await room.close();
  });

  it("a waiting update dropped for the document size limit is not applied by a reload", async () => {
    const [first, big] = appends(["a", "b".repeat(2000)]);
    const store = createMemoryStore();
    const room = await reload(store, { ...options, maxDocumentBytes: 1000 });
    const alice = fakePeer();
    const bob = fakePeer("bob");
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(big!));
    room.receive(bob, syncMessage(first!));
    expect(alice.closedWith?.code).toBe(closeCode.documentTooLarge);
    expect(room.doc.getText("t").toString()).toBe("a");
    await room.flush();

    const reloaded = await reload(store);
    expect(reloaded.doc.getText("t").toString()).toBe("a");
    await reloaded.close();
    await room.close();
  });
});

/** A store whose settling of waiting rows never lands, as if the process stopped just before it. */
function storeThatNeverSettles(store: ReturnType<typeof createMemoryStore>) {
  return { ...store, settleWaitingUpdates: async () => {} };
}

describe("waiting rows that were not settled before a reload", () => {
  it("a waiting update that was applied, and an edit stored after it, both survive a reload that finds the waiting row unsettled", async () => {
    // M is an item of client 1; W is two new blocks of client 2 that build on M; D is client 3's item after W's second block.
    const source = new Y.Doc();
    const x = source.getArray("x");
    const written = (client: number, write: () => void): Uint8Array => {
      source.clientID = client;
      const updates: Uint8Array[] = [];
      const collect = (update: Uint8Array) => updates.push(update);
      source.on("update", collect);
      write();
      source.off("update", collect);
      return Y.mergeUpdates(updates);
    };
    const m = written(1, () => x.insert(0, ["m"]));
    const w = written(2, () => {
      x.insert(1, [new Y.Map()]);
      x.insert(2, [new Y.Map()]);
    });
    const d = written(3, () => x.insert(3, ["d"]));
    const store = createMemoryStore();
    const room = await reload(storeThatNeverSettles(store) as ReturnType<typeof createMemoryStore>);
    const [alice, bob, carol] = [fakePeer("alice"), fakePeer("bob"), fakePeer("carol")];
    for (const peer of [alice, bob, carol]) room.join(peer);
    room.receive(alice, syncMessage(w));
    await room.flush();
    room.receive(bob, syncMessage(m));
    await room.flush();
    room.receive(carol, syncMessage(d));
    await room.flush();
    expect(x.length).toBe(4);
    expect(room.doc.getArray("x").length).toBe(4);

    // Another server loads the document before the waiting row was settled.
    const reloaded = await reload(store);
    expect(reloaded.doc.getArray("x").length).toBe(4);
    expectNothingPendingInYjs(reloaded);
    const dave = fakePeer("dave");
    reloaded.join(dave);
    const later = new Y.Doc();
    Y.applyUpdate(later, Y.encodeStateAsUpdate(reloaded.doc));
    later.clientID = 4;
    const laterUpdates: Uint8Array[] = [];
    later.on("update", (update: Uint8Array) => laterUpdates.push(update));
    later.getArray("x").insert(4, [new Y.Map()]);
    later.getArray("x").insert(5, [new Y.Map()]);
    reloaded.receive(dave, syncMessage(Y.mergeUpdates(laterUpdates)));
    expect(dave.closedWith).toBeNull();
    expect(reloaded.doc.getArray("x").length).toBe(6);
    await reloaded.close();
    await room.close();
  });

  it("a waiting row that would pass the document size limit is dropped on load, its row deleted, and the room opens", async () => {
    const [first, big] = appends(["a", "b".repeat(2000)]);
    const store = createMemoryStore();
    const room = await reload(storeThatNeverSettles(store) as ReturnType<typeof createMemoryStore>, { ...options, maxDocumentBytes: 1000 });
    const [alice, bob] = [fakePeer("alice"), fakePeer("bob")];
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(big!));
    room.receive(bob, syncMessage(first!));
    await room.flush();
    expect(room.doc.getText("t").toString()).toBe("a");

    const reloaded = await reload(store, { ...options, maxDocumentBytes: 1000 });
    expect(reloaded.doc.getText("t").toString()).toBe("a");
    await reloaded.flush();
    expect(store.documents.get("doc")?.waitingUpdates ?? []).toHaveLength(0);
    await reloaded.close();
    await room.close();
  });

  it("a row that throws every time it is applied is dropped, deleted and logged by the load that meets it, and the room opens without it", async () => {
    const [first, second] = appends(["a", "b"]);
    const store = createMemoryStore();
    store.documents.set("doc", { snapshot: first!, snapshotVersion: 1, updates: [], waitingUpdates: [{ id: "1", update: second!, after: 0 }] });
    // `afterTransactionCleanup` is emitted whatever the observers. Any document that holds "ab" throws when it is cleaned up.
    const prototype = Y.Doc.prototype as unknown as { emit(name: string, args: unknown[]): void };
    const original = prototype.emit;
    const spy = vi.spyOn(prototype, "emit").mockImplementation(function (this: Y.Doc, name: string, args: unknown[]) {
      if (name === "afterTransactionCleanup" && this.share.has("t") && this.getText("t").toString() === "ab") throw new Error("boom");
      return original.call(this, name, args);
    });
    const lines: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    let reloaded: Room;
    try {
      reloaded = await reload(store);
    } finally {
      spy.mockRestore();
      write.mockRestore();
    }
    expect(reloaded.doc.getText("t").toString()).toBe("a");
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ level: "warn", event: "stored-data.refused-waiting-row", documentId: "doc", rows: [{ id: "1", reason: "failed" }] }),
    );
    await reloaded.flush();
    const stored = store.documents.get("doc")!;
    expect(stored.waitingUpdates ?? []).toHaveLength(0);
    expect(stored.updates).toHaveLength(0);
    await reloaded.close();
  });

  it("an update that makes Yjs throw stops the room: every peer is closed with 4510, the row stays stored, and the next load has the whole document and takes further edits to peers and the store", async () => {
    const [first, second] = appends(["a", "b"]);
    const store = createMemoryStore();
    const room = await reload(store);
    let isBroken = 0;
    room.onBroken = () => (isBroken += 1);
    const [alice, bob] = [fakePeer("alice"), fakePeer("bob")];
    room.join(alice);
    room.join(bob);
    room.receive(alice, syncMessage(second!));
    await room.flush();
    // The first apply (bob's) goes through; the second, the queued update's, throws after its listeners ran.
    let applies = 0;
    const fail = () => {
      if (++applies === 2) throw new Error("boom");
    };
    room.doc.on("update", fail);
    room.receive(bob, syncMessage(first!));
    expect(isBroken).toBe(1);
    expect(alice.closedWith?.code).toBe(closeCode.outOfSync);
    expect(bob.closedWith?.code).toBe(closeCode.outOfSync);
    await room.close();
    // Nothing was written over the stored rows: the queued update is still there for the next load.
    expect(store.documents.get("doc")!.snapshot).toBeNull();

    const reloaded = await reload(store);
    expect(reloaded.doc.getText("t").toString()).toBe("ab");
    expectNothingPendingInYjs(reloaded);
    const [carol, dave] = [fakePeer("carol"), fakePeer("dave")];
    reloaded.join(carol);
    reloaded.join(dave);
    const before = dave.sent.length;
    const edit = new Y.Doc();
    Y.applyUpdate(edit, Y.encodeStateAsUpdate(reloaded.doc));
    edit.clientID = 99;
    const edits: Uint8Array[] = [];
    edit.on("update", (update: Uint8Array) => edits.push(update));
    edit.getText("t").insert(2, "c");
    reloaded.receive(carol, syncMessage(edits[0]!));
    expect(carol.closedWith).toBeNull();
    expect(dave.sent.length).toBeGreaterThan(before);
    expect(reloaded.doc.getText("t").toString()).toBe("abc");
    await reloaded.flush();
    const rows = (await store.load("doc")).updates;
    const replica = new Y.Doc();
    for (const row of rows) Y.applyUpdate(replica, row);
    expect(replica.getText("t").toString()).toContain("c");
    await reloaded.close();
  });

  it("a row whose write is still pending when the room stops is kept, not deleted by that write", async () => {
    const [first, second] = appends(["a", "b"]);
    const store = createMemoryStore();
    const room = await reload(store);
    const [alice, bob] = [fakePeer("alice"), fakePeer("bob")];
    room.join(alice);
    room.join(bob);
    // The row of the waiting update is queued for the store, and not written yet.
    room.receive(alice, syncMessage(second!));
    let applies = 0;
    room.doc.on("update", () => {
      if (++applies === 2) throw new Error("boom");
    });
    room.receive(bob, syncMessage(first!));
    expect(bob.closedWith?.code).toBe(closeCode.outOfSync);
    await room.close();
    expect(store.documents.get("doc")?.waitingUpdates ?? []).toHaveLength(1);
    const reloaded = await reload(store);
    expect(reloaded.doc.getText("t").toString()).toBe("ab");
    await reloaded.close();
  });

  it("a compaction queued behind a store write does not snapshot a room that stopped meanwhile", async () => {
    const [first, second] = appends(["a", "b"]);
    const store = createMemoryStore();
    const room = await reload(store);
    const [alice, bob] = [fakePeer("alice"), fakePeer("bob")];
    room.join(alice);
    room.join(bob);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const append = store.appendUpdate.bind(store);
    const appendSpy = vi.spyOn(store, "appendUpdate").mockImplementation(async (...args) => {
      await gate;
      return append(...args);
    });
    const compactSpy = vi.spyOn(store, "compact");
    room.receive(alice, syncMessage(first!));
    const flushing = room.flush();
    await vi.waitFor(() => expect(appendSpy).toHaveBeenCalled());
    const compacting = (room as unknown as { compact(): Promise<void> }).compact();
    room.doc.on("update", () => {
      throw new Error("boom");
    });
    room.receive(bob, syncMessage(second!));
    expect(bob.closedWith?.code).toBe(closeCode.outOfSync);
    release();
    await flushing.catch(() => {});
    await compacting;
    expect(compactSpy).not.toHaveBeenCalled();
    await room.close();
  });

  it("a connection that joins a room after it stopped is closed with 4510, and a restore of it is refused", async () => {
    const [first] = appends(["a"]);
    const room = await reload(createMemoryStore());
    const alice = fakePeer("alice");
    room.join(alice);
    room.doc.on("update", () => {
      throw new Error("boom");
    });
    room.receive(alice, syncMessage(first!));
    const late = fakePeer("late");
    room.join(late);
    expect(late.closedWith).toEqual({ code: closeCode.outOfSync, reason: "update failed" });
    expect(room.peerCount).toBe(0);
    await expect(room.restore(Y.encodeStateAsUpdate(new Y.Doc()))).rejects.toThrow();
    await room.close();
  });

  it("a store keeps a settled row where it was written", async () => {
    const store = createMemoryStore();
    const [a, b, c] = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
    await store.appendUpdate("doc", a);
    const id = (await store.appendUpdate("doc", b, { isWaiting: true })) as string;
    await store.appendUpdate("doc", c);
    const waitingAfter = (await store.load("doc")).waitingUpdates!;
    expect(waitingAfter.map((row) => row.after)).toEqual([1]);
    await store.settleWaitingUpdates("doc", { applied: [id], dropped: [] });
    expect((await store.load("doc")).updates).toEqual([a, b, c]);
  });
});

describe("what waiting updates cost", () => {
  it("a reverse-ordered chain of 255 waiting updates, then the one they all wait for, is applied within the time budget", async () => {
    const updates = appends(Array.from({ length: 256 }, () => "x"));
    async function run(): Promise<number> {
      const room = await reload(createMemoryStore());
      const peers = [0, 1, 2, 3].map((index) => fakePeer(`p${index}`));
      for (const peer of peers) room.join(peer);
      const start = performance.now();
      for (let i = 255; i >= 0; i--) room.receive(peers[i % 4]!, syncMessage(updates[i]!));
      const elapsed = performance.now() - start;
      expect(room.doc.getText("t").length).toBe(256);
      for (const peer of peers) expect(peer.closedWith).toBeNull();
      await room.close();
      return elapsed;
    }
    await run();
    expect(await run()).toBeLessThan(timeBudgetMs());
  });

  it("200 edits are applied within the time budget while 2 MiB of updates that can never be applied wait", async () => {
    const chunk = "y".repeat(500_000);
    const [, ...stuck] = appends(["a", chunk, chunk, chunk, chunk], 99);
    const edits = (() => {
      const doc = new Y.Doc();
      const written: Uint8Array[] = [];
      doc.on("update", (update: Uint8Array) => written.push(update));
      for (let i = 0; i < 201; i++) doc.getText("u").insert(i, "e");
      return written;
    })();
    const room = await reload(createMemoryStore());
    const holders = stuck.map((_, index) => fakePeer(`holder${index}`));
    for (const [index, holder] of holders.entries()) {
      room.join(holder);
      room.receive(holder, syncMessage(stuck[index]!));
      expect(holder.closedWith).toBeNull();
    }
    const editor = fakePeer("editor");
    room.join(editor);
    room.receive(editor, syncMessage(edits[0]!));
    const start = performance.now();
    for (const edit of edits.slice(1)) room.receive(editor, syncMessage(edit));
    const elapsed = performance.now() - start;
    expect(editor.closedWith).toBeNull();
    expect(room.doc.getText("u").length).toBe(201);
    expect(elapsed).toBeLessThan(timeBudgetMs());
    await room.close();
  });
});

describe("how much of the queue one connection may hold", () => {
  it("a connection past a quarter of the queue's updates is closed with 4510, and another connection can still queue", async () => {
    const updates = appends(Array.from({ length: 70 }, () => "x"));
    const room = await reload(createMemoryStore());
    const alice = fakePeer();
    const bob = fakePeer("bob");
    room.join(alice);
    room.join(bob);
    for (let i = 1; i <= 64; i++) room.receive(alice, syncMessage(updates[i]!));
    expect(alice.closedWith).toBeNull();
    room.receive(alice, syncMessage(updates[65]!));
    expect(alice.closedWith?.code).toBe(closeCode.outOfSync);
    room.receive(bob, syncMessage(updates[66]!));
    expect(bob.closedWith).toBeNull();
    room.receive(bob, syncMessage(updates[0]!));
    expect(room.doc.getText("t").length).toBe(65);
    await room.close();
  });

  it("a connection past a quarter of the queue's bytes is closed with 4510", async () => {
    const [, second, third] = appends(["a", "b".repeat(300_000), "c".repeat(300_000)]);
    const room = await reload(createMemoryStore());
    const alice = fakePeer();
    room.join(alice);
    room.receive(alice, syncMessage(second!));
    expect(alice.closedWith).toBeNull();
    room.receive(alice, syncMessage(third!));
    expect(alice.closedWith?.code).toBe(closeCode.outOfSync);
    await room.close();
  });
});
