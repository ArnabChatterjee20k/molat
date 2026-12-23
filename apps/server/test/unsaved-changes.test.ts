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
import type { McpOptions } from "../src/mcp.ts";
import { createMetrics, renderMetrics } from "../src/metrics.ts";
import { closeCode, messageType, Room, RoomFailedError, type Peer } from "../src/room.ts";
import { createCollabServer, type CollabServer } from "../src/server.ts";
import { isStorable, maxValueDepth } from "../src/storable-update.ts";
import { createContractStore, createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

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

/**
 * What a value read from a document holds. A shared type or an embedded document is itself an object that
 * leads to the document it is in, whose client id, guid and listeners differ between two copies.
 */
function heldBy(value: unknown): unknown {
  if (value instanceof Y.Doc) return { guid: value.guid, meta: value.meta, gc: value.gc, autoLoad: value.autoLoad, shouldLoad: value.shouldLoad, names: [...value.share.keys()] };
  if (value instanceof Y.Text) return { type: value.constructor.name, delta: value.toDelta().map((op: { insert: unknown }) => ({ ...op, insert: heldBy(op.insert) })) };
  if (value instanceof Y.Map) return { type: value.constructor.name, entries: new Map([...value.entries()].map(([key, each]) => [key, heldBy(each)])) };
  if (value instanceof Y.Array) return { type: value.constructor.name, items: value.toArray().map(heldBy) };
  if (value instanceof Y.XmlElement) return { type: value.constructor.name, name: value.nodeName, attributes: value.getAttributes(), items: value.toArray().map(heldBy) };
  if (value instanceof Y.XmlFragment) return { type: value.constructor.name, items: value.toArray().map(heldBy) };
  return value;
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

const maxClock = Number.MAX_SAFE_INTEGER;
const gc = (encoder: encoding.Encoder, length: number): void => (encoding.writeUint8(encoder, 0), encoding.writeVarUint(encoder, length));
/** An item with text next to another: `info` says on which side (0x84 after it, 0x44 before it). */
function textAfter(encoder: encoding.Encoder, info: number, client: number, clock: number, text: string): void {
  encoding.writeUint8(encoder, info);
  encoding.writeVarUint(encoder, client);
  encoding.writeVarUint(encoder, clock);
  encoding.writeVarString(encoder, text);
}

type WriteStruct = (encoder: encoding.Encoder) => void;
/** An update written by hand: one list per struct, then the deletions. */
function update(structs: [client: number, clock: number, write: WriteStruct][], deletions: [client: number, ranges: [number, number][]][] = []): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, structs.length);
  for (const [client, clock, write] of structs) {
    for (const value of [1, client, clock]) encoding.writeVarUint(encoder, value);
    write(encoder);
  }
  encoding.writeVarUint(encoder, deletions.length);
  for (const [client, ranges] of deletions) for (const value of [client, ranges.length, ...ranges.flat()]) encoding.writeVarUint(encoder, value);
  return encoding.toUint8Array(encoder);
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

  it.each([
    ["its lengths add up past what can be read back", update([[7, 0, (e) => gc(e, maxClock)], [7, maxClock, (e) => gc(e, maxClock)]])],
    ["it deletes past what can be read back", update([], [[7, [[5, maxClock]]]])],
    ["it builds on itself", update([[9, 1, (e) => textAfter(e, 0x44, 9, 1, "x")]])],
    ["it builds on its own later content", update([[9, 1, (e) => textAfter(e, 0x84, 9, 5, "x")]])],
    ["it lists one client twice", update([[7, 0, (e) => gc(e, 4)], [7, 0, (e) => gc(e, 1)]])],
    ["it lists one client twice, the second where the first ended", update([[7, 0, (e) => gc(e, 4)], [7, 4, (e) => gc(e, 1)]])],
    ["it goes between one neighbour and itself", update([[9, 1, (e) => (encoding.writeUint8(e, 0xc4), [9, 0, 9, 0].forEach((value) => encoding.writeVarUint(e, value)), encoding.writeVarString(e, "x"))]])],
    ["it lists deletions out of order", update([], [[7, [[100, 5], [1, 5]]]])],
  ])("is refused, and leaves the room and the store alone, when %s", async (_, bad) => {
    const store = createMemoryStore();
    const room = await Room.load("d", store, options, createMetrics());
    const [sender, other] = [fakePeer("sender"), fakePeer("other")];
    room.join(sender);
    room.join(other);
    room.receive(other, updateMessage(textEdit("good")));
    room.receive(sender, updateMessage(bad));
    expect(sender.closedWith).toBe(closeCode.malformedMessage);
    expect(other.closedWith).toBeNull();
    await room.flush();
    expect(store.documents.get("d")!.updates).toHaveLength(1);
    expect(await storedText(store)).toBe("good");
  });

  it("is refused when it uses an id the document has for other content, which Yjs would skip", async () => {
    const room = await Room.load("d", createMemoryStore(), options, createMetrics());
    const [first, second] = [fakePeer("first"), fakePeer("second")];
    room.join(first);
    room.join(second);
    const [mine, theirs] = ["one", "two"].map((text) => {
      const doc = new Y.Doc();
      doc.clientID = 7;
      doc.getText("body").insert(0, text);
      return Y.encodeStateAsUpdate(doc);
    });
    room.receive(first, updateMessage(mine!));
    room.receive(first, updateMessage(mine!));
    room.receive(second, updateMessage(theirs!));
    expect([first.closedWith, second.closedWith]).toEqual([null, closeCode.malformedMessage]);
    expect(room.doc.getText("body").toString()).toBe("one");
  });

  it.each(["the room is behind the deletion", "someone else removed the block, and the editor typed on in it"])("is taken from an editor that sends its whole state again when %s", async (what) => {
    const room = await Room.load("d", createMemoryStore(), options, createMetrics());
    const [editor, other] = [fakePeer("editor"), fakePeer("other")];
    room.join(editor);
    room.join(other);
    const doc = new Y.Doc();
    doc.getMap<Y.Text>("blocks").set("a", new Y.Text("hello world"));
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(doc)));
    const block = doc.getMap<Y.Text>("blocks").get("a")!;
    if (what.startsWith("the room")) block.delete(2, 3);
    else {
      const theirs = new Y.Doc();
      Y.applyUpdate(theirs, Y.encodeStateAsUpdate(doc));
      theirs.getMap("blocks").delete("a");
      room.receive(other, updateMessage(Y.encodeStateAsUpdate(theirs)));
      block.insert(block.length, "!");
    }
    room.receive(editor, updateMessage(Y.encodeStateAsUpdate(doc)));
    expect(editor.closedWith).toBeNull();
    expect(room.isFailed).toBe(false);
    expect(room.doc.getMap("blocks").toJSON()).toEqual(what.startsWith("the room") ? { a: "he world" } : {});
    await room.close();
  });

  it("doesn't stop the room when it goes on from content that was removed for good", async () => {
    const room = await Room.load("d", createMemoryStore(), options, createMetrics());
    const peer = fakePeer("sender");
    room.join(peer);
    room.receive(peer, updateMessage(update([[7, 0, (e) => gc(e, 3)]])));
    room.receive(peer, updateMessage(update([[7, 0, (e) => (encoding.writeUint8(e, 4), encoding.writeVarUint(e, 1), encoding.writeVarString(e, "body"), encoding.writeVarString(e, "abcde"))]])));
    expect(peer.closedWith).toBeNull();
    expect(room.isFailed).toBe(false);
    expect(Y.getState(room.doc.store, 7)).toBe(5);
    await room.close();
  });

  it("is refused when it puts content the document has somewhere else", async () => {
    const room = await Room.load("d", createMemoryStore(), options, createMetrics());
    const [first, second] = [fakePeer("first"), fakePeer("second")];
    room.join(first);
    room.join(second);
    room.receive(first, updateMessage(update([[7, 0, (e) => (encoding.writeUint8(e, 4), encoding.writeVarUint(e, 1), encoding.writeVarString(e, "body"), encoding.writeVarString(e, "ab"))]])));
    room.receive(first, updateMessage(update([[7, 2, (e) => textAfter(e, 0x84, 7, 1, "cd")]])));
    // Split where Yjs would, it is the same.
    room.receive(first, updateMessage(update([[7, 3, (e) => textAfter(e, 0x84, 7, 2, "d")]])));
    expect(first.closedWith).toBeNull();
    room.receive(second, updateMessage(update([[7, 2, (e) => textAfter(e, 0x44, 7, 0, "cd")]])));
    expect(second.closedWith).toBe(closeCode.malformedMessage);
    expect(room.doc.getText("body").toString()).toBe("abcd");
  });

  it("allows deeper values than the editor writes", () => {
    // A mark value or an embed wraps attributes of the deepest allowed kind in up to three levels.
    expect(maxValueDepth).toBeGreaterThan(jsonLimits.depth + 3);
  });

  it("is found in time linear in the update", () => {
    const wide = itemUpdate(contentTag.embed, (e) => encoding.writeVarString(e, `[${"[],".repeat(300_000)}[]]`));
    const deep = itemUpdate(contentTag.embed, (e) => encoding.writeVarString(e, lists(300_000)));
    const updates = [wide, deep].map((update) => [update, Y.decodeUpdate(update)] as const);
    expect(updates.map((both) => isStorable(...both))).toEqual([true, false]);
    const start = performance.now();
    updates.map((both) => isStorable(...both));
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });
});

describe("an update that waits for another", () => {
  const typed = (client: number, clock: number, text: string) =>
    clock === 0 ? itemUpdateOf(client, text) : update([[client, clock, (e) => textAfter(e, 0x84, client, clock - 1, text)]]);
  function itemUpdateOf(client: number, text: string): Uint8Array {
    const doc = new Y.Doc();
    doc.clientID = client;
    doc.getText("body").insert(0, text);
    return Y.encodeStateAsUpdate(doc);
  }

  it("closes nobody for good when it can't be applied on its turn, and the document opens without it", async () => {
    const store = createMemoryStore({ leavesRows: true });
    const metrics = createMetrics();
    const room = await Room.load("d", store, options, metrics);
    const [waiter, editor] = [fakePeer("waiter"), fakePeer("editor")];
    room.join(waiter);
    room.join(editor);
    // Lists nested so deep that Yjs can't delete them, after an edit the editor has yet to make.
    const depth = 20_000;
    const late = encoding.createEncoder();
    for (const value of [1, depth, 7, 1]) encoding.writeVarUint(late, value);
    for (let level = 0; level < depth; level++) {
      encoding.writeUint8(late, 7);
      if (level === 0) encoding.writeVarUint(late, 1), encoding.writeVarString(late, "lists");
      else for (const value of [0, 7, level]) encoding.writeVarUint(late, value);
      encoding.writeVarUint(late, 0);
    }
    for (const value of [1, 7, 1, 1, 1]) encoding.writeVarUint(late, value);
    room.receive(waiter, updateMessage(encoding.toUint8Array(late)));
    expect(waiter.closedWith).toBeNull();
    await room.flush();

    room.receive(editor, updateMessage(typed(7, 0, "x")));
    expect(room.isFailed).toBe(true);
    expect([waiter.closedWith, editor.closedWith]).toEqual([closeCode.internalError, closeCode.internalError]);
    await room.close();

    // Whatever comes next, the document stays open and the row stays stored.
    const again = await Room.load("d", store, { ...options, compactAfterUpdates: 1 }, metrics);
    expect(again.doc.getText("body").toString()).toBe("x");
    expect(metrics.storedUpdatesSetAside).toBe(1);
    const back = fakePeer("editor");
    again.join(back);
    again.receive(back, updateMessage(typed(8, 0, "y")));
    expect(back.closedWith).toBeNull();
    await again.close();
    expect(store.snapshotsWritten).toBeGreaterThan(0);
    expect(store.documents.get("d")!.updates).toHaveLength(1);
    expect((await storedText(store)).length).toBe(2);
  });

  it("is refused past the number a room holds, without holding up anyone else", async () => {
    const store = createMemoryStore();
    const room = await Room.load("d", store, { ...options, flushIntervalMs: 60_000 }, createMetrics());
    const [waiter, editor] = [fakePeer("waiter"), fakePeer("editor")];
    room.join(waiter);
    room.join(editor);
    let sent = 0;
    // The reverse of the order they fit in.
    for (; waiter.closedWith === null && sent < 5000; sent++) room.receive(waiter, updateMessage(typed(9, 5000 - sent, "w")));
    expect(sent).toBe(257);
    expect(waiter.closedWith).toBe(closeCode.rateLimited);
    room.receive(editor, updateMessage(typed(8, 0, "fine")));
    expect(editor.closedWith).toBeNull();

    const missing = "m".repeat(5000 - 256 + 1);
    const start = performance.now();
    room.receive(editor, updateMessage(typed(9, 0, missing)));
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
    expect(room.doc.getText("body").toString().replace("fine", "")).toBe(missing + "w".repeat(256));
    await room.close();
    expect((await storedText(store)).length).toBe(5005);
  });
});

describe("deletions that wait for what they delete", () => {
  it("cost an edit little, however many there are, and are applied once it is all there", async () => {
    const room = await Room.load("d", createMemoryStore(), { ...options, flushIntervalMs: 60_000 }, createMetrics());
    const [waiter, editor] = [fakePeer("waiter"), fakePeer("editor")];
    room.join(waiter);
    room.join(editor);
    const singles = Array.from({ length: 1000 }, (_, index): [number, number] => [100 + index * 2, 1]);
    for (let index = 0; index < 255; index++) room.receive(waiter, updateMessage(update([], [[7, [[0, 90 - (index % 50)], ...singles]]])));
    expect(waiter.closedWith).toBeNull();

    const doc = new Y.Doc();
    doc.clientID = 7;
    const typed: Uint8Array[] = [];
    doc.on("update", (change: Uint8Array) => typed.push(change));
    for (let index = 0; index < 40; index++) doc.getText("body").insert(index, "x");
    const start = performance.now();
    for (const change of typed.splice(0)) room.receive(editor, updateMessage(change));
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());

    doc.getText("body").insert(40, "y".repeat(3000));
    room.receive(editor, updateMessage(typed[0]!));
    expect(room.doc.getText("body").length).toBe(3040 - 90 - 1000);
    await room.close();
  });
});

describe("a stored update that can't be used", () => {
  const damaged: Record<string, Uint8Array[]> = {
    "can't be decoded": [new Uint8Array([200, 1, 7])],
    "is longer than can be read back": [update([[7, 0, (e) => gc(e, maxClock)], [7, maxClock, (e) => gc(e, maxClock)]])],
    "builds on itself": [update([[9, 1, (e) => textAfter(e, 0x44, 9, 1, "x")]]), update([[9, 0, (e) => gc(e, 1)]])],
    "makes Yjs stop halfway": [Object.values(nestedLists(20_000)).reduce((a, b) => Y.mergeUpdates([a, b]))],
  };
  for (const [what, rows] of Object.entries(damaged)) {
    it(`is set aside and kept when it ${what}, and the document opens with the rest`, async () => {
      const store = createMemoryStore({ leavesRows: true });
      await store.appendUpdate("d", textEdit("before "));
      for (const row of rows) await store.appendUpdate("d", row);
      await store.appendUpdate("d", textEdit("after "));
      const metrics = createMetrics();
      const room = await Room.load("d", store, { ...options, compactAfterUpdates: 1, maxDocumentBytes: 1024 * 1024 }, metrics);
      expect(metrics.storedUpdatesSetAside).toBe(1);
      expect(renderMetrics(metrics, { rooms: 0, connections: 0 })).toContain("molat_stored_updates_set_aside_total 1");
      expect(await room.edit("agent", 0, (doc) => doc.getText("body").insert(0, "new "))).toEqual({ isApplied: true, isSaved: true });
      await room.close();
      // The snapshot has everything else, and the row is still there.
      expect(store.snapshotsWritten).toBeGreaterThan(0);
      expect(store.documents.get("d")!.updates).toEqual([rows[0]]);
      const text = await storedText(store);
      for (const part of ["before ", "after ", "new "]) expect(text).toContain(part);
    });
  }
});

describe("a document with many updates that can't be used", () => {
  it("takes no more updates that have to wait, and still takes the others", async () => {
    const store = createMemoryStore();
    for (let index = 0; index < 256; index++) await store.appendUpdate("d", new Uint8Array([200, 1, index % 100, index >> 7]));
    const room = await Room.load("d", store, { ...options, flushIntervalMs: 60_000 }, createMetrics());
    const [waiter, editor] = [fakePeer("waiter"), fakePeer("editor")];
    room.join(waiter);
    room.join(editor);
    room.receive(waiter, updateMessage(update([[7, 5, (e) => textAfter(e, 0x84, 7, 4, "x")]])));
    expect(waiter.closedWith).toBe(closeCode.rateLimited);
    room.receive(editor, updateMessage(textEdit("fine")));
    expect(editor.closedWith).toBeNull();
    expect(room.doc.getText("body").toString()).toBe("fine");
    await room.close();
  });
});

describe("a store with only the required methods", () => {
  const edits = (() => {
    const doc = new Y.Doc();
    doc.clientID = 7;
    const updates: Uint8Array[] = [];
    doc.on("update", (change: Uint8Array) => updates.push(change));
    for (const text of ["one ", "two ", "three ", "four "]) doc.getText("body").insert(doc.getText("body").length, text);
    return updates;
  })();
  const options = { flushIntervalMs: 60_000, compactAfterUpdates: 1, encodeIntervalMs: 0 };

  it("loses nothing that was confirmed, wherever it crashes while updates wait", async () => {
    /** The server runs until the store crashes, starts again, and gets the rest. Returns how many steps the store took. */
    async function runWithCrash(crashAfter: number): Promise<number> {
      const store = createContractStore();
      store.crashAfter(crashAfter);
      let room = await Room.load("d", store, options, createMetrics());
      const peer = Object.assign(fakePeer("editor"), { wantsSavedCount: true });
      room.join(peer);
      const stored: Uint8Array[] = [];
      // The first one is missing, so all of these wait. Then other edits, each with a snapshot.
      for (const change of [edits[3]!, edits[1]!, textEdit("other "), edits[2]!, textEdit("last ")]) {
        room.receive(peer, updateMessage(change));
        await room.flush().catch(() => {});
        if (store.hasCrashed) break;
        stored.push(change);
      }
      const steps = store.steps;
      store.recover();
      room = await Room.load("d", store, options, createMetrics());
      const back = fakePeer("editor");
      room.join(back);
      room.receive(back, updateMessage(edits[0]!));
      expect(back.closedWith).toBeNull();
      await room.close();
      const text = await storedText(store);
      // What waits shows once everything before it is there.
      const waited = [edits[1]!, edits[2]!, edits[3]!].map((change) => stored.includes(change));
      let expected = "one ";
      for (const [index, word] of ["two ", "three ", "four "].entries()) {
        if (!waited[index]) break;
        expected += word;
      }
      expect(text).toContain(expected);
      if (stored.length >= 3) expect(text).toContain("other ");
      // Whatever still waits is stored too, and completes when the editor sends the rest.
      const last = await Room.load("d", store, options, createMetrics());
      const again = fakePeer("editor");
      last.join(again);
      for (const [index, change] of edits.entries()) if (index > 0 && !waited[index - 1]) last.receive(again, updateMessage(change));
      expect(last.doc.getText("body").toString()).toContain("one two three four ");
      await last.close();
      return steps;
    }
    const steps = await runWithCrash(1000);
    expect(steps).toBeGreaterThan(15);
    for (let crashAfter = 0; crashAfter <= steps; crashAfter++) await runWithCrash(crashAfter);
  });

  it("keeps its rows, without a snapshot, while one of them can't be used", async () => {
    const store = createContractStore();
    const { build, remove } = nestedLists(20_000);
    const row = Y.mergeUpdates([build, remove]);
    await store.appendUpdate("d", textEdit("before "));
    await store.appendUpdate("d", row);
    const metrics = createMetrics();
    const room = await Room.load("d", store, options, metrics);
    expect(await room.edit("agent", 0, (doc) => doc.getText("body").insert(0, "new "))).toEqual({ isApplied: true, isSaved: true });
    await room.close();
    const stored = await store.load("d");
    expect(stored.snapshot).toBeNull();
    expect(stored.updates).toContainEqual(row);
    expect(await storedText(store)).toBe("new before ");
  });
});

describe("a restore", () => {
  it("doesn't report success while an earlier edit it builds on is not stored", async () => {
    const store = createMemoryStore();
    const append = store.appendUpdate.bind(store);
    let writes = 0;
    let failFirst = (): void => {};
    store.appendUpdate = async (documentId, change) => {
      if (writes++ === 0) await new Promise<void>((_, reject) => (failFirst = () => reject(new Error("storage down"))));
      else await append(documentId, change);
    };
    const room = await Room.load("d", store, { ...options, flushIntervalMs: 60_000 }, createMetrics());
    const first = room.edit("agent", 0, (doc) => doc.getText("body").insert(0, "one"));
    await waitFor(() => writes === 1);
    const restored = room.restore(textEdit("older"));
    failFirst();
    expect((await first).isSaved).toBe(false);
    await expect(restored).rejects.toThrow("not stored yet");
    await room.flush();
    await room.close();
    expect(await storedText(store)).toBe("older");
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
    const contentOf = (doc: Y.Doc) => [doc.getText("body"), doc.getMap("map"), doc.getArray("list")].map(heldBy);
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
      {
        numRuns: propertyRuns(),
        // These bytes turn the text "abc" into an array, which the text then holds.
        examples: [[0, [{ at: 1996096908, byte: 0 }, { at: 1689056604, byte: 135 }]]],
      },
    );
  });

  it("is compared by what the shared types and documents in it hold", () => {
    const withValue = (make: () => unknown): unknown => {
      const doc = new Y.Doc();
      doc.getText("body").insertEmbed(0, make() as object);
      return heldBy(doc.getText("body"));
    };
    const array = (...items: number[]) => () => Y.Array.from(items);
    const text = (content: string) => () => new Y.Text(content);
    const element = (name: string) => () => new Y.XmlElement(name);
    const embedded = (guid: string) => () => new Y.Doc({ guid });
    for (const [one, other] of [[array(1), array(2)], [text("a"), text("b")], [element("a"), element("b")], [embedded("a"), embedded("b")]] as const) {
      expect(withValue(one)).toEqual(withValue(one));
      expect(withValue(one)).not.toEqual(withValue(other));
    }
    expect(withValue(array())).not.toEqual(withValue(text("")));
  });
});

describe("on the server", () => {
  let server: CollabServer | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = undefined;
  });

  async function start(store: DocumentStore, mcp: McpOptions = {}): Promise<string> {
    server = createCollabServer({
      store,
      authorize: async () => ({ actor: "alice", access: "edit" }),
      flushIntervalMs: 5,
      compactAfterUpdates: 1000,
      maxMessageBytes: 1024 * 1024,
      encodeIntervalMs: 0,
      mcp,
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

  it("answers an agent when the document can't open because its last edits can't be stored", async () => {
    const store = createMemoryStore();
    const append = store.appendUpdate.bind(store);
    let isDown = true;
    store.appendUpdate = async (documentId, update) => {
      if (isDown) throw new Error("storage down");
      await append(documentId, update);
    };
    const base = await start(store, { documentWaitMs: 200 });
    const edit = Room.prototype.edit;
    vi.spyOn(Room.prototype, "edit").mockImplementationOnce(function (this: Room, origin, growth) {
      this.doc.getText("other").insert(0, "good");
      return edit.call(this, origin, growth, insertUnencodable);
    });
    await insertAsAgent(base);
    const response = await fetch(`http://${base}/mcp/d`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_document", arguments: {} } }),
    });
    expect(((await response.json()) as any).result.structuredContent.error.code).toBe("document_unavailable");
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
