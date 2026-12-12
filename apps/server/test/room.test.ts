import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { Access } from "../src/auth.ts";
import { createMetrics } from "../src/metrics.ts";
import { closeCode, messageType, Room, type Peer } from "../src/room.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { createMemoryStore, waitFor } from "./collab-client.ts";

const options = { flushIntervalMs: 0, compactAfterUpdates: 1000 };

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
    expect(received(reader).filter((type) => type === "sync 1")).toHaveLength(1);
    expect(received(editor, joined)).toEqual([]);
    await tick();
    expect(writes).toHaveLength(1);
    writes[0]!.settle(true);
    await waitFor(() => editor.sent.length > joined);
    expect(received(editor, joined)).toEqual(["sync 1", "sync 1", "saved 1"]);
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
    await waitFor(() => received(first, firstJoined).includes("saved 1") && received(second, secondJoined).includes("saved 1"));
    expect(received(first, firstJoined)).toContain("sync 1");
    expect(received(second, secondJoined)).toContain("sync 1");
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
    const { viewer, elapsed } = await join();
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
      const { room, peer, elapsed } = await send(access);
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
    const { room, flooder, elapsed } = await flood();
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
    const { room, peer, elapsed } = await send();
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
    const elapsed = flood(3_000);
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
