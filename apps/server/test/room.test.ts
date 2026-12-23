import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { Access } from "../src/auth.ts";
import { createMetrics } from "../src/metrics.ts";
import { closeCode, messageType, Room, type Peer } from "../src/room.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMemoryStore, waitFor } from "./collab-client.ts";

const options = { flushIntervalMs: 0, compactAfterUpdates: 1000, encodeIntervalMs: 0 };

/** Lets sync requests waiting for the room's next encode be answered. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Runs `attempt` three times, each on its own fresh room, and returns the fastest outcome by `elapsed`. */
async function fastestOfThree<T extends { elapsed: number }>(attempt: () => Promise<T>): Promise<T> {
  let fastest = await attempt();
  for (let run = 1; run < 3; run++) {
    const next = await attempt();
    if (next.elapsed < fastest.elapsed) fastest = next;
  }
  return fastest;
}

/** Applies every sync message a peer received from index `from` on: a step 2 and the updates sent after it. */
function applyReplies(peer: { sent: Uint8Array[] }, from: number, doc: Y.Doc): void {
  for (const message of peer.sent.slice(from)) {
    const decoder = decoding.createDecoder(message);
    if (decoding.readVarUint(decoder) !== messageType.sync) continue;
    syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), doc, null);
  }
}

function fakePeer(access: Access, actor = "alice") {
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

function updateMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

function stepOneMessage(): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeSyncStep1(encoder, new Y.Doc());
  return encoding.toUint8Array(encoder);
}

/** The sync types (and saved counts) of the messages a peer received after its first `skip`. */
function received(peer: { sent: Uint8Array[] }, skip = 0): string[] {
  return peer.sent.slice(skip).map((message) => {
    const decoder = decoding.createDecoder(message);
    const type = decoding.readVarUint(decoder);
    if (type === messageType.saved) return `saved ${decoding.readVarUint(decoder)}`;
    if (type === messageType.sync) return `sync ${decoding.readVarUint(decoder)}`;
    return `type ${type}`;
  });
}

/** A store whose appends wait for the test to settle them, one at a time, in order. */
function gatedStore() {
  const durable = createMemoryStore();
  const writes: { update: Uint8Array; settle: (isStored: boolean) => void }[] = [];
  const store = {
    ...durable,
    appendUpdate: (documentId: string, update: Uint8Array) =>
      new Promise<void>((resolve, reject) => {
        writes.push({
          update,
          settle: (isStored) => {
            if (!isStored) return reject(new Error("write failed"));
            void durable.appendUpdate(documentId, update).then(resolve);
          },
        });
      }),
  };
  return { store, durable, writes };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function textEdit(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("body").insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function presenceMessage(clientId: number, state: object, clock = 1): Uint8Array {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, 1);
  encoding.writeVarUint(update, clientId);
  encoding.writeVarUint(update, clock);
  encoding.writeVarString(update, JSON.stringify(state));
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.awareness);
  encoding.writeVarUint8Array(encoder, encoding.toUint8Array(update));
  return encoding.toUint8Array(encoder);
}

function presenceEntries(entries: readonly { id: number; clock: number; state: object | null }[]): Uint8Array {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, entries.length);
  for (const { id, clock, state } of entries) {
    encoding.writeVarUint(update, id);
    encoding.writeVarUint(update, clock);
    encoding.writeVarString(update, JSON.stringify(state));
  }
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.awareness);
  encoding.writeVarUint8Array(encoder, encoding.toUint8Array(update));
  return encoding.toUint8Array(encoder);
}

describe("Room", () => {
  it("applies an editor's update, relays it to the other peers and persists it", async () => {
    const store = createMemoryStore();
    const room = await Room.load("doc", store, options, createMetrics());
    const editor = fakePeer("edit");
    const viewer = fakePeer("read", "bob");
    room.join(editor);
    room.join(viewer);
    const sentBefore = editor.sent.length;

    room.receive(editor, updateMessage(textEdit("hello")));

    expect(room.doc.getText("body").toString()).toBe("hello");
    expect(viewer.sent.length).toBe(2);
    expect(editor.sent.length).toBe(sentBefore);
    await room.flush();
    expect(store.documents.get("doc")?.updates).toHaveLength(1);
  });

  it("holds an editor's sync replies until its updates are stored, in order, and answers a reader at once", async () => {
    const { store, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000 }, createMetrics());
    const editor = Object.assign(fakePeer("edit"), { wantsSavedCount: true });
    const reader = fakePeer("read", "bob");
    room.join(editor);
    room.join(reader);
    const joined = editor.sent.length;
    room.receive(editor, updateMessage(textEdit("a")));
    room.receive(editor, stepOneMessage());
    room.receive(editor, stepOneMessage());
    room.receive(reader, stepOneMessage());
    // The reader's request waits only for the room's next encode.
    await waitFor(() => received(reader).filter((type) => type === "sync 1").length === 1);
    expect(received(editor, joined)).toEqual([]);
    await tick();
    expect(writes).toHaveLength(1);
    writes[0]!.settle(true);
    await waitFor(() => received(editor, joined).filter((type) => type === "sync 1").length === 2 && received(editor, joined).includes("saved 1"));
    // The first request was replaced by the second: an empty step 2 for it, then the reply, whose step 2 comes last.
    expect(received(editor, joined).filter((type) => type !== "saved 1").at(-1)).toBe("sync 1");
  });

  it("doesn't count an update as saved when a later batch is stored before the failed earlier one", async () => {
    const { store, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000 }, createMetrics());
    const first = Object.assign(fakePeer("edit", "alice"), { wantsSavedCount: true });
    const second = Object.assign(fakePeer("edit", "carol"), { wantsSavedCount: true });
    room.join(first);
    room.join(second);
    const [firstJoined, secondJoined] = [first.sent.length, second.sent.length];
    room.receive(first, updateMessage(textEdit("first")));
    room.receive(first, stepOneMessage());
    await tick();
    expect(writes).toHaveLength(1);
    // While the first batch is being written, the second editor's update makes a second batch, queued behind it.
    room.receive(second, updateMessage(textEdit("second")));
    room.receive(second, stepOneMessage());
    await tick();
    writes[0]!.settle(false);
    await waitFor(() => writes.length === 2);
    writes[1]!.settle(true);
    await tick();
    await tick();
    // The second batch is stored, but the first isn't: nothing up to the first is saved, so neither is answered.
    expect(received(first, firstJoined).filter((type) => type !== "sync 2")).toEqual([]);
    expect(received(second, secondJoined).filter((type) => type !== "sync 2")).toEqual([]);
    // The retry of the first batch stores it, and both are answered.
    void room.flush().catch(() => {});
    await waitFor(() => writes.length === 3);
    writes[2]!.settle(true);
    await waitFor(() => [received(first, firstJoined), received(second, secondJoined)].every((types) => types.includes("saved 1") && types.includes("sync 1")));
    expect(received(first, firstJoined)).toContain("sync 1");
    expect(received(second, secondJoined)).toContain("sync 1");
  });

  it("refuses an edit that would grow the document past its size limit, but still takes deletions", async () => {
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), { ...options, maxDocumentBytes: 2048 }, metrics);
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    const sendLocal = (change: () => void, peer = editor) => {
      const before = Y.encodeStateVector(local);
      change();
      room.receive(peer, updateMessage(Y.encodeStateAsUpdate(local, before)));
    };
    sendLocal(() => local.getText("body").insert(0, "x".repeat(1500)));
    expect(editor.closedWith).toBeNull();

    sendLocal(() => local.getText("body").insert(0, "y".repeat(1000)));
    expect(editor.closedWith?.code).toBe(closeCode.documentTooLarge);
    expect(room.doc.getText("body").length).toBe(1500);
    expect(metrics.limitsHit.get("document-size")).toBe(1);

    // Deletions add no content, so they're taken even at the limit; an in-sync step 2 is taken too.
    const other = fakePeer("edit", "bob");
    room.join(other);
    const trimmed = new Y.Doc();
    Y.applyUpdate(trimmed, Y.encodeStateAsUpdate(room.doc));
    const before = Y.encodeStateVector(trimmed);
    trimmed.getText("body").delete(0, 1000);
    room.receive(other, updateMessage(Y.encodeStateAsUpdate(trimmed, before)));
    room.receive(other, updateMessage(Y.encodeStateAsUpdate(trimmed, Y.encodeStateVector(room.doc))));
    expect(other.closedWith).toBeNull();
    expect(room.doc.getText("body").length).toBe(500);
  });

  it("near the size limit, counts only an edit's new content, not the delete set its step 2 repeats", async () => {
    // Every other character deleted: the delete set alone is tens of KB.
    const source = new Y.Doc();
    const body = source.getText("body");
    body.insert(0, "ab".repeat(20_000));
    source.transact(() => {
      for (let index = 20_000 - 1; index >= 0; index--) body.delete(index * 2 + 1, 1);
    });
    const state = Y.encodeStateAsUpdate(source);
    const store = { ...createMemoryStore(), load: async () => ({ snapshot: state, snapshotVersion: 1, updates: [] }) };
    const room = await Room.load("doc", store, { ...options, maxDocumentBytes: state.byteLength + 500 }, createMetrics());

    // A reconnecting editor with one small offline edit: its step 2 is that edit plus the whole delete set.
    const local = new Y.Doc();
    Y.applyUpdate(local, state);
    local.getText("body").insert(0, "hello");
    const stepTwo = Y.encodeStateAsUpdate(local, Y.encodeStateVector(room.doc));
    expect(stepTwo.byteLength).toBeGreaterThan(10_000);
    const editor = fakePeer("edit");
    room.join(editor);
    room.receive(editor, updateMessage(stepTwo));
    expect(editor.closedWith).toBeNull();
    expect(room.doc.getText("body").toString().startsWith("hello")).toBe(true);

    // New content that really is too big is still refused.
    const big = new Y.Doc();
    big.getText("t").insert(0, "x".repeat(1000));
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(big)));
    expect(editor.closedWith?.code).toBe(closeCode.documentTooLarge);
  });

  it("refuses a delete-only update that would split items past the size limit, and takes whole-item deletions", async () => {
    // One 20,000-character run is a single struct; deleting every other character would split it 20,000 times.
    const source = new Y.Doc();
    source.getText("body").insert(0, "x".repeat(20_000));
    const state = Y.encodeStateAsUpdate(source);
    const store = { ...createMemoryStore(), load: async () => ({ snapshot: state, snapshotVersion: 1, updates: [] }) };
    const room = await Room.load("doc", store, { ...options, maxDocumentBytes: 40_000 }, createMetrics());

    const local = new Y.Doc();
    Y.applyUpdate(local, state);
    let before = Y.encodeStateVector(local);
    local.transact(() => {
      for (let index = 10_000 - 1; index >= 0; index--) local.getText("body").delete(index * 2, 1);
    });
    const editor = fakePeer("edit");
    room.join(editor);
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    expect(editor.closedWith?.code).toBe(closeCode.documentTooLarge);
    expect(room.doc.getText("body").length).toBe(20_000);
    expect(Y.encodeStateAsUpdate(room.doc).byteLength).toBeLessThanOrEqual(40_000);

    // Deleting the whole run splits nothing, so it's taken even at the limit.
    const trimmed = new Y.Doc();
    Y.applyUpdate(trimmed, state);
    before = Y.encodeStateVector(trimmed);
    trimmed.getText("body").delete(0, 20_000);
    const other = fakePeer("edit", "bob");
    room.join(other);
    room.receive(other, updateMessage(Y.encodeStateAsUpdate(trimmed, before)));
    expect(other.closedWith).toBeNull();
    expect(room.doc.getText("body").length).toBe(0);
  });

  it("keeps its tracked document size an upper bound of the real size through inserts and splitting deletions", async () => {
    const room = await Room.load("doc", createMemoryStore(), { ...options, maxDocumentBytes: 64 * 1024 * 1024 }, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % below;
    };
    for (let step = 0; step < 300; step++) {
      const before = Y.encodeStateVector(local);
      const text = local.getText("body");
      local.transact(() => {
        if (text.length < 50 || random(3) > 0) text.insert(random(text.length + 1), "abcdefghij".slice(0, 1 + random(10)));
        else for (let i = 0; i < 5 && text.length > 2; i++) text.delete(random(text.length - 1), 1);
      });
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
      expect(room.documentSizeBound).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(room.doc).byteLength);
    }
    expect(editor.closedWith).toBeNull();
  });

  it("measures again before refusing, so deletions just made don't cause a false 4413", async () => {
    const source = new Y.Doc();
    source.getText("body").insert(0, "a".repeat(1000));
    const state = Y.encodeStateAsUpdate(source);
    const store = { ...createMemoryStore(), load: async () => ({ snapshot: state, snapshotVersion: 1, updates: [] }) };
    const room = await Room.load("doc", store, { ...options, maxDocumentBytes: state.byteLength + 300 }, createMetrics());
    const send = (actor: string, change: (doc: Y.Doc) => void) => {
      const local = new Y.Doc();
      Y.applyUpdate(local, Y.encodeStateAsUpdate(room.doc));
      const before = Y.encodeStateVector(local);
      change(local);
      const peer = fakePeer("edit", actor);
      room.join(peer);
      room.receive(peer, updateMessage(Y.encodeStateAsUpdate(local, before)));
      return peer;
    };
    expect(send("ann", (doc) => doc.getText("body").insert(1000, "b")).closedWith).toBeNull();
    // Too big: refused after a measure, which starts the once-a-second throttle.
    expect(send("ben", (doc) => doc.getText("body").insert(0, "c".repeat(600))).closedWith?.code).toBe(closeCode.documentTooLarge);
    // Deleting the 1,000-character run frees room; the same 600 characters now fit.
    expect(send("cat", (doc) => doc.getText("body").delete(0, 1000)).closedWith).toBeNull();
    expect(send("dan", (doc) => doc.getText("body").insert(0, "c".repeat(600))).closedWith).toBeNull();
    expect(room.doc.getText("body").toString()).toBe("c".repeat(600) + "b");
  });

  it("doesn't let one connection force a full measure per message by inserting and deleting near the limit", async () => {
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), { ...options, maxDocumentBytes: 4000 }, metrics);
    const editor = fakePeer("edit", "mallory");
    room.join(editor);
    const local = new Y.Doc();
    for (let cycle = 0; cycle < 50 && editor.closedWith === null; cycle++) {
      let before = Y.encodeStateVector(local);
      local.getText("body").insert(0, "x".repeat(1500));
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
      before = Y.encodeStateVector(local);
      local.getText("body").delete(0, 1500);
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    }
    expect(metrics.documentMeasures).toBeLessThanOrEqual(3);
  });

  it("answers sync step 1 from a cache until the document changes, and charges computed replies to the peer", async () => {
    const metrics = createMetrics();
    const source = new Y.Doc();
    source.getText("body").insert(0, "hello world");
    const state = Y.encodeStateAsUpdate(source);
    const store = { ...createMemoryStore(), load: async () => ({ snapshot: state, snapshotVersion: 1, updates: [] }) };
    const room = await Room.load("doc", store, options, metrics);
    let computations = 0;
    const charged: number[] = [];
    const viewer = Object.assign(fakePeer("read", "bob"), {
      takeSyncComputation: () => ++computations <= 1,
      takeReplyBytes: (bytes: number) => (charged.push(bytes), true),
    });
    room.join(viewer);
    const stepOne = (stateVector: Uint8Array) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
      encoding.writeVarUint8Array(encoder, stateVector);
      return encoding.toUint8Array(encoder);
    };
    const encodesBefore = metrics.syncReplyEncodes;
    // A new client (empty state vector), many times: one encode, every reply charged by its bytes.
    for (let i = 0; i < 5; i++) room.receive(viewer, stepOne(Y.encodeStateVector(new Y.Doc())));
    await settle();
    expect(metrics.syncReplyEncodes - encodesBefore).toBe(1);
    expect(charged).toHaveLength(5);
    expect(computations).toBe(0);

    // A client in sync, or behind only by recent edits, is answered from the cache plus the recent edits.
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    Y.applyUpdate(local, state);
    const inSync = Y.encodeStateVector(local);
    const before = Y.encodeStateVector(local);
    local.getText("body").insert(0, "1 ");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    viewer.sent.length = 0;
    room.receive(viewer, stepOne(inSync));
    room.receive(viewer, stepOne(inSync));
    await settle();
    expect(computations).toBe(0);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, state);
    applyReplies(viewer, 0, replica);
    expect(replica.getText("body").toString()).toBe("1 hello world");

    // A client older than the recent edits needs a computed reply: the first is computed, the second (past the
    // peer's budget) gets the cached full state, which it can apply as well.
    room.receive(viewer, stepOne(Y.encodeStateVector(new Y.Doc())));
    const stale = new Map([[source.clientID, 3]]);
    const staleVector = encoding.createEncoder();
    encoding.writeVarUint(staleVector, stale.size);
    for (const [client, clock] of stale) {
      encoding.writeVarUint(staleVector, client);
      encoding.writeVarUint(staleVector, clock);
    }
    room.receive(viewer, stepOne(encoding.toUint8Array(staleVector)));
    await settle();
    expect(viewer.closedWith).toBeNull();
    const encodes = metrics.syncReplyEncodes;
    const mark = viewer.sent.length;
    room.receive(viewer, stepOne(encoding.toUint8Array(staleVector)));
    await settle();
    expect(viewer.closedWith).toBeNull();
    expect(metrics.limitsHit.get("sync-requests")).toBe(1);
    // Past the budget: the full state, kept from the new client's request above, plus the update since it.
    expect(metrics.syncReplyEncodes).toBe(encodes);
    const fallback = new Y.Doc();
    applyReplies(viewer, mark, fallback);
    expect(fallback.getText("body").toString()).toBe("1 hello world");
  });

  it("still answers a client behind by more than one log of recent updates without computing a reply", async () => {
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    local.getText("body").insert(0, "x");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local)));
    // The client holds the first edit only: a non-empty state vector, 300 updates behind.
    const behind = Y.encodeStateVector(local);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(local));
    for (let i = 0; i < 300; i++) {
      const before = Y.encodeStateVector(local);
      local.getText("body").insert(0, "x");
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    }
    let computations = 0;
    const viewer = Object.assign(fakePeer("read", "bob"), { takeSyncComputation: () => (computations += 1) > 0 });
    room.join(viewer);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.sync);
    encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
    encoding.writeVarUint8Array(encoder, behind);
    const mark = viewer.sent.length;
    room.receive(viewer, encoding.toUint8Array(encoder));
    await settle();
    expect(computations).toBe(0);
    applyReplies(viewer, mark, replica);
    expect(replica.getText("body").length).toBe(301);
  });

  it("answers up-to-date clients and clients just behind without reprocessing every recent update", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    local.getText("body").insert(0, "start");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local)));
    // Recent updates made of many small structs (scattered one-character inserts), the costliest to diff.
    let seed = 7;
    const random = (below: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % below;
    for (let i = 0; i < 4; i++) {
      const before = Y.encodeStateVector(local);
      local.transact(() => {
        for (let j = 0; j < 8000; j++) local.getText("body").insert(random(local.getText("body").length + 1), "y");
      });
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    }
    // A client missing only the last, one-character update.
    const behind = Y.encodeStateVector(local);
    const behindState = Y.encodeStateAsUpdate(local);
    const lastBefore = Y.encodeStateVector(local);
    local.getText("body").insert(0, "z");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, lastBefore)));
    const charged: number[] = [];
    const viewer = Object.assign(fakePeer("read", "bob"), { takeReplyBytes: (bytes: number) => (charged.push(bytes), true) });
    room.join(viewer);
    const stepOne = (stateVector: Uint8Array) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
      encoding.writeVarUint8Array(encoder, stateVector);
      return encoding.toUint8Array(encoder);
    };
    const inSync = stepOne(Y.encodeStateVector(local));
    room.receive(viewer, inSync);
    await settle();
    const { ms } = timeFastest(() => {
      for (let i = 0; i < 500; i++) room.receive(viewer, inSync);
    });
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(Math.max(...charged)).toBeLessThan(1000);

    // A client missing only the last small update (an honest one confirming while someone else types) is charged
    // for that update, not for every recent one, and gets it.
    charged.length = 0;
    const behindRun = timeFastest(() => {
      for (let i = 0; i < 200; i++) room.receive(viewer, stepOne(behind));
    });
    expect(behindRun.ms).toBeLessThan(timeBudgetMs());
    expect(Math.max(...charged)).toBeLessThan(5000);
    expect(viewer.closedWith).toBeNull();
    const replica = new Y.Doc();
    Y.applyUpdate(replica, behindState);
    const mark = viewer.sent.length;
    room.receive(viewer, stepOne(behind));
    applyReplies(viewer, mark, replica);
    expect(replica.getText("body").toString()).toBe(local.getText("body").toString());
  });

  /** A sync step 1 carrying `stateVector`. */
  function stepOneWith(stateVector: Uint8Array): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.sync);
    encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
    encoding.writeVarUint8Array(encoder, stateVector);
    return encoding.toUint8Array(encoder);
  }

  it("reads at most the document's clients plus a few of a state vector naming far more, without closing (reviewer's probe)", async () => {
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    const editor = fakePeer("edit");
    room.join(editor);
    room.receive(editor, updateMessage(textEdit("hello")));
    const viewer = fakePeer("read", "mallory");
    room.join(viewer);
    // A stale vector (one unknown client) queues for a computed reply.
    room.receive(viewer, stepOneWith(new Uint8Array([1, 57, 1])));
    // Then 31 vectors of 200,000 made-up clients each, about 843 KB, as the server's inbound burst allows.
    const huge = encoding.createEncoder();
    encoding.writeVarUint(huge, 200_000);
    for (let client = 1; client <= 200_000; client++) {
      encoding.writeVarUint(huge, 1_000_000 + client);
      encoding.writeVarUint(huge, 1);
    }
    const message = stepOneWith(encoding.toUint8Array(huge));
    room.receive(viewer, message); // warm-up
    const fresh = fakePeer("read", "mallory");
    room.join(fresh);
    room.receive(fresh, stepOneWith(new Uint8Array([1, 57, 1])));
    const heapBefore = process.memoryUsage().heapUsed;
    const flood = () => {
      for (let sent = 0; sent < 31; sent++) room.receive(fresh, message);
    };
    flood();
    expect(fresh.closedWith).toBeNull();
    expect(room.waitingRequests).toBeLessThanOrEqual(2);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(16 * 1024 * 1024);
    expect(timeFastest(flood).ms).toBeLessThan(timeBudgetMs());
    expect(fresh.closedWith).toBeNull();
    await settle();
    expect(fresh.sent.some((sentMessage) => sentMessage[0] === messageType.sync && sentMessage[1] === syncProtocol.messageYjsSyncStep2)).toBe(true);
    // A vector within the document's clients plus the slack is still answered.
    const honest = fakePeer("read", "bob");
    room.join(honest);
    const vector = encoding.createEncoder();
    encoding.writeVarUint(vector, 60);
    for (let client = 1; client <= 60; client++) {
      encoding.writeVarUint(vector, 5_000_000 + client);
      encoding.writeVarUint(vector, 1);
    }
    room.receive(honest, stepOneWith(encoding.toUint8Array(vector)));
    await settle();
    expect(honest.closedWith).toBeNull();
    expect(honest.sent.some((sentMessage) => sentMessage[0] === messageType.sync && sentMessage[1] === syncProtocol.messageYjsSyncStep2)).toBe(true);
  });

  it("syncs a client that has made many offline sessions, and takes its edits", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const first = fakePeer("edit", "bob");
    room.join(first);
    room.receive(first, updateMessage(textEdit("server text")));
    // A document built over 70 sessions, each a new Y.Doc (a new client id) that inserted one character.
    let local = new Y.Doc();
    for (let session = 0; session < 70; session++) {
      const next = new Y.Doc();
      Y.applyUpdate(next, Y.encodeStateAsUpdate(local));
      next.getText("offline").insert(0, "x");
      local = next;
    }
    const client = fakePeer("edit", "carol");
    room.join(client);
    // As @molat/offline and y-websocket do: step 1 as the socket opens, step 2 only after the server's step 1.
    const stepOne = encoding.createEncoder();
    encoding.writeVarUint(stepOne, messageType.sync);
    syncProtocol.writeSyncStep1(stepOne, local);
    const mark = client.sent.length;
    room.receive(client, encoding.toUint8Array(stepOne));
    await settle();
    expect(client.closedWith).toBeNull();
    applyReplies(client, mark, local);
    expect(local.getText("body").toString()).toBe("server text");
    const upload = encoding.createEncoder();
    encoding.writeVarUint(upload, messageType.sync);
    syncProtocol.writeSyncStep2(upload, local);
    room.receive(client, encoding.toUint8Array(upload));
    await settle();
    expect(client.closedWith).toBeNull();
    const replica = new Y.Doc();
    const watcher = fakePeer("read", "dave");
    room.join(watcher);
    room.receive(watcher, stepOneWith(Y.encodeStateVector(replica)));
    await settle();
    applyReplies(watcher, 0, replica);
    expect(replica.getText("offline").toString()).toBe("x".repeat(70));
  });

  it("keeps one waiting request per peer, its latest, and still answers every request in order", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    local.getText("body").insert(0, "hello");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local)));
    const viewer = fakePeer("read", "bob");
    room.join(viewer);
    const stale = stepOneWith(new Uint8Array([1, 57, 1]));
    for (let i = 0; i < 1000; i++) room.receive(viewer, stale);
    expect(room.waitingRequests).toBe(1);
    // A request that the kept state could answer at once still waits behind the earlier one, keeping replies in order.
    room.receive(viewer, stepOneWith(Y.encodeStateVector(new Y.Doc())));
    expect(room.waitingRequests).toBe(1);
    await settle();
    const stepTwos = viewer.sent.filter((sentMessage) => sentMessage[0] === messageType.sync && sentMessage[1] === syncProtocol.messageYjsSyncStep2);
    expect(stepTwos).toHaveLength(1001);
    // The last reply answers the latest request (an empty vector): the whole document.
    const replica = new Y.Doc();
    applyReplies(viewer, 0, replica);
    expect(replica.getText("body").toString()).toBe("hello");
    expect(viewer.closedWith).toBeNull();
  });

  it("refuses a malformed state vector that replaces a waiting request, and still answers other peers", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    local.getText("body").insert(0, "hello");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local)));
    const viewer = fakePeer("read", "bob");
    const other = fakePeer("read", "carol");
    room.join(viewer);
    room.join(other);
    room.receive(viewer, stepOneWith(new Uint8Array([1, 57, 1])));
    room.receive(other, stepOneWith(new Uint8Array([1, 58, 1])));
    expect(room.waitingRequests).toBe(2);
    // Names one client, then ends before its clock.
    room.receive(viewer, stepOneWith(new Uint8Array([1, 57])));
    expect(viewer.closedWith).toEqual({ code: closeCode.malformedMessage, reason: "malformed-message" });
    await settle();
    const replica = new Y.Doc();
    applyReplies(other, 0, replica);
    expect(replica.getText("body").toString()).toBe("hello");
    expect(other.closedWith).toBeNull();
  });

  it("keeps the up-to-date reply across typing, so an editor alternating edits and step 1 doesn't force an encode each time", async () => {
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    local.getText("body").insert(0, "hello world");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local)));
    local.getText("body").delete(0, 6);
    let before = Y.encodeStateVector(local);
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    const stepOne = () => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
      encoding.writeVarUint8Array(encoder, Y.encodeStateVector(local));
      return encoding.toUint8Array(encoder);
    };
    const encodes = metrics.syncReplyEncodes;
    for (let i = 0; i < 100; i++) {
      before = Y.encodeStateVector(local);
      local.getText("body").insert(local.getText("body").length, "x");
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
      room.receive(editor, stepOne());
      // The reply waits for the edit to be stored.
      await room.flush();
    }
    await settle();
    expect(metrics.syncReplyEncodes - encodes).toBe(1);
    // A deletion changes the delete set, so the next reply is encoded again, and still carries it.
    before = Y.encodeStateVector(local);
    const beforeDeletion = Y.encodeStateAsUpdate(local);
    local.getText("body").delete(0, 1);
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    const mark = editor.sent.length;
    room.receive(editor, stepOne());
    await settle();
    expect(metrics.syncReplyEncodes - encodes).toBe(2);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, beforeDeletion);
    applyReplies(editor, mark, replica);
    expect(replica.getText("body").toString()).toBe(local.getText("body").toString());
  });

  it("writes a snapshot once the last is snapshotIntervalMs old, so restore points keep up with light editing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const store = createMemoryStore();
      const room = await Room.load("doc", store, { ...options, snapshotIntervalMs: 60_000 }, createMetrics());
      const editor = fakePeer("edit");
      room.join(editor);
      const local = new Y.Doc();
      const typed = async (text: string) => {
        const before = Y.encodeStateVector(local);
        local.getText("body").insert(local.getText("body").length, text);
        room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
        await room.flush();
      };
      await typed("a");
      expect(store.snapshotsWritten).toBe(0);
      vi.setSystemTime(Date.now() + 60_000);
      await typed("b");
      expect(store.snapshotsWritten).toBe(1);
      await typed("c");
      expect(store.snapshotsWritten).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the document to a given state in one update that peers receive and the store keeps", async () => {
    const store = createMemoryStore();
    const room = await Room.load("doc", store, options, createMetrics());
    const editor = fakePeer("edit");
    const viewer = fakePeer("read", "bob");
    room.join(editor);
    room.join(viewer);
    const local = new Y.Doc();
    local.getText("body").insert(0, "first");
    const first = Y.encodeStateAsUpdate(local);
    room.receive(editor, updateMessage(first));
    local.getText("body").insert(5, " and second");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local)));
    const sentBefore = viewer.sent.length;
    await room.restore(first);
    expect(viewer.sent.length).toBe(sentBefore + 1);
    const stored = await store.load("doc");
    const replica = new Y.Doc();
    for (const update of stored.updates) Y.applyUpdate(replica, update);
    expect(replica.getText("body").toString()).toBe("first");
  });

  it("keeps a connection that sends a sync request every 100 ms through a long storage stall, and replies to each once stored", async () => {
    const { store, writes } = gatedStore();
    const metrics = createMetrics();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000 }, metrics);
    const editor = fakePeer("edit");
    room.join(editor);
    const joined = editor.sent.length;
    room.receive(editor, updateMessage(textEdit("a")));
    // Replaced requests cost no memory, so a typing client's steady stream is not a reason to close it.
    for (let request = 0; request < 300; request++) room.receive(editor, stepOneMessage());
    expect(editor.closedWith).toBeNull();
    expect(metrics.limitsHit.get("held-replies")).toBeUndefined();
    await tick();
    writes[0]?.settle(true);
    await waitFor(() => received(editor, joined).filter((type) => type === "sync 1").length === 300);
  });

  it("counts a peer's many replaced requests once against the room's limit of held sync requests", async () => {
    const { store, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000, maxHeldReplies: 3 }, createMetrics());
    const editors = ["alice", "bob", "carol"].map((actor) => fakePeer("edit", actor));
    for (const editor of editors) room.join(editor);
    for (const editor of editors) {
      room.receive(editor, updateMessage(textEdit(editor.authorization.actor)));
      for (let request = 0; request < 100; request++) room.receive(editor, stepOneMessage());
    }
    expect(editors.map((editor) => editor.closedWith)).toEqual([null, null, null]);
    await tick();
    writes[0]?.settle(true);
  });

  it("closes a connection whose replaced requests pile up without bound", async () => {
    const { store, writes } = gatedStore();
    const metrics = createMetrics();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000 }, metrics);
    const editor = fakePeer("edit");
    room.join(editor);
    room.receive(editor, updateMessage(textEdit("a")));
    for (let request = 0; request < 100_000 && editor.closedWith === null; request++) room.receive(editor, stepOneMessage());
    expect(editor.closedWith?.code).toBe(closeCode.rateLimited);
    expect(metrics.limitsHit.get("held-replies")).toBe(1);
    await tick();
    writes[0]?.settle(true);
  });

  it("stores an update Yjs can't integrate yet, and confirms it only once it is stored", async () => {
    const { store, durable, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000 }, createMetrics());
    const editor = Object.assign(fakePeer("edit"), { wantsSavedCount: true });
    room.join(editor);
    const joined = editor.sent.length;
    const local = new Y.Doc();
    local.getText("body").insert(0, "one");
    const first = Y.encodeStateAsUpdate(local);
    const afterFirst = Y.encodeStateVector(local);
    local.getText("body").insert(3, " two");
    const second = Y.encodeStateAsUpdate(local, afterFirst);
    // The second update starts after clocks the room doesn't have: Yjs keeps it aside and fires no update event.
    room.receive(editor, updateMessage(second));
    room.receive(editor, stepOneMessage());
    expect(room.doc.getText("body").toString()).toBe("");
    await waitFor(() => writes.length === 1);
    // It is being written, so it isn't confirmed yet.
    expect(received(editor, joined)).toEqual([]);
    writes[0]!.settle(true);
    await waitFor(() => received(editor, joined).includes("saved 1") && received(editor, joined).includes("sync 1"));
    // What was stored replays to the whole document once the missing part is stored too.
    room.receive(editor, updateMessage(first));
    await waitFor(() => writes.length === 2);
    writes[1]!.settle(true);
    await waitFor(() => durable.documents.get("doc")?.updates.length === 2);
    const replica = new Y.Doc();
    for (const update of (await durable.load("doc")).updates) Y.applyUpdate(replica, update);
    expect(replica.getText("body").toString()).toBe("one two");
  });

  it("stores a delete of content the room doesn't have yet, and confirms the next one only once it is stored", async () => {
    const { store, durable, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000 }, createMetrics());
    const editor = Object.assign(fakePeer("edit"), { wantsSavedCount: true });
    room.join(editor);
    const joined = editor.sent.length;
    const source = new Y.Doc();
    source.getText("body").insert(0, "abc");
    const insert = Y.encodeStateAsUpdate(source);
    const local = new Y.Doc();
    Y.applyUpdate(local, insert);
    const deleteAt = (index: number) => {
      const before = Y.encodeStateVector(local);
      local.getText("body").delete(index, 1);
      return Y.encodeStateAsUpdate(local, before);
    };
    // Two adjacent deletes of text the room doesn't have: Yjs merges them into one pending range of the same byte length.
    room.receive(editor, updateMessage(deleteAt(2)));
    await waitFor(() => writes.length === 1);
    writes[0]!.settle(true);
    await waitFor(() => received(editor, joined).includes("saved 1"));
    room.receive(editor, updateMessage(deleteAt(1)));
    room.receive(editor, stepOneMessage());
    await waitFor(() => writes.length === 2);
    // The second delete is being written, so it isn't confirmed yet.
    expect(received(editor, joined)).not.toContain("saved 2");
    expect(received(editor, joined).filter((type) => type === "sync 1")).toHaveLength(0);
    writes[1]!.settle(true);
    await waitFor(() => received(editor, joined).includes("saved 2") && received(editor, joined).includes("sync 1"));
    // After a crash, replaying what was stored and then the missing text leaves only "a".
    const replica = new Y.Doc();
    for (const update of (await durable.load("doc")).updates) Y.applyUpdate(replica, update);
    Y.applyUpdate(replica, insert);
    expect(replica.getText("body").toString()).toBe("a");
  });

  it.each([true, false])("keeps an update Yjs can't integrate yet through a compaction and a reload, and completes it when the missing part arrives (store leaves rows alone: %s)", async (leavesRows) => {
    const store = createMemoryStore({ leavesRows });
    const room = await Room.load("doc", store, { flushIntervalMs: 0, compactAfterUpdates: 1 }, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const local = new Y.Doc();
    local.getText("body").insert(0, "one");
    const first = Y.encodeStateAsUpdate(local);
    const afterFirst = Y.encodeStateVector(local);
    local.getText("body").insert(3, " two");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, afterFirst)));
    await room.flush();
    expect(store.snapshotsWritten).toBe(1);
    // In a row of its own, or in the snapshot when the store would drop the row.
    expect(store.documents.get("doc")!.updates).toHaveLength(leavesRows ? 1 : 0);
    const reloaded = await Room.load("doc", store, { ...options, compactAfterUpdates: 1 }, createMetrics());
    expect(reloaded.doc.getText("body").toString()).toBe("");
    const [other, reader] = [fakePeer("edit"), fakePeer("edit")];
    reloaded.join(other);
    reloaded.join(reader);
    reloaded.receive(other, updateMessage(first));
    expect(reloaded.doc.getText("body").toString()).toBe("one two");
    await reloaded.close();
    expect(store.documents.get("doc")!.updates).toHaveLength(0);
  });

  it("does not send a saved count for a corrupt update before closing the connection", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = Object.assign(fakePeer("edit"), { wantsSavedCount: true });
    room.join(editor);
    const joined = editor.sent.length;
    room.receive(editor, updateMessage(new Uint8Array([200, 1])));
    expect(editor.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(received(editor, joined)).toEqual([]);
  });

  it("keeps saved counts rising and ends at the total when more updates wait than the list holds", async () => {
    const { store, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 100_000 }, createMetrics());
    const editor = Object.assign(fakePeer("edit"), { wantsSavedCount: true });
    room.join(editor);
    const joined = editor.sent.length;
    const local = new Y.Doc();
    const type = () => {
      const before = Y.encodeStateVector(local);
      local.getText("body").insert(local.getText("body").length, "x");
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(local, before)));
    };
    type();
    await tick();
    expect(writes).toHaveLength(1);
    for (let update = 1; update < 300; update++) type();
    writes[0]!.settle(true);
    await waitFor(() => received(editor, joined).includes("saved 1"));
    void room.flush().catch(() => {});
    await waitFor(() => writes.length === 2);
    writes[1]!.settle(true);
    await waitFor(() => received(editor, joined).includes("saved 300"));
    const counts = received(editor, joined)
      .filter((message) => message.startsWith("saved"))
      .map((message) => Number(message.slice(6)));
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(new Set(counts).size).toBe(counts.length);
    expect(counts.at(-1)).toBe(300);
  });

  it("closes the connection that would take the room past its limit of held sync requests, and answers the others once stored", async () => {
    const { store, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000, maxHeldReplies: 3 }, createMetrics());
    const editors = ["alice", "bob", "carol", "dave"].map((actor) => fakePeer("edit", actor));
    for (const editor of editors) room.join(editor);
    const joined = editors.map((editor) => editor.sent.length);
    for (const editor of editors) {
      room.receive(editor, updateMessage(textEdit(editor.authorization.actor)));
      room.receive(editor, stepOneMessage());
    }
    expect(editors.map((editor) => editor.closedWith?.code ?? null)).toEqual([null, null, null, closeCode.rateLimited]);
    await tick();
    expect(writes).toHaveLength(1);
    writes[0]!.settle(true);
    await waitFor(() => editors.slice(0, 3).every((editor, i) => received(editor, joined[i]).includes("sync 1")));
  });

  it("does not send an empty step 2 for a replaced request before the edits sent after the first request are stored", async () => {
    const { store, writes } = gatedStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 60_000, compactAfterUpdates: 1000, encodeIntervalMs: 0 }, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const joined = editor.sent.length;
    // The first request waits for the room's next encode, the edit follows it, and the second request replaces the first.
    room.receive(editor, stepOneMessage());
    room.receive(editor, updateMessage(textEdit("a")));
    room.receive(editor, stepOneMessage());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toHaveLength(1);
    expect(received(editor, joined)).toEqual([]);
    writes[0]!.settle(true);
    await waitFor(() => received(editor, joined).filter((type) => type === "sync 1").length === 2);
    // The empty step 2 for the replaced request comes first, and the last message of the reply is its step 2.
    expect(received(editor, joined).at(-1)).toBe("sync 1");
  });

  it("closes a read-only peer that sends a change and leaves the document untouched", async () => {
    const metrics = createMetrics();
    const room = await Room.load("doc", createMemoryStore(), options, metrics);
    for (const access of ["read", "comment", "suggest"] as const) {
      const peer = fakePeer(access);
      room.join(peer);
      room.receive(peer, updateMessage(textEdit("sneaky")));
      expect(peer.closedWith?.code).toBe(closeCode.readOnly);
    }
    expect(room.doc.getText("body").toString()).toBe("");
    expect(metrics.messagesRejected.get("read-only")).toBe(3);
  });

  it("lets a read-only peer complete the sync handshake with an empty update", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const viewer = fakePeer("read");
    room.join(viewer);
    room.receive(viewer, updateMessage(Y.encodeStateAsUpdate(new Y.Doc())));
    expect(viewer.closedWith).toBeNull();
  });

  it("keeps a read-only peer whose sync step 2 repeats deletions the document already has", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const source = new Y.Doc();
    source.getText("body").insert(0, "hello world");
    source.getText("body").delete(0, 6);
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(source)));

    // A viewer that already holds the document answers our step 1 with an update that carries the whole delete set.
    const viewerDoc = new Y.Doc();
    Y.applyUpdate(viewerDoc, Y.encodeStateAsUpdate(room.doc));
    const viewer = fakePeer("read", "bob");
    room.join(viewer);
    const stepTwo = Y.encodeStateAsUpdate(viewerDoc, Y.encodeStateVector(room.doc));
    expect(Y.decodeUpdate(stepTwo).ds.clients.size).toBeGreaterThan(0);
    room.receive(viewer, updateMessage(stepTwo));
    expect(viewer.closedWith).toBeNull();
  });

  it("checks a viewer's step 2 against a document with 20,000 deleted ranges within the time budget", async () => {
    // Every other character deleted: the room's delete set and the viewer's step 2 each hold 20,000 ranges.
    const source = new Y.Doc();
    const body = source.getText("body");
    body.insert(0, "ab".repeat(20_000));
    source.transact(() => {
      for (let index = 20_000 - 1; index >= 0; index--) body.delete(index * 2 + 1, 1);
    });
    const stepTwo = Y.encodeStateAsUpdate(source, Y.encodeStateVector(source));
    expect(Y.decodeUpdate(stepTwo).ds.clients.get(source.clientID)?.length).toBe(20_000);
    const join = async () => {
      const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
      const editor = fakePeer("edit");
      room.join(editor);
      room.receive(editor, updateMessage(Y.encodeStateAsUpdate(source)));
      const viewer = fakePeer("read", "bob");
      room.join(viewer);
      const started = performance.now();
      for (let message = 0; message < 10; message++) room.receive(viewer, updateMessage(stepTwo));
      return { viewer, elapsed: performance.now() - started };
    };
    await join(); // warm-up
    const { viewer, elapsed } = await fastestOfThree(join);
    expect(viewer.closedWith).toBeNull();
    expect(elapsed).toBeLessThan(timeBudgetMs());
  });

  it("closes a read-only peer whose delete set reaches past what the document holds", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const source = new Y.Doc();
    source.getText("body").insert(0, "hello");
    source.getText("body").delete(0, 5);
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(source)));
    const viewer = fakePeer("read", "bob");
    room.join(viewer);
    // The room has client clocks 0-4 deleted; this claims 0-9 and an unknown client.
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 0); // no structs
    encoding.writeVarUint(update, 2); // two clients in the delete set
    encoding.writeVarUint(update, source.clientID);
    encoding.writeVarUint(update, 1);
    encoding.writeVarUint(update, 0);
    encoding.writeVarUint(update, 10);
    encoding.writeVarUint(update, 987654);
    encoding.writeVarUint(update, 1);
    encoding.writeVarUint(update, 0);
    encoding.writeVarUint(update, 1);
    room.receive(viewer, updateMessage(encoding.toUint8Array(update)));
    expect(viewer.closedWith?.code).toBe(closeCode.readOnly);
  });

  it("still closes a read-only peer that deletes something the document has not deleted", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    room.receive(editor, updateMessage(textEdit("hello world")));

    const viewerDoc = new Y.Doc();
    Y.applyUpdate(viewerDoc, Y.encodeStateAsUpdate(room.doc));
    const before = Y.encodeStateVector(viewerDoc);
    viewerDoc.getText("body").delete(0, 6);
    const viewer = fakePeer("read", "bob");
    room.join(viewer);
    room.receive(viewer, updateMessage(Y.encodeStateAsUpdate(viewerDoc, before)));
    expect(viewer.closedWith?.code).toBe(closeCode.readOnly);
    expect(room.doc.getText("body").toString()).toBe("hello world");
  });

  it("still closes a read-only peer that sends new content for a client the document already knows", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    const source = new Y.Doc();
    source.getText("body").insert(0, "a");
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(source)));

    // The same client's next edit starts above clock 0, relayed by a viewer.
    source.getText("body").insert(1, "b");
    const viewer = fakePeer("read", "bob");
    room.join(viewer);
    room.receive(viewer, updateMessage(Y.encodeStateAsUpdate(source, Y.encodeStateVector(room.doc))));
    expect(viewer.closedWith?.code).toBe(closeCode.readOnly);
    expect(room.doc.getText("body").toString()).toBe("a");
  });

  it("closes, within the time budget, a peer whose update nests a value 100,000 deep", async () => {
    // A Yjs update by hand: one ContentAny item in "body" holding {"a":{"a":…true}}, which Yjs decodes recursively.
    const depth = 100_000;
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 1); // clients
    encoding.writeVarUint(update, 1); // structs
    encoding.writeVarUint(update, 4242); // client id
    encoding.writeVarUint(update, 0); // clock
    encoding.writeUint8(update, 8); // ContentAny, no origins
    encoding.writeVarUint(update, 1); // parent is a root type
    encoding.writeVarString(update, "body");
    encoding.writeVarUint(update, 1); // one value
    for (let i = 0; i < depth; i++) encoding.writeUint8Array(update, new Uint8Array([118, 1, 1, 97])); // object { "a": … }
    encoding.writeUint8(update, 120); // true
    encoding.writeVarUint(update, 0); // empty delete set
    const deepUpdate = encoding.toUint8Array(update);
    const send = async (access: "edit" | "read") => {
      const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
      const peer = fakePeer(access);
      room.join(peer);
      const started = performance.now();
      room.receive(peer, updateMessage(deepUpdate));
      return { room, peer, elapsed: performance.now() - started };
    };
    for (const access of ["edit", "read"] as const) {
      await send(access); // warm-up
      const { room, peer, elapsed } = await fastestOfThree(() => send(access));
      expect(elapsed).toBeLessThan(timeBudgetMs());
      expect(peer.closedWith?.code).toBe(closeCode.malformedMessage);
      expect(room.doc.getText("body").toString()).toBe("");
      expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(new Y.Doc()));
    }
  });

  it("closes a peer that sends a malformed message", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const peer = fakePeer("edit");
    room.join(peer);
    room.receive(peer, new Uint8Array([messageType.sync, syncProtocol.messageYjsUpdate, 200, 1]));
    expect(peer.closedWith?.code).toBe(closeCode.malformedMessage);
    const other = fakePeer("edit");
    room.join(other);
    room.receive(other, new Uint8Array([42]));
    expect(other.closedWith?.code).toBe(closeCode.malformedMessage);
  });

  it("keeps presence client ids with the actor that claimed them, and clears them when the peer leaves", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer("read", "alice");
    const mallory = fakePeer("edit", "mallory");
    room.join(alice);
    room.join(mallory);
    room.receive(alice, presenceMessage(7, { name: "Alice" }));
    room.receive(mallory, presenceMessage(7, { name: "Not Alice" }));
    expect(room.awareness.getStates().get(7)).toEqual({ name: "Alice", actor: { id: "alice", kind: "user" } });

    room.leave(alice);
    expect(room.awareness.getStates().has(7)).toBe(false);
  });

  it("keeps a presence client id with its actor after that actor leaves", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer("edit", "alice");
    room.join(alice);
    room.receive(alice, presenceMessage(7, { name: "Alice" }));
    room.leave(alice);

    const mallory = fakePeer("read", "mallory");
    room.join(mallory);
    room.receive(mallory, presenceMessage(7, { name: "Alice" }, 5));
    expect(room.awareness.getStates().has(7)).toBe(false);
    expect(mallory.closedWith).toBeNull();

    const aliceAgain = fakePeer("edit", "alice");
    room.join(aliceAgain);
    room.receive(aliceAgain, presenceMessage(7, { name: "Alice" }, 6));
    expect(room.awareness.getStates().get(7)).toMatchObject({ name: "Alice", actor: { id: "alice", kind: "user" } });
  });

  it("stamps the authenticated actor onto presence, over whatever the client claims", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const mallory = fakePeer("read", "mallory");
    const viewer = fakePeer("read", "bob");
    room.join(mallory);
    room.join(viewer);
    room.receive(mallory, presenceMessage(9, { name: "Alice", actor: { id: "alice" } }));

    expect(room.awareness.getStates().get(9)).toEqual({ name: "Alice", actor: { id: "mallory", kind: "user" } });
    const relayed = new awarenessProtocol.Awareness(new Y.Doc());
    const lastMessage = viewer.sent.at(-1)!;
    awarenessProtocol.applyAwarenessUpdate(relayed, lastMessage.subarray(2), "server");
    expect(relayed.getStates().get(9)).toEqual({ name: "Alice", actor: { id: "mallory", kind: "user" } });
  });

  it("refuses a presence state that is not an object, since the server stamps the actor onto it", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const peer = fakePeer("edit");
    room.join(peer);
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 1);
    encoding.writeVarUint(update, 3);
    encoding.writeVarUint(update, 1);
    encoding.writeVarString(update, JSON.stringify("just a string"));
    const message = encoding.createEncoder();
    encoding.writeVarUint(message, messageType.awareness);
    encoding.writeVarUint8Array(message, encoding.toUint8Array(update));
    room.receive(peer, encoding.toUint8Array(message));
    expect(peer.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(room.awareness.getStates().has(3)).toBe(false);
  });

  it("closes a connection that lists more presence entries in one message than the room could hold, without slowing down", async () => {
    const flood = async () => {
      const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
      const flooder = fakePeer("read", "mallory");
      room.join(flooder);
      const started = performance.now();
      room.receive(flooder, floodMessage);
      return { room, flooder, elapsed: performance.now() - started };
    };
    const update = encoding.createEncoder();
    const entries = 40_000;
    encoding.writeVarUint(update, entries);
    for (let id = 1; id <= entries; id++) {
      encoding.writeVarUint(update, id);
      encoding.writeVarUint(update, 1);
      encoding.writeVarString(update, "{}");
    }
    const message = encoding.createEncoder();
    encoding.writeVarUint(message, messageType.awareness);
    encoding.writeVarUint8Array(message, encoding.toUint8Array(update));
    const floodMessage = encoding.toUint8Array(message);
    expect(floodMessage.byteLength).toBeGreaterThan(200_000);

    await flood(); // warm-up
    const { room, flooder, elapsed } = await fastestOfThree(flood);
    expect(elapsed).toBeLessThan(timeBudgetMs());
    expect(flooder.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(room.awareness.getStates().size).toBe(0);
  });

  it("refuses a deeply nested presence state before parsing it, within the time budget", async () => {
    const depth = 100_000;
    const state = '{"a":'.repeat(depth) + "1" + "}".repeat(depth);
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 1);
    encoding.writeVarUint(update, 11);
    encoding.writeVarUint(update, 1);
    encoding.writeVarString(update, state);
    const message = encoding.createEncoder();
    encoding.writeVarUint(message, messageType.awareness);
    encoding.writeVarUint8Array(message, encoding.toUint8Array(update));
    const deepMessage = encoding.toUint8Array(message);
    const send = async () => {
      const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
      const peer = fakePeer("edit");
      room.join(peer);
      const started = performance.now();
      room.receive(peer, deepMessage);
      return { room, peer, elapsed: performance.now() - started };
    };
    await send(); // warm-up
    const { room, peer, elapsed } = await fastestOfThree(send);
    expect(elapsed).toBeLessThan(timeBudgetMs());
    expect(peer.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(room.awareness.getStates().has(11)).toBe(false);
  });

  it("closes a connection that claims more presence ids than a connection may hold", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const peer = fakePeer("edit", "alice");
    room.join(peer);
    for (const id of [1, 2, 3, 4]) room.receive(peer, presenceMessage(id, { n: id }));
    expect(peer.closedWith).toBeNull();
    room.receive(peer, presenceMessage(5, { n: 5 }));
    expect(peer.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(room.awareness.getStates().has(5)).toBe(false);
  });

  it("keeps a departed user's presence id when another actor floods the room with ids from many connections", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const alice = fakePeer("edit", "alice");
    room.join(alice);
    room.receive(alice, presenceMessage(7, { name: "Alice" }));
    room.leave(alice);

    // 12,000 ids from one actor over 3,000 connections: more than any room-wide cap would hold.
    let nextId = 1_000;
    const flood = (connections: number) => {
      const messages = Array.from({ length: connections * 4 }, () => presenceMessage(nextId++, {}));
      const started = performance.now();
      for (let connection = 0; connection < connections; connection++) {
        const mallory = fakePeer("read", "mallory");
        room.join(mallory);
        for (let i = 0; i < 4; i++) room.receive(mallory, messages[connection * 4 + i]!);
        room.leave(mallory);
      }
      return performance.now() - started;
    };
    flood(100); // warm-up
    const elapsed = Math.min(flood(3_000), flood(3_000), flood(3_000)); // the fastest of three
    expect(elapsed).toBeLessThan(timeBudgetMs());

    const mallory = fakePeer("read", "mallory");
    room.join(mallory);
    room.receive(mallory, presenceMessage(7, { name: "Alice" }, 5));
    expect(room.awareness.getStates().has(7)).toBe(false);
  });

  it("keeps a client that echoes every presence entry it receives, as y-websocket's provider does, in a room of 6", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const people = ["ann", "ben", "cat", "dan", "eve", "fay"].map((actor, index) => ({ actor, id: index + 1, peer: fakePeer("read", actor) }));
    for (const { actor, id, peer } of people) {
      room.join(peer);
      room.receive(peer, presenceMessage(id, { name: actor }));
    }
    const secondTab = fakePeer("read", "ann");
    room.join(secondTab);
    room.receive(secondTab, presenceMessage(70, { name: "ann, tab 2" }));
    const before = new Map(room.awareness.getStates());

    // Ann's provider sends her own entry (clock 2) along with everyone else's, unchanged, and a removal of Ben's
    // entry that her copy timed out.
    const ann = people[0]!;
    const echo = [
      ...people.map(({ actor, id }) => (id === 1 ? { id, clock: 2, state: { name: "ann, moved" } } : { id, clock: 1, state: { name: actor } })),
      { id: 2, clock: 2, state: null },
      { id: 70, clock: 1, state: { name: "ann, tab 2" } },
    ];
    room.receive(ann.peer, presenceEntries(echo));
    expect(ann.peer.closedWith).toBeNull();
    expect(room.awareness.getStates().get(1)).toEqual({ name: "ann, moved", actor: { id: "ann", kind: "user" } });
    for (const id of [2, 3, 4, 5, 6, 70]) expect(room.awareness.getStates().get(id)).toEqual(before.get(id));

    // The echoed entries didn't move to Ann's connection: Ben still owns 2, the second tab still owns 70.
    room.receive(people[1]!.peer, presenceMessage(2, { name: "ben, moved" }, 3));
    expect(room.awareness.getStates().get(2)).toMatchObject({ name: "ben, moved" });
    room.leave(ann.peer);
    expect(room.awareness.getStates().has(70)).toBe(true);
  });

  it("still closes a connection that newly claims a fifth id, even inside an echo", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const ben = fakePeer("read", "ben");
    room.join(ben);
    room.receive(ben, presenceMessage(2, { name: "ben" }));
    const ann = fakePeer("read", "ann");
    room.join(ann);
    room.receive(ann, presenceEntries([{ id: 2, clock: 1, state: { name: "ben" } }, ...[10, 11, 12, 13].map((id) => ({ id, clock: 1, state: {} }))]));
    expect(ann.closedWith).toBeNull();
    room.receive(ann, presenceEntries([{ id: 2, clock: 1, state: { name: "ben" } }, { id: 14, clock: 1, state: {} }]));
    expect(ann.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(room.awareness.getStates().has(14)).toBe(false);
  });

  it("stamps the server's actor into the molat presence field that @molat/sync reads", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const viewer = fakePeer("read", "mallory");
    room.join(viewer);
    room.receive(viewer, presenceMessage(9, { molat: { actor: { id: "alice", kind: "agent" }, color: "#f00", selection: null } }));
    expect(room.awareness.getStates().get(9)).toEqual({
      actor: { id: "mallory", kind: "user" },
      molat: { actor: { id: "mallory", kind: "user" }, color: "#f00", selection: null },
    });
  });

  it("refuses a presence update with a malformed state before applying any of it", async () => {
    const room = await Room.load("doc", createMemoryStore(), options, createMetrics());
    const peer = fakePeer("edit");
    room.join(peer);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.awareness);
    const update = encoding.createEncoder();
    encoding.writeVarUint(update, 2);
    for (const [id, state] of [[1, "{}"], [2, "{not json"]] as const) {
      encoding.writeVarUint(update, id);
      encoding.writeVarUint(update, 1);
      encoding.writeVarString(update, state);
    }
    encoding.writeVarUint8Array(encoder, encoding.toUint8Array(update));
    room.receive(peer, encoding.toUint8Array(encoder));
    expect(peer.closedWith?.code).toBe(closeCode.malformedMessage);
    expect(room.awareness.getStates().size).toBe(0);
  });

  it("batches updates into one row, snapshots on close, and reloads to the same state", async () => {
    const store = createMemoryStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 10_000, compactAfterUpdates: 1000 }, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    room.receive(editor, updateMessage(textEdit("one ")));
    room.receive(editor, updateMessage(textEdit("two")));
    await room.flush();
    expect(store.documents.get("doc")?.updates).toHaveLength(1);
    const expected = room.doc.getText("body").toString();

    room.leave(editor);
    await room.close();
    expect(store.snapshotsWritten).toBe(1);
    expect(store.documents.get("doc")?.updates).toHaveLength(0);

    const reloaded = await Room.load("doc", store, options, createMetrics());
    expect(reloaded.doc.getText("body").toString()).toBe(expected);
    await reloaded.close();
    expect(store.snapshotsWritten).toBe(1);
  });

  it("compacts once enough update rows pile up, and loads snapshot plus later updates", async () => {
    const store = createMemoryStore();
    const room = await Room.load("doc", store, { flushIntervalMs: 0, compactAfterUpdates: 2 }, createMetrics());
    const editor = fakePeer("edit");
    room.join(editor);
    for (const word of ["a", "b", "c"]) {
      room.receive(editor, updateMessage(textEdit(word)));
      await room.flush();
    }
    const stored = store.documents.get("doc")!;
    expect(store.snapshotsWritten).toBe(1);
    expect(stored.snapshot).not.toBeNull();
    expect(stored.updates).toHaveLength(1);

    const reloaded = await Room.load("doc", store, options, createMetrics());
    expect(Y.encodeStateVector(reloaded.doc)).toEqual(Y.encodeStateVector(room.doc));
    expect(reloaded.doc.getText("body").toString()).toBe(room.doc.getText("body").toString());
  });

  it("keeps a batch that failed to persist and writes it on the next flush", async () => {
    const store = createMemoryStore();
    const metrics = createMetrics();
    let failNext = true;
    const flaky = {
      ...store,
      async appendUpdate(documentId: string, update: Uint8Array) {
        if (failNext) {
          failNext = false;
          throw new Error("database unavailable");
        }
        return store.appendUpdate(documentId, update);
      },
    };
    const room = await Room.load("doc", flaky, { flushIntervalMs: 10_000, compactAfterUpdates: 1000 }, metrics);
    const editor = fakePeer("edit");
    room.join(editor);
    room.receive(editor, updateMessage(textEdit("kept")));
    await expect(room.flush()).rejects.toThrow("database unavailable");
    await room.flush();
    expect(metrics.persistFailures).toBe(1);
    const reloaded = await Room.load("doc", store, options, createMetrics());
    expect(reloaded.doc.getText("body").toString()).toBe("kept");
    room.leave(editor);
    await room.close();
  });

  it("keeps retrying the final flush until it succeeds instead of dropping the edits", async () => {
    vi.useFakeTimers();
    try {
      const store = createMemoryStore();
      let failures = 8;
      const flaky = {
        ...store,
        async appendUpdate(documentId: string, update: Uint8Array) {
          if (failures-- > 0) throw new Error("database unavailable");
          return store.appendUpdate(documentId, update);
        },
      };
      const room = await Room.load("doc", flaky, { flushIntervalMs: 10_000, compactAfterUpdates: 1000 }, createMetrics());
      const editor = fakePeer("edit");
      room.join(editor);
      room.receive(editor, updateMessage(textEdit("typed before leaving")));
      room.leave(editor);

      const closed = room.close();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await closed;
      const reloaded = await Room.load("doc", store, options, createMetrics());
      expect(reloaded.doc.getText("body").toString()).toBe("typed before leaving");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on the final flush at the shutdown deadline and reports the failure", async () => {
    vi.useFakeTimers();
    try {
      const store = createMemoryStore();
      const metrics = createMetrics();
      const broken = { ...store, appendUpdate: async () => Promise.reject(new Error("database unavailable")) };
      const room = await Room.load("doc", broken, { flushIntervalMs: 10_000, compactAfterUpdates: 1000 }, metrics);
      const editor = fakePeer("edit");
      room.join(editor);
      room.receive(editor, updateMessage(textEdit("cannot be saved")));
      room.leave(editor);

      const closed = room.close(Date.now() + 5_000);
      const outcome = expect(closed).rejects.toThrow("database unavailable");
      await vi.advanceTimersByTimeAsync(10_000);
      await outcome;
      expect(metrics.persistFailures).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves a batch whose in-flight write fails while the room is closing", async () => {
    vi.useFakeTimers();
    try {
      const store = createMemoryStore();
      let appendCalls = 0;
      const flaky = {
        ...store,
        async appendUpdate(documentId: string, update: Uint8Array) {
          appendCalls += 1;
          if (appendCalls === 1) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            throw new Error("database unavailable");
          }
          return store.appendUpdate(documentId, update);
        },
        compact: async () => Promise.reject(new Error("object storage unavailable")),
      };
      const room = await Room.load("doc", flaky, { flushIntervalMs: 0, compactAfterUpdates: 1000 }, createMetrics());
      const editor = fakePeer("edit");
      room.join(editor);
      room.receive(editor, updateMessage(textEdit("in flight")));
      await vi.advanceTimersByTimeAsync(1); // the timer's flush starts writing
      room.leave(editor);

      const closed = room.close();
      await vi.advanceTimersByTimeAsync(60_000);
      await closed;
      expect(store.documents.get("doc")?.updates ?? []).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off compaction after a failure while appends keep working", async () => {
    vi.useFakeTimers();
    try {
      const store = createMemoryStore();
      let compactCalls = 0;
      const noObjectStorage = {
        ...store,
        compact: async () => {
          compactCalls += 1;
          throw new Error("object storage unavailable");
        },
      };
      const room = await Room.load("doc", noObjectStorage, { flushIntervalMs: 10_000, compactAfterUpdates: 1 }, createMetrics());
      const editor = fakePeer("edit");
      room.join(editor);
      for (const word of ["a", "b", "c", "d"]) {
        room.receive(editor, updateMessage(textEdit(word)));
        await room.flush();
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(compactCalls).toBe(1);
      expect(store.documents.get("doc")?.updates).toHaveLength(4);

      await vi.advanceTimersByTimeAsync(60_000);
      room.receive(editor, updateMessage(textEdit("e")));
      await room.flush();
      expect(compactCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
