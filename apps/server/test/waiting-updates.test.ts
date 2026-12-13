// Updates that wait for state the room lacks are kept as rows of their own. They never reach the room's document
// through a snapshot or a reload without being checked again, and they never make the room do work in proportion to
// what is waiting (#127).
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { describe, expect, it } from "vitest";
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
