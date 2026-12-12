// Updates whose JSON nests deeper than Yjs can encode again are refused at intake, so one client
// can't leave the room's document unencodable for everyone else (#127).
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { describe, expect, it } from "vitest";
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
