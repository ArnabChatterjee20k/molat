import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { defaultSchemaSpec, type Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "@molat/sync";
import { IdSource, editRandomly } from "../../../packages/sync/test/support/random-edits.ts";
import { Network, editorDoc, storedDoc } from "../../../packages/sync/test/support/replicas.ts";
import { restoreContent } from "../src/restore.ts";

/** Everything a client can see in a document, with formatting: what a restore must reproduce. */
function contentOf(doc: Y.Doc, roots: Record<string, "map" | "text" | "array" | "xml">): unknown {
  const describe = (value: unknown): unknown => {
    if (value instanceof Y.Text) return { text: value.toDelta().map((op: { insert: unknown; attributes?: unknown }) => ({ ...op, insert: describe(op.insert) })) };
    if (value instanceof Y.Map) return { map: Object.fromEntries([...value.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, describe(item)])) };
    if (value instanceof Y.Array) return { array: value.toArray().map(describe) };
    if (value instanceof Y.XmlFragment) return { xml: value.toString() };
    return value;
  };
  return Object.fromEntries(
    Object.entries(roots).map(([name, kind]) => {
      if (kind === "map") return [name, describe(doc.getMap(name))];
      if (kind === "text") return [name, describe(doc.getText(name))];
      if (kind === "array") return [name, describe(doc.getArray(name))];
      return [name, describe(doc.getXmlFragment(name))];
    }),
  );
}

/** A document as the server holds it: loaded from bytes, so its roots are untyped until something asks. */
function serverCopy(source: Y.Doc): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
  return doc;
}

/** A small Molat-shaped document: a flat map of blocks, each a map with a Y.Text for text blocks. */
function addBlock(doc: Y.Doc, id: string, text: string, attrs: Record<string, unknown> = {}): void {
  const block = new Y.Map<unknown>();
  block.set("type", "paragraph");
  block.set("attrs", attrs);
  block.set("kind", "text");
  block.set("parent", null);
  block.set("order", id);
  const content = new Y.Text();
  content.insert(0, text);
  block.set("content", content);
  doc.getMap("blocks").set(id, block);
}

const molatRoots = { blocks: "map" } as const;

describe("restoreContent", () => {
  it("puts comments and suggestions back on text it restores, which they name by character id (#527)", () => {
    const source = new Y.Doc();
    const writer = bindYDoc(source, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
    const author = { kind: "user", id: "ann" };
    writer.applyOperations([
      {
        type: "insert_block",
        parentId: null,
        index: 0,
        block: {
          id: "p",
          type: "paragraph",
          content: [
            { text: "Keep " },
            { text: "commented", marks: [{ type: "comment", attrs: { thread: "t1" } }] },
            { text: " and " },
            { text: "suggested", marks: [{ type: "insertion", attrs: { suggestion: "s1", author } }] },
          ],
        },
      },
    ]);
    const snapshot = serverCopy(source);
    const expected = readDoc(snapshot, defaultSchemaSpec);
    const later: Operation[] = [
      { type: "remove_inline", blockId: "p", offset: 5, length: 23 },
      { type: "insert_inline", blockId: "p", offset: 5, inlines: [{ text: "rewritten" }] },
    ];
    writer.applyOperations(later);
    writer.destroy();
    expect(readDoc(source, defaultSchemaSpec)).not.toEqual(expected);

    const live = serverCopy(source);
    restoreContent(live, serverCopy(snapshot), "restore");
    expect(readDoc(live, defaultSchemaSpec)).toEqual(expected);
    expect(readDoc(serverCopy(live), defaultSchemaSpec)).toEqual(expected);
  });

  it("brings a Molat document back to a snapshot: text, marks, attrs, added and deleted blocks", () => {
    const source = new Y.Doc();
    addBlock(source, "a", "Hello world");
    addBlock(source, "b", "Second block", { align: "left" });
    const snapshot = Y.encodeStateAsUpdate(source);
    const expected = contentOf(serverCopy(source), molatRoots);

    const blocks = source.getMap<Y.Map<unknown>>("blocks");
    (blocks.get("a")!.get("content") as Y.Text).insert(5, ", dear");
    (blocks.get("a")!.get("content") as Y.Text).format(0, 5, { bold: true });
    blocks.get("b")!.set("attrs", { align: "center" });
    addBlock(source, "c", "A block added later");
    blocks.delete("b");

    const live = serverCopy(source);
    const target = new Y.Doc();
    Y.applyUpdate(target, snapshot);
    restoreContent(live, target, "restore");
    expect(contentOf(live, molatRoots)).toEqual(expected);
  });

  it("converges every replica through one ordinary update, and keeps an edit made concurrently", () => {
    const source = new Y.Doc();
    addBlock(source, "a", "The quick brown fox");
    const snapshot = Y.encodeStateAsUpdate(source);
    (source.getMap<Y.Map<unknown>>("blocks").get("a")!.get("content") as Y.Text).delete(4, 6);

    const live = serverCopy(source);
    const alice = serverCopy(source);
    const offline = serverCopy(source);
    // An offline client types at the end of the text while the restore happens.
    (offline.getMap<Y.Map<unknown>>("blocks").get("a")!.get("content") as Y.Text).insert(13, " jumps");

    const updates: Uint8Array[] = [];
    live.on("update", (update: Uint8Array) => updates.push(update));
    const target = new Y.Doc();
    Y.applyUpdate(target, snapshot);
    restoreContent(live, target, "restore");
    expect(updates).toHaveLength(1);
    Y.applyUpdate(alice, updates[0]!);
    expect(contentOf(alice, molatRoots)).toEqual(contentOf(live, molatRoots));
    expect((alice.getMap<Y.Map<unknown>>("blocks").get("a")!.get("content") as Y.Text).toString()).toBe("The quick brown fox");

    Y.applyUpdate(live, Y.encodeStateAsUpdate(offline));
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(live));
    expect((live.getMap<Y.Map<unknown>>("blocks").get("a")!.get("content") as Y.Text).toString()).toBe("The quick brown fox jumps");
    expect(contentOf(offline, molatRoots)).toEqual(contentOf(live, molatRoots));
  });

  it("changes nothing, and sends nothing, when the document already matches", () => {
    const source = new Y.Doc();
    addBlock(source, "a", "Same");
    const live = serverCopy(source);
    const target = serverCopy(source);
    let updates = 0;
    live.on("update", () => (updates += 1));
    restoreContent(live, target, "restore");
    expect(updates).toBe(0);
  });

  it("handles every root kind, and empties a root the snapshot didn't have", () => {
    const source = new Y.Doc();
    source.getText("title").insert(0, "Title");
    source.getText("title").insertEmbed(5, { type: "image", src: "a.png" });
    source.getArray<unknown>("list").push([1, "two", { three: 3 }]);
    const nested = new Y.Map<unknown>();
    nested.set("k", "v");
    source.getArray<unknown>("list").push([nested]);
    const element = new Y.XmlElement("p");
    element.setAttribute("class", "lead");
    element.insert(0, [new Y.XmlText("hi")]);
    source.getXmlFragment("xml").insert(0, [element]);
    const snapshot = Y.encodeStateAsUpdate(source);
    const roots = { title: "text", list: "array", xml: "xml", later: "map" } as const;
    const expected = contentOf(serverCopy(source), roots);

    source.getText("title").delete(0, 2);
    source.getArray<unknown>("list").delete(1, 1);
    source.getArray<unknown>("list").insert(0, ["new"]);
    (source.getArray<unknown>("list").get(3) as Y.Map<unknown>).set("k", "changed");
    (source.getXmlFragment("xml").get(0) as Y.XmlElement).setAttribute("class", "other");
    source.getMap("later").set("x", 1);

    const live = serverCopy(source);
    const target = new Y.Doc();
    Y.applyUpdate(target, snapshot);
    restoreContent(live, target, "restore");
    expect(contentOf(live, roots)).toEqual(expected);
  });

  it("treats an untyped root as text when a shared type is embedded before its text", () => {
    const source = new Y.Doc();
    source.getText("body").insertEmbed(0, new Y.Map());
    source.getText("body").insert(1, "abc");
    const live = serverCopy(source);
    const target = new Y.Doc();
    const targetText = target.getText("body");
    targetText.insertEmbed(0, new Y.Map());
    targetText.insert(1, "xyz");
    restoreContent(live, serverCopy(target), "restore");
    expect(live.getText("body").toString()).toBe("xyz");
  });

  it("restores a 1,000,000-character text within the time budget", () => {
    const source = new Y.Doc();
    const text = source.getText("body");
    text.insert(0, "a".repeat(500_000), { bold: true });
    text.insert(500_000, "b".repeat(500_000));
    const snapshot = serverCopy(source);
    text.insert(250_000, "changed");
    text.format(0, 1_000, { bold: null });
    const run = () => {
      const live = serverCopy(source);
      const started = performance.now();
      restoreContent(live, snapshot, "restore");
      return { live, elapsed: performance.now() - started };
    };
    run(); // warm-up
    const { live, elapsed } = [run(), run(), run()].reduce((fastest, next) => (next.elapsed < fastest.elapsed ? next : fastest)); // the fastest of three
    expect(live.getText("body").toDelta()).toEqual(snapshot.getText("body").toDelta());
    expect(elapsed).toBeLessThan(timeBudgetMs());
  });

  it("restores any snapshot exactly, after any edits since", () => {
    const edit = fc.oneof(
      fc.record({ op: fc.constant("insert" as const), at: fc.nat(), text: fc.string({ minLength: 1, maxLength: 5 }) }),
      fc.record({ op: fc.constant("delete" as const), at: fc.nat(), length: fc.integer({ min: 1, max: 4 }) }),
      fc.record({ op: fc.constant("format" as const), at: fc.nat(), length: fc.integer({ min: 1, max: 4 }), bold: fc.boolean() }),
      fc.record({ op: fc.constant("block" as const), id: fc.constantFrom("a", "b", "c", "d"), remove: fc.boolean() }),
    );
    fc.assert(
      fc.property(fc.array(edit, { maxLength: 12 }), fc.array(edit, { maxLength: 12 }), (before, after) => {
        const source = new Y.Doc();
        addBlock(source, "a", "start");
        const apply = (edits: typeof before) => {
          const blocks = source.getMap<Y.Map<unknown>>("blocks");
          for (const step of edits) {
            if (step.op === "block") {
              if (step.remove) blocks.delete(step.id);
              else addBlock(source, step.id, `block ${step.id}`);
              continue;
            }
            const block = blocks.get("a") ?? blocks.values().next().value;
            if (!block) continue;
            const text = block.get("content") as Y.Text;
            const at = step.at % (text.length + 1);
            if (step.op === "insert") text.insert(at, step.text);
            else if (step.op === "delete") text.delete(at, Math.min(step.length, text.length - at));
            else text.format(at, Math.min(step.length, text.length - at), { bold: step.bold ? true : null });
          }
        };
        apply(before);
        const snapshot = Y.encodeStateAsUpdate(source);
        const expected = contentOf(serverCopy(source), molatRoots);
        apply(after);
        const live = serverCopy(source);
        const target = new Y.Doc();
        Y.applyUpdate(target, snapshot);
        restoreContent(live, target, "restore");
        expect(contentOf(live, molatRoots)).toEqual(expected);
        // And a replica that receives the restore converges with the server.
        const replica = serverCopy(source);
        Y.applyUpdate(replica, Y.encodeStateAsUpdate(live));
        expect(contentOf(replica, molatRoots)).toEqual(expected);
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("a restore while editors are open (#627)", () => {
  /** Restores `snapshot` on a server copy of the network's document and sends every editor the update, as a room does. */
  function restoreFor(net: Network, snapshot: Uint8Array): Y.Doc {
    const live = serverCopy(net.replicas[0]!.ydoc);
    const updates: Uint8Array[] = [];
    live.on("update", (update: Uint8Array) => updates.push(update));
    const target = new Y.Doc();
    Y.applyUpdate(target, snapshot);
    restoreContent(live, target, "restore");
    for (const replica of net.replicas) for (const update of updates) Y.applyUpdate(replica.ydoc, update, "restore");
    // The network passes on what its replicas write; the room's update is already with every one of them.
    net.inFlight.length = 0;
    return target;
  }

  function expectRestored(net: Network, target: Y.Doc): void {
    let expected = storedDoc({ ...net.replicas[0]!, ydoc: target });
    // A document with no block to show has a paragraph that isn't stored. It gets a new id once an
    // edit has stored it, so only its id may differ from the snapshot's, and everyone shows the same one.
    const [only] = expected.blocks;
    if (only !== undefined && !target.getMap("blocks").has(only.id)) {
      const { id } = storedDoc(net.replicas[0]!).blocks[0]!;
      expect(net.replicas[0]!.ydoc.getMap("blocks").has(id)).toBe(false);
      expected = { blocks: [{ ...only, id }] };
    }
    for (const replica of net.replicas) {
      expect(storedDoc(replica), `${replica.name} Y.Doc`).toEqual(expected);
      expect(editorDoc(replica), `${replica.name} editor`).toEqual(expected);
    }
  }

  const author = { kind: "user", id: "ann" } as const;

  it("a block suggestion made after the snapshot is gone from every open editor", () => {
    const net = new Network();
    const a = net.add("a", 1);
    net.add("b", 2);
    a.edit([
      { type: "insert_block", parentId: null, index: 0, block: { id: "w", type: "paragraph", content: [{ text: "before" }] } },
      { type: "insert_block", parentId: null, index: 1, block: { id: "x", type: "paragraph", content: [{ text: "after" }] } },
    ]);
    net.settle();
    const snapshot = Y.encodeStateAsUpdate(a.ydoc);
    a.edit([{ type: "set_block", blockId: "x", suggestion: { kind: "join", suggestion: "s1", author } }]);
    net.settle();
    const target = restoreFor(net, snapshot);
    expectRestored(net, target);
    for (const replica of net.replicas) expect(replica.doc.blocks[1]!.suggestion).toBeUndefined();
  });

  it("a split-off block stored without a type at the snapshot loses the type and attrs it got since", () => {
    const net = new Network();
    const a = net.add("a", 1);
    net.add("b", 2);
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: { id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "title" }] } }]);
    a.edit([{ type: "split_block", blockId: "h", offset: 2, newBlockId: "h2" }]);
    net.settle();
    // A block split off one whose type is still on its way is stored without a type until it lands (see sync's LAYOUT.md).
    const untyped = serverCopy(a.ydoc);
    const entry = untyped.getMap<Y.Map<unknown>>("blocks").get("h2")!;
    entry.delete("type");
    entry.delete("attrs");
    const target = restoreFor(net, Y.encodeStateAsUpdate(untyped));
    expectRestored(net, target);
    for (const replica of net.replicas) expect(replica.doc.blocks[1]).toEqual({ id: "h2", type: "", content: [{ text: "tle" }] });
  });

  it("a document that was empty at the snapshot is one empty paragraph again, after someone wrote in it", () => {
    const net = new Network();
    const a = net.add("a", 1);
    const b = net.add("b", 2);
    a.edit([
      { type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [{ text: "one" }] } },
      { type: "insert_block", parentId: null, index: 1, block: { id: "y", type: "paragraph", content: [{ text: "two" }] } },
    ]);
    net.settle();
    a.edit([{ type: "remove_block", blockId: "x" }]);
    b.edit([{ type: "remove_block", blockId: "y" }]);
    net.settle();
    const snapshot = Y.encodeStateAsUpdate(a.ydoc);
    a.edit([{ type: "insert_inline", blockId: a.doc.blocks[0]!.id, offset: 0, inlines: [{ text: "new" }] }]);
    net.settle();
    expectRestored(net, restoreFor(net, snapshot));
    expect(b.doc.blocks).toEqual([{ id: expect.any(String), type: "paragraph", content: [] }]);
  });

  // One test per capacity, sharing the runs, so each has a time limit of its own: a run takes about 10 ms, spread over
  // the edits, their delivery and the comparisons. Small capacities put blocks in many shared texts.
  const textCapacities = [undefined, 2, 3, 4];
  it.each(textCapacities)("after any edits, every open editor equals the restored document, and later edits still converge (text capacity %s)", (textCapacity) => {
    const edits = fc.array(fc.record({ replica: fc.nat(1), seed: fc.nat() }), { maxLength: 15 });
    fc.assert(
      fc.property(edits, edits, edits, (before, since, after) => {
        const net = new Network(textCapacity);
        const replicas = [net.add("a", 1), net.add("b", 2)];
        const ids = new IdSource();
        const run = (steps: typeof before): void => {
          for (const { replica, seed } of steps) editRandomly(replicas[replica]!, seed, ids);
          net.settle();
        };
        replicas[0]!.edit([
          { type: "insert_block", parentId: null, index: 0, block: { id: "p0", type: "paragraph", content: [{ text: "hello world" }] } },
          { type: "insert_block", parentId: null, index: 1, block: { id: "q0", type: "quote", children: [{ id: "p1", type: "paragraph", content: [{ text: "quoted" }], suggestion: { kind: "insert", suggestion: "s0", author } }] } },
        ]);
        run(before);
        const snapshot = Y.encodeStateAsUpdate(replicas[0]!.ydoc);
        run(since);
        const [top] = replicas[0]!.doc.blocks;
        if (top !== undefined) replicas[0]!.edit([{ type: "set_block", blockId: top.id, suggestion: { kind: "insert", suggestion: "s1", author } }]);
        net.settle();
        expectRestored(net, restoreFor(net, snapshot));
        run(after);
        const expected = storedDoc(replicas[0]!);
        for (const replica of replicas) expect([storedDoc(replica), editorDoc(replica)]).toEqual([expected, expected]);
      }),
      { numRuns: Math.ceil(propertyRuns() / textCapacities.length) },
    );
  }, 60_000);
});
