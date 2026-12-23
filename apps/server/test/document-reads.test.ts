import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { defaultSchemaSpec, type Block, type Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "@molat/sync";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { createDocumentReads, freezeAndMeasure } from "../src/document-reads.ts";
import { createMetrics } from "../src/metrics.ts";
import { Room } from "../src/room.ts";
import { createMemoryStore } from "./collab-client.ts";

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });

function write(ydoc: Y.Doc, ops: Operation[]): void {
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  binding.applyOperations(ops);
  binding.destroy();
}

const insert = (block: Block, index = 0): Operation => ({ type: "insert_block", parentId: null, index, block });

async function roomWith(id: string, blocks: Block[]): Promise<Room> {
  const options = { flushIntervalMs: 60_000, compactAfterUpdates: 1000, maxDocumentBytes: 8 * 1024 * 1024 };
  const room = await Room.load(id, createMemoryStore(), options, createMetrics());
  write(room.doc, blocks.map((block, index) => insert(block, index)));
  return room;
}

function readsCounted(maxKeptBytes = 1024 * 1024) {
  let count = 0;
  const reads = createDocumentReads({ schema: defaultSchemaSpec, maxKeptBytes, onRead: () => count++ });
  return { read: (room: Room) => reads.read(room), count: () => count };
}

describe("documents kept for agents", () => {
  it("logs once which stored blocks can't be shown because of their id", async () => {
    const room = await roomWith("d", [paragraph("a", "one")]);
    room.doc.getMap("blocks").set("$x", new Y.Map(Object.entries({ type: "horizontal_rule", kind: "atom", parent: null, order: "a5" })));
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const reads = readsCounted();
      expect(reads.read(room).blocks.map((block) => block.id)).toEqual(["a"]);
      write(room.doc, [insert(paragraph("b", "two"), 1)]);
      reads.read(room);
      const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(lines).toMatchObject([{ level: "warn", event: "document.blocks_left_out", documentId: "d", count: 1, ids: ["$x"] }]);
    } finally {
      log.mockRestore();
    }
  });

  it("reads an unchanged document once, and again after each change", async () => {
    const room = await roomWith("d", [paragraph("a", "one")]);
    const reads = readsCounted();
    const first = reads.read(room);
    expect(first).toEqual(readDoc(room.doc, defaultSchemaSpec));
    expect(reads.read(room)).toBe(first);
    expect(reads.count()).toBe(1);

    write(room.doc, [insert(paragraph("b", "two"), 1)]);
    expect(reads.read(room).blocks.map((block) => block.id)).toEqual(["a", "b"]);
    write(room.doc, [{ type: "remove_block", blockId: "a" }]);
    expect(reads.read(room).blocks.map((block) => block.id)).toEqual(["b"]);
    expect(reads.count()).toBe(3);
    // What was given before the changes is left as it was.
    expect(first.blocks.map((block) => block.id)).toEqual(["a"]);
    await room.close();
  });

  it("is current after a restore", async () => {
    const room = await roomWith("d", [paragraph("a", "old")]);
    const state = Y.encodeStateAsUpdate(room.doc);
    write(room.doc, [insert(paragraph("b", "new"))]);
    const reads = readsCounted();
    expect(reads.read(room).blocks).toHaveLength(2);
    await room.restore(state);
    expect(reads.read(room).blocks).toHaveLength(1);
    await room.close();
  });

  it("gives a value no caller can change, at any depth", async () => {
    const table = { id: "c", type: "chart", attrs: { csv: "a,b\n1,2", spec: { y: ["b"] } } } as Block;
    const room = await roomWith("d", [{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("p", "text")] }] }, table]);
    const doc = readsCounted().read(room) as any;
    for (const change of [
      () => doc.blocks.push(paragraph("x", "x")),
      () => (doc.blocks[0].children[0].children[0].content[0].text = "changed"),
      () => (doc.blocks[1].attrs.spec.y[0] = "a"),
    ]) expect(change).toThrow(TypeError);
    // Nesting far past the call stack is frozen too.
    let nested: unknown = [];
    for (let i = 0; i < 200_000; i++) nested = [nested];
    expect(Object.isFrozen(freezeAndMeasure(nested).value)).toBe(true);
    await room.close();
  });

  it("keeps no more than its limit across rooms, dropping the document read longest ago, and always the last one read", async () => {
    const rooms = await Promise.all(["a", "b", "c"].map((id) => roomWith(id, [paragraph(id, id.repeat(1000))])));
    const [a, b, c] = rooms as [Room, Room, Room];
    const size = a.documentSizeBound;
    const reads = readsCounted(2.5 * size);
    reads.read(a);
    reads.read(b);
    reads.read(a);
    reads.read(c); // Drops b.
    expect(reads.count()).toBe(3);
    reads.read(a);
    reads.read(c);
    expect(reads.count()).toBe(3);
    reads.read(b);
    expect(reads.count()).toBe(4);

    const tiny = readsCounted(1);
    for (const room of [a, a, b, b, a]) tiny.read(room);
    expect(tiny.count()).toBe(3);
    await Promise.all(rooms.map((room) => room.close()));
  });

  it("is current after a change Yjs applies but can't encode", async () => {
    const room = await roomWith("d", [paragraph("a", "one")]);
    const reads = readsCounted();
    expect(reads.read(room).blocks).toHaveLength(1);
    let value: unknown = [];
    for (let level = 0; level < 20_000; level++) value = [value];
    expect(() =>
      room.doc.transact(() => {
        write(room.doc, [insert(paragraph("b", "two"))]);
        room.doc.getText("other").insertEmbed(0, { value });
      }),
    ).toThrow(RangeError);
    expect(reads.read(room).blocks).toHaveLength(2);
    await room.close();
  });

  it("counts a document of many small values for more than its encoded size", async () => {
    const withValues = (value: unknown) => [{ ...paragraph("a", "x"), extra: { values: Array.from({ length: 9000 }, () => value) } } as Block];
    const prose = await roomWith("prose", [paragraph("a", "x".repeat(20_000))]);
    // Encoded these take 2 bytes a value, and in memory about 39 and 63.
    for (const value of [[], {}]) {
      const room = await roomWith("values", withValues(value));
      expect(room.documentSizeBound).toBeLessThan(40_000);
      const { size } = freezeAndMeasure(readDoc(room.doc, defaultSchemaSpec));
      expect(size).toBeGreaterThan((9000 * 60) / 4);
      const reads = readsCounted(100_000);
      reads.read(prose);
      reads.read(room); // Drops the prose, though the two take under 100,000 bytes encoded.
      reads.read(prose);
      expect(reads.count()).toBe(3);
      await room.close();
    }
    await prose.close();
  });

  it("drops a document with its room, and leaves no listener behind", async () => {
    const [closed, open] = [await roomWith("closed", [paragraph("a", "x".repeat(1000))]), await roomWith("open", [paragraph("a", "x".repeat(1000))])];
    const listeners = () => open.doc._observers.get("beforeTransaction")?.size;
    const before = listeners();
    // Room for one and a half: the open document stays only if the closed one gave its room back.
    const reads = readsCounted(1.5 * open.documentSizeBound);
    reads.read(closed);
    await closed.close();
    const first = reads.read(open);
    // A request may still hold a room that closed at shutdown: its document reads, and is not kept.
    expect(reads.read(closed)).not.toBe(reads.read(closed));
    expect(reads.read(open)).toBe(first);
    for (let i = 0; i < 5; i++) {
      write(open.doc, [insert(paragraph(`n${i}`, "x"))]);
      reads.read(open);
    }
    write(open.doc, [insert(paragraph("last", "x"))]);
    expect(listeners()).toBe(before);
    await open.close();
  });

  it("is never behind, whatever peers send and in whatever order it arrives", async () => {
    const step = fc.record({ peer: fc.nat(1), kind: fc.constantFrom("text", "insert", "remove", "undo", "anything"), at: fc.nat(20), deliver: fc.array(fc.nat(20), { maxLength: 3 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 15 }), async (steps) => {
        const room = await roomWith("d", [paragraph("a", "one"), paragraph("b", "two")]);
        const reads = readsCounted();
        const waiting: Uint8Array[] = [];
        const peers = [0, 1].map(() => {
          const ydoc = new Y.Doc();
          Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(room.doc));
          const undo = new Y.UndoManager([...ydoc.share.values()], { trackedOrigins: new Set([null, "edit"]), captureTimeout: 0 });
          ydoc.on("update", (update: Uint8Array) => waiting.push(update));
          return { ydoc, undo };
        });
        for (const [n, { peer, kind, at, deliver }] of steps.entries()) {
          const { ydoc, undo } = peers[peer]!;
          const { blocks } = readDoc(ydoc, defaultSchemaSpec);
          const block = blocks[at % Math.max(1, blocks.length)];
          const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
          if (kind === "text" && block) binding.applyOperations([{ type: "insert_inline", blockId: block.id, offset: 0, inlines: [{ text: `${n}` }] }], "edit");
          if (kind === "insert") binding.applyOperations([insert(paragraph(`n${n}`, "x"), at % (blocks.length + 1))], "edit");
          if (kind === "remove" && block && blocks.length > 1) binding.applyOperations([{ type: "remove_block", blockId: block.id }], "edit");
          binding.destroy();
          if (kind === "undo") undo.undo();
          if (kind === "anything") for (const shared of ydoc.share.values()) if (shared instanceof Y.Map) shared.set(`junk${at}`, at);
          for (const which of deliver) if (waiting.length > 0) Y.applyUpdate(room.doc, waiting.splice(which % waiting.length, 1)[0]!);
          expect(reads.read(room)).toEqual(readDoc(room.doc, defaultSchemaSpec));
        }
        await room.close();
      }),
      { numRuns: propertyRuns() },
    );
  });
});
