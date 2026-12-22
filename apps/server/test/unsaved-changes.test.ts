// Every way a change can be in a room's document without being stored: it is refused first, or the room says so and
// starts again from what is stored.
import fc from "fast-check";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { jsonLimits } from "@molat/sync";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import type { DocumentStore } from "../src/document-store.ts";
import { createMetrics, renderMetrics } from "../src/metrics.ts";
import { closeCode, messageType, Room, RoomFailedError, type Peer } from "../src/room.ts";
import { createCollabServer, type CollabServer } from "../src/server.ts";
import { isStorable, maxValueDepth } from "../src/storable-update.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const options = { flushIntervalMs: 0, compactAfterUpdates: 1000, encodeIntervalMs: 0 };

function fakePeer(actor: string) {
  const peer = {
    authorization: { actor, access: "edit" },
    sent: [] as Uint8Array[],
    closedWith: null as number | null,
    send(message: Uint8Array): void {
      peer.sent.push(message);
    },
    close(code: number): void {
      peer.closedWith = code;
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

/** An update that adds `text` at the start of the document's `body`. */
function textEdit(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("body").insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

/** What a new room finds in the store. */
async function storedText(store: DocumentStore): Promise<string> {
  const room = await Room.load("d", store, options, createMetrics());
  const text = room.doc.getText("body").toString();
  await room.close();
  return text;
}

const contentTag = { json: 2, embed: 5, format: 6, any: 8, subdocument: 9 } as const;

/** An update with one item in the root `body`: its content is written by `write`, at `clock` of client 7. */
function itemUpdate(tag: number, write: (encoder: encoding.Encoder) => void, clock = 0): Uint8Array {
  const encoder = encoding.createEncoder();
  for (const value of [1, 1, 7, clock]) encoding.writeVarUint(encoder, value);
  encoding.writeUint8(encoder, tag);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarString(encoder, "body");
  write(encoder);
  encoding.writeVarUint(encoder, 0);
  return encoding.toUint8Array(encoder);
}

const lists = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
function writeAnyLists(encoder: encoding.Encoder, depth: number): void {
  for (let level = 1; level < depth; level++) {
    encoding.writeUint8(encoder, 117);
    encoding.writeVarUint(encoder, 1);
  }
  encoding.writeUint8(encoder, 117);
  encoding.writeVarUint(encoder, 0);
}

/** For each kind of value, an update holding one nested `depth` levels. */
const nestedValue: Record<string, (depth: number, clock?: number) => Uint8Array> = {
  "mark value": (depth, clock) => itemUpdate(contentTag.format, (e) => (encoding.writeVarString(e, "k"), encoding.writeVarString(e, lists(depth))), clock),
  embed: (depth, clock) => itemUpdate(contentTag.embed, (e) => encoding.writeVarString(e, lists(depth)), clock),
  "JSON value": (depth, clock) => itemUpdate(contentTag.json, (e) => (encoding.writeVarUint(e, 1), encoding.writeVarString(e, lists(depth))), clock),
  attribute: (depth, clock) => itemUpdate(contentTag.any, (e) => (encoding.writeVarUint(e, 1), writeAnyLists(e, depth)), clock),
  "subdocument option": (depth, clock) =>
    itemUpdate(contentTag.subdocument, (e) => {
      encoding.writeVarString(e, "guid");
      encoding.writeUint8(e, 118);
      encoding.writeVarUint(e, 1);
      encoding.writeVarString(e, "meta");
      writeAnyLists(e, depth);
    }, clock),
};

/** A change Yjs applies and then can't encode, made on the document itself so nothing checks it first. */
function insertUnencodable(doc: Y.Doc): void {
  let value: unknown = [];
  for (let level = 0; level < 20_000; level++) value = [value];
  doc.getText("body").insertEmbed(0, { value });
}

/** Lists nested `depth` deep in the root `lists`, and an update that deletes the outermost: Yjs deletes with recursion. */
function nestedLists(depth: number): { build: Uint8Array; remove: Uint8Array } {
  const doc = new Y.Doc();
  let list = doc.getArray<unknown>("lists");
  doc.transact(() => {
    for (let level = 0; level < depth; level++) {
      const inner = new Y.Array<unknown>();
      list.insert(0, [inner]);
      list = inner;
    }
  });
  const encoder = encoding.createEncoder();
  for (const value of [0, 1, doc.clientID, 1, 0, 1]) encoding.writeVarUint(encoder, value);
  return { build: Y.encodeStateAsUpdate(doc), remove: encoding.toUint8Array(encoder) };
}

describe("a change that could not be stored", () => {
  for (const [kind, update] of Object.entries(nestedValue)) {
    it(`is refused before it is applied: a ${kind} nested too deep`, async () => {
      const store = createMemoryStore();
      const metrics = createMetrics();
      const room = await Room.load("d", store, options, metrics);
      const [sender, other] = [fakePeer("sender"), fakePeer("other")];
      room.join(sender);
      room.join(other);
      room.receive(sender, updateMessage(update(maxValueDepth + 1)));
      expect(sender.closedWith).toBe(closeCode.malformedMessage);
      expect(metrics.messagesRejected.get("unstorable-update")).toBe(1);

      // One that has to wait for an earlier part would be applied later, with that part.
      const second = fakePeer("sender");
      room.join(second);
      room.receive(second, updateMessage(update(maxValueDepth + 1, 1)));
      expect(second.closedWith).toBe(closeCode.malformedMessage);
      expect(room.doc.store.pendingStructs).toBeNull();

      const third = fakePeer("sender");
      room.join(third);
      room.receive(third, updateMessage(update(maxValueDepth)));
      expect(third.closedWith).toBeNull();
      expect(other.closedWith).toBeNull();
      const sent = other.sent.length;
      room.receive(third, updateMessage(textEdit("good")));
      expect(other.sent.length).toBe(sent + 1);
      expect(await room.edit("agent", 0, (doc) => doc.getText("body").insert(0, "agent "))).toEqual({ isApplied: true, isSaved: true });
      await room.close();
      expect(metrics.roomsFailed).toBe(0);
      expect(await storedText(store)).toContain("agent ");
      expect(await storedText(store)).toContain("good");
    });
  }

  it("is refused for an empty struct and for a subdocument whose id is not text", async () => {
    const emptyDeletion = itemUpdate(1, (e) => encoding.writeVarUint(e, 0));
    const withoutId = itemUpdate(contentTag.subdocument, (e) => (encoding.writeVarString(e, "guid"), encoding.writeAny(e, { guid: null })));
    for (const update of [emptyDeletion, withoutId]) {
      const room = await Room.load("d", createMemoryStore(), options, createMetrics());
      const peer = fakePeer("sender");
      room.join(peer);
      room.receive(peer, updateMessage(update));
      expect(peer.closedWith).toBe(closeCode.malformedMessage);
      expect(room.isFailed).toBe(false);
      await room.close();
    }
  });

  it("allows deeper values than the editor writes", () => {
    // A mark value or an embed wraps attributes of the deepest allowed kind in up to three levels.
    expect(maxValueDepth).toBeGreaterThan(jsonLimits.depth + 3);
  });

  it("is found in time linear in the update", () => {
    const wide = itemUpdate(contentTag.embed, (e) => encoding.writeVarString(e, `[${"[],".repeat(300_000)}[]]`));
    const deep = itemUpdate(contentTag.embed, (e) => encoding.writeVarString(e, lists(300_000)));
    const structs = [wide, deep].map((update) => Y.decodeUpdate(update).structs);
    expect(structs.map(isStorable)).toEqual([true, false]);
    const start = performance.now();
    structs.map(isStorable);
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });
});

describe("a room that can't store a change it holds", () => {
  it("fails the edit, closes its peers to retry, and keeps every edit from before", async () => {
    const store = createMemoryStore();
    const metrics = createMetrics();
    const room = await Room.load("d", store, { ...options, flushIntervalMs: 60_000, compactAfterUpdates: 1 }, metrics);
    const onFailed = vi.fn();
    room.onFailed = onFailed;
    const peer = fakePeer("other");
    room.join(peer);
    room.receive(peer, updateMessage(textEdit("not written yet")));

    await expect(room.edit("agent", 0, insertUnencodable)).rejects.toThrow(RoomFailedError);
    expect(peer.closedWith).toBe(closeCode.internalError);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(metrics.roomsFailed).toBe(1);
    expect(renderMetrics(metrics, { rooms: 0, connections: 0 })).toContain("molat_rooms_failed_total 1");
    // Yjs reports no change of this document any more, so nothing may be taken in or called saved.
    await expect(room.edit("agent", 0, (doc) => doc.getText("body").insert(0, "later"))).rejects.toThrow(RoomFailedError);
    await expect(room.restore(textEdit("older"))).rejects.toThrow(RoomFailedError);
    expect(() => room.join(fakePeer("late"))).toThrow(RoomFailedError);
    await room.close();
    // Not from a snapshot of the document it could not encode.
    expect(store.snapshotsWritten).toBe(0);
    expect(await storedText(store)).toBe("not written yet");
  });

  it("closes the sender for good when Yjs can't finish its update, and the others to retry", async () => {
    const store = createMemoryStore();
    const room = await Room.load("d", store, options, createMetrics());
    const { build, remove } = nestedLists(20_000);
    const [sender, other] = [fakePeer("sender"), fakePeer("other")];
    room.join(sender);
    room.join(other);
    room.receive(other, updateMessage(textEdit("good")));
    room.receive(sender, updateMessage(build));
    expect(sender.closedWith).toBeNull();
    room.receive(sender, updateMessage(remove));
    expect(sender.closedWith).toBe(closeCode.malformedMessage);
    expect(other.closedWith).toBe(closeCode.internalError);
    await room.close();
    expect(await storedText(store)).toBe("good");
  });

  it("stores and sends a change whose listener throws, then starts again", async () => {
    const store = createMemoryStore();
    const room = await Room.load("d", store, options, createMetrics());
    const [sender, other] = [fakePeer("sender"), fakePeer("other")];
    room.join(sender);
    room.join(other);
    room.doc.on("update", () => {
      throw new Error("listener failed");
    });
    const sent = other.sent.length;
    room.receive(sender, updateMessage(textEdit("kept")));
    expect(other.sent.length).toBe(sent + 1);
    expect(room.isFailed).toBe(true);
    await room.close();
    expect(await storedText(store)).toBe("kept");
  });

  it("stores a change it can't send, and closes only the peer that missed it", async () => {
    const store = createMemoryStore();
    const room = await Room.load("d", store, options, createMetrics());
    const [broken, other] = [fakePeer("broken"), fakePeer("other")];
    room.join(broken);
    room.join(other);
    broken.send = () => {
      throw new Error("send failed");
    };
    const sent = other.sent.length;
    expect(await room.edit("agent", 0, (doc) => doc.getText("body").insert(0, "sent"))).toEqual({ isApplied: true, isSaved: true });
    expect(broken.closedWith).toBe(closeCode.internalError);
    expect(other.sent.length).toBe(sent + 1);
    expect(room.isFailed).toBe(false);
    await room.close();
    expect(await storedText(store)).toBe("sent");
  });

  it("starts again when it can't encode the document for a peer", async () => {
    const room = await Room.load("d", createMemoryStore(), options, createMetrics());
    const peer = fakePeer("reader");
    room.join(peer);
    // As a document stored before such values were refused does: it loads, and can't be encoded.
    room.doc.store.clients.set(9, [{ id: { client: 9, clock: 0 }, length: 1, write: () => { throw new Error("not encodable"); } } as never]);
    const request = encoding.createEncoder();
    encoding.writeVarUint(request, messageType.sync);
    syncProtocol.writeSyncStep1(request, new Y.Doc());
    room.receive(peer, encoding.toUint8Array(request));
    await waitFor(() => room.isFailed);
    expect(peer.closedWith).toBe(closeCode.internalError);
    await room.close();
  });

  it("doesn't call an edit saved while an earlier one it builds on is not", async () => {
    const memory = createMemoryStore();
    const settle: ((isStored: boolean) => void)[] = [];
    const store: DocumentStore = {
      ...memory,
      appendUpdate: (documentId, update) =>
        new Promise<void>((resolve, reject) => {
          settle.push((isStored) => (isStored ? void memory.appendUpdate(documentId, update).then(resolve) : reject(new Error("storage down"))));
        }),
    };
    const room = await Room.load("d", store, { ...options, flushIntervalMs: 60_000 }, createMetrics());
    const first = room.edit("agent", 0, (doc) => doc.getText("body").insert(0, "one"));
    const second = room.edit("agent", 0, (doc) => doc.getText("body").insert(3, " two"));
    await waitFor(() => settle.length === 1);
    settle[0]!(false);
    await waitFor(() => settle.length === 2);
    settle[1]!(true);
    expect(await first).toEqual({ isApplied: true, isSaved: false });
    expect(await second).toEqual({ isApplied: true, isSaved: false });
    const third = room.edit("agent", 0, (doc) => doc.getText("body").insert(7, " three"));
    await waitFor(() => settle.length === 3);
    settle[2]!(true);
    expect(await third).toEqual({ isApplied: true, isSaved: true });
    await room.close();
    expect(await storedText(memory)).toBe("one two three");
  });

  it("holds what is stored, whatever bytes a peer sends", async () => {
    const base = new Y.Doc();
    base.clientID = 1;
    const text = base.getText("body");
    text.insert(0, "hello world");
    text.format(2, 3, { bold: { by: [1] } });
    base.getMap("map").set("a", { list: [1, 2] });
    base.getArray("list").insert(0, [1, "x", new Y.Map()]);
    const snapshot = Y.encodeStateAsUpdate(base);
    const updates: Uint8Array[] = [];
    base.on("update", (update: Uint8Array) => updates.push(update));
    text.insert(3, "abc");
    text.delete(1, 4);
    text.insertEmbed(2, { i: 1 });
    base.getMap("map").set("a", new Y.Text("zz"));
    base.getArray("list").delete(0, 2);
    const contentOf = (doc: Y.Doc) => [doc.getText("body").toDelta(), doc.getMap("map").toJSON(), doc.getArray("list").toJSON()];
    const change = fc.record({ at: fc.nat(), byte: fc.oneof(fc.nat(11), fc.nat(255)) });
    await fc.assert(
      fc.asyncProperty(fc.nat(updates.length - 1), fc.array(change, { minLength: 1, maxLength: 3 }), async (index, changes) => {
        const store = createMemoryStore();
        store.documents.set("d", { snapshot, snapshotVersion: 1, updates: [] });
        const room = await Room.load("d", store, { ...options, flushIntervalMs: 60_000 }, createMetrics());
        const peer = fakePeer("sender");
        room.join(peer);
        const update = updates[index]!.slice();
        for (const { at, byte } of changes) update[at % update.length] = byte;
        room.receive(peer, updateMessage(update));
        if (!room.isFailed) {
          await room.flush();
          const again = new Y.Doc();
          Y.applyUpdate(again, snapshot);
          for (const stored of store.documents.get("d")!.updates) Y.applyUpdate(again, stored);
          expect(contentOf(room.doc)).toEqual(contentOf(again));
        }
        await room.close();
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("on the server", () => {
  let server: CollabServer | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = undefined;
  });

  async function start(store: DocumentStore): Promise<string> {
    server = createCollabServer({
      store,
      authorize: async () => ({ actor: "alice", access: "edit" }),
      flushIntervalMs: 5,
      compactAfterUpdates: 1000,
      maxMessageBytes: 1024 * 1024,
      encodeIntervalMs: 0,
      mcp: {},
    });
    return `127.0.0.1:${(await server.listen(0, "127.0.0.1")).port}`;
  }

  const paragraph = { type: "paragraph", content: [{ text: "from an agent" }] };
  async function insertAsAgent(base: string): Promise<{ isError?: boolean; structuredContent: any }> {
    const call = async (name: string, args: unknown) => {
      const response = await fetch(`http://${base}/mcp/d`, {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return ((await response.json()) as { result: { isError?: boolean; structuredContent: any } }).result;
    };
    const { rootHash } = (await call("read_document", {})).structuredContent;
    return call("insert_blocks", { at: { parentId: null, index: 0 }, blocks: [paragraph], expectedBlocks: { $root: rootHash } });
  }

  it("loads the document again after a room fails, and takes the edits an editor made meanwhile", async () => {
    const store = createMemoryStore();
    const base = await start(store);
    const url = `ws://${base}/collab/d?token=t`;
    const editor = new TestClient(url);
    await editor.synced;
    editor.doc.getText("body").insert(0, "before");
    await waitFor(() => (store.documents.get("d")?.updates.length ?? 0) > 0);

    const { build, remove } = nestedLists(20_000);
    const sender = new TestClient(url);
    await sender.synced;
    sender.send(updateMessage(build));
    sender.send(updateMessage(remove));
    expect((await sender.closed).code).toBe(closeCode.malformedMessage);
    expect((await editor.closed).code).toBe(closeCode.internalError);
    editor.doc.getText("body").insert(6, " and after");

    // What a client does on reconnect: it sends what it has, and gets what is stored.
    const reconnected = new TestClient(url);
    await reconnected.synced;
    expect(reconnected.doc.getText("body").toString()).toBe("before");
    reconnected.send(updateMessage(Y.encodeStateAsUpdate(editor.doc)));
    const reader = new TestClient(url);
    await waitFor(() => reader.doc.getText("body").toString() === "before and after");
    const reply = await insertAsAgent(base);
    expect(reply.structuredContent.saved).toBe(true);
    expect(server!.metrics.roomsFailed).toBe(1);
    await Promise.all([reconnected.close(), reader.close()]);
  });

  it("tells an agent that its edit is not stored while storage is down, and stores it later", async () => {
    const store = createMemoryStore();
    const append = store.appendUpdate.bind(store);
    let isDown = true;
    store.appendUpdate = async (documentId, update) => {
      if (isDown) throw new Error("storage down");
      await append(documentId, update);
    };
    const base = await start(store);
    const reply = await insertAsAgent(base);
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent.error).toMatchObject({ code: "not_saved", details: { opCount: 1, blocks: [{ type: "paragraph" }] } });
    expect(server!.metrics.persistFailures).toBeGreaterThan(0);
    isDown = false;
    await waitFor(() => (store.documents.get("d")?.updates.length ?? 0) > 0);
  });

  it("tells an agent when the document fails on its edit, and works for the next call", async () => {
    const base = await start(createMemoryStore());
    const edit = Room.prototype.edit;
    vi.spyOn(Room.prototype, "edit").mockImplementationOnce(function (this: Room, origin, growth) {
      return edit.call(this, origin, growth, insertUnencodable);
    });
    const failed = await insertAsAgent(base);
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent.error.code).toBe("document_unavailable");
    expect((await insertAsAgent(base)).structuredContent.saved).toBe(true);
  });
});
