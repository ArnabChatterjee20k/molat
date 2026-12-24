// One peer's updates can reach a replica in any order (Yjs holds back an update until the ones it
// depends on arrive). Whatever the order, the receiving editor must refuse nothing and end up
// equal to the Y.Doc it is bound to.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { contentText, createEditor, defaultSchemaSpec, findBlock, validateDoc, type Attrs, type Block, type Doc, type Editor, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { heldBackValues } from "../src/layout.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

const schema = defaultSchemaSpec;

interface Peer {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  /** Every update the peer's Y.Doc produced since it was made, in order. */
  readonly updates: Uint8Array[];
  apply(ops: readonly Operation[]): void;
}

function createPeer(blocks: readonly Block[]): Peer {
  const ydoc = new Y.Doc();
  ydoc.clientID = 1;
  const updates: Uint8Array[] = [];
  ydoc.on("update", (update: Uint8Array) => updates.push(update));
  const loader = bindYDoc(ydoc, { schema, onRemoteTransaction: () => {} });
  loader.applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  loader.destroy();
  const editor = createEditor({ doc: readDoc(ydoc, schema) });
  bindEditor(ydoc, editor, { schema });
  const apply = (ops: readonly Operation[]): void => {
    const result = editor.apply({ ops, actor: editor.actor });
    if (!result.ok) throw new Error(`peer refused its own edit: ${result.error.message}`);
  };
  return { ydoc, editor, updates, apply };
}

interface Receiver {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly refused: string[];
}

/** A replica holding the peer's first `synced` updates, bound to an editor. */
function createReceiver(peer: Peer, synced: number): Receiver {
  const ydoc = new Y.Doc();
  ydoc.clientID = 2;
  for (const update of peer.updates.slice(0, synced)) Y.applyUpdate(ydoc, update);
  const editor = createEditor({ doc: readDoc(ydoc, schema) });
  const refused: string[] = [];
  bindEditor(ydoc, editor, { schema, onRemoteRefused: (error) => refused.push(`${error.code}: ${error.message}`) });
  return { ydoc, editor, refused };
}

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });

describe("one peer's updates delivered out of order", () => {
  it("retypes a list whose item's later attrs change arrived first", () => {
    const peer = createPeer([{ id: "b", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("p", "item")] }] }]);
    const synced = peer.updates.length;
    const receiver = createReceiver(peer, synced);

    // 1. Retype the list and its item in one update.
    peer.apply([
      { type: "set_block", blockId: "b", blockType: "task_list", attrs: {}, previous: { blockType: "bullet_list" } },
      { type: "set_block", blockId: "i", blockType: "task_item", attrs: { checked: false }, previous: { blockType: "list_item" } },
    ]);
    // 2. Type into the item.
    peer.apply([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "my " }] }]);
    // 3. Tick the item, which writes its type again.
    peer.apply([{ type: "set_block", blockId: "i", blockType: "task_item", attrs: { checked: true }, previous: { blockType: "task_item", attrs: { checked: false } } }]);
    const [retype, typing, tick] = peer.updates.slice(synced);

    // The tick deletes the item's type from the retype at once, but its own value waits for the typing.
    Y.applyUpdate(receiver.ydoc, tick!);
    Y.applyUpdate(receiver.ydoc, retype!);
    expect(receiver.refused).toEqual([]);
    Y.applyUpdate(receiver.ydoc, typing!);
    expect(receiver.refused).toEqual([]);
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    expect(receiver.editor.doc).toEqual(peer.editor.doc);
    expect(findBlock(receiver.editor.doc, "i")).toMatchObject({ type: "task_item", attrs: { checked: true } });
  });

  it("retypes a list whose own later attrs change arrived first", () => {
    const peer = createPeer([{ id: "o", type: "ordered_list", attrs: { start: 1 }, children: [{ id: "i", type: "list_item", children: [paragraph("p", "item")] }] }]);
    const synced = peer.updates.length;
    const receiver = createReceiver(peer, synced);

    peer.apply([
      { type: "set_block", blockId: "o", blockType: "task_list", attrs: {}, previous: { blockType: "ordered_list", attrs: { start: 1 } } },
      { type: "set_block", blockId: "i", blockType: "task_item", attrs: { checked: false }, previous: { blockType: "list_item" } },
    ]);
    peer.apply([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "my " }] }]);
    // Writes the list's type and attrs again.
    peer.apply([{ type: "set_block", blockId: "o", blockType: "task_list", attrs: {}, previous: { blockType: "task_list" } }]);
    const [retype, typing, again] = peer.updates.slice(synced);

    Y.applyUpdate(receiver.ydoc, again!);
    Y.applyUpdate(receiver.ydoc, retype!);
    expect(receiver.refused).toEqual([]);
    Y.applyUpdate(receiver.ydoc, typing!);
    expect(receiver.refused).toEqual([]);
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    expect(receiver.editor.doc).toEqual(peer.editor.doc);
  });

  it("moves an item into a task list when the item's later attrs change arrived first", () => {
    const peer = createPeer([
      { id: "b", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("p", "moving")] }, { id: "j", type: "list_item", children: [paragraph("q", "stays")] }] },
      { id: "t", type: "task_list", children: [{ id: "k", type: "task_item", attrs: { checked: false }, children: [paragraph("r", "task")] }] },
    ]);
    const synced = peer.updates.length;
    const receiver = createReceiver(peer, synced);

    peer.apply([
      { type: "move_block", blockId: "i", parentId: "t", index: 1, from: { parentId: "b", index: 0 } },
      { type: "set_block", blockId: "i", blockType: "task_item", attrs: { checked: false }, previous: { blockType: "list_item" } },
    ]);
    peer.apply([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "now " }] }]);
    peer.apply([{ type: "set_block", blockId: "i", blockType: "task_item", attrs: { checked: true }, previous: { blockType: "task_item", attrs: { checked: false } } }]);
    const [move, typing, tick] = peer.updates.slice(synced);

    Y.applyUpdate(receiver.ydoc, tick!);
    Y.applyUpdate(receiver.ydoc, move!);
    expect(receiver.refused).toEqual([]);
    Y.applyUpdate(receiver.ydoc, typing!);
    expect(receiver.refused).toEqual([]);
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    expect(receiver.editor.doc).toEqual(peer.editor.doc);
  });

  /** One step of the peer, as one transaction: one update. */
  type Step =
    | { readonly kind: "retype"; readonly list: "l" | "m" }
    | { readonly kind: "list attrs"; readonly list: "l" | "m" }
    | { readonly kind: "item attrs"; readonly list: "l" | "m" }
    | { readonly kind: "type"; readonly list: "l" | "m"; readonly text: string };

  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("retype" as const), list: fc.constantFrom("l" as const, "m" as const) }),
    fc.record({ kind: fc.constant("list attrs" as const), list: fc.constantFrom("l" as const, "m" as const) }),
    fc.record({ kind: fc.constant("item attrs" as const), list: fc.constantFrom("l" as const, "m" as const) }),
    fc.record({ kind: fc.constant("type" as const), list: fc.constantFrom("l" as const, "m" as const), text: fc.constantFrom("a", "bc") }),
  );

  /** The ops of one step, from the peer's Doc as it is now. */
  function opsOf(peer: Peer, { kind, list }: Step, text: string): Operation[] {
    const listBlock = findBlock(peer.editor.doc, list)!;
    const item = listBlock.children![0]!;
    const previousOf = (block: Block) => ({ blockType: block.type, ...(block.attrs !== undefined ? { attrs: block.attrs } : {}) });
    const itemAttrs = (type: string, flip: boolean): Attrs => (type === "task_item" ? { checked: flip ? item.attrs?.checked !== true : false } : {});
    switch (kind) {
      case "retype": {
        // bullet_list → ordered_list (the item stays) → task_list (the item too) → bullet_list.
        const [listType, itemType] = listBlock.type === "bullet_list" ? ["ordered_list", "list_item"] : listBlock.type === "ordered_list" ? ["task_list", "task_item"] : ["bullet_list", "list_item"];
        const ops: Operation[] = [{ type: "set_block", blockId: list, blockType: listType!, attrs: listType === "ordered_list" ? { start: 3 } : {}, previous: previousOf(listBlock) }];
        if (itemType !== item.type) ops.push({ type: "set_block", blockId: item.id, blockType: itemType!, attrs: itemAttrs(itemType!, false), previous: previousOf(item) });
        return ops;
      }
      case "list attrs":
        return [{ type: "set_block", blockId: list, blockType: listBlock.type, attrs: listBlock.type === "ordered_list" ? { start: Number(listBlock.attrs?.start ?? 1) + 1 } : {}, previous: previousOf(listBlock) }];
      case "item attrs":
        return [{ type: "set_block", blockId: item.id, blockType: item.type, attrs: itemAttrs(item.type, true), previous: previousOf(item) }];
      case "type":
        return [{ type: "insert_inline", blockId: item.children![0]!.id, offset: 0, inlines: [{ text }] }];
    }
  }

  it("keeps the editor equal to its Y.Doc in every delivery order", () => {
    const stepCount = 12;
    fc.assert(
      fc.property(fc.array(step, { minLength: stepCount, maxLength: stepCount }), fc.shuffledSubarray([...Array(stepCount + 2).keys()], { minLength: stepCount + 2 }), (steps, order) => {
        const peer = createPeer([paragraph("z", "start")]);
        const synced = peer.updates.length;
        const receiver = createReceiver(peer, synced);
        // Two updates insert the lists, then each step is one more.
        peer.apply([{ type: "insert_block", parentId: null, index: 1, block: { id: "l", type: "task_list", children: [{ id: "lt", type: "task_item", attrs: { checked: false }, children: [paragraph("lp", "task")] }] } }]);
        peer.apply([{ type: "insert_block", parentId: null, index: 2, block: { id: "m", type: "bullet_list", children: [{ id: "mi", type: "list_item", children: [paragraph("mp", "bullet")] }] } }]);
        for (const each of steps) peer.apply(opsOf(peer, each, each.kind === "type" ? each.text : ""));
        const updates = peer.updates.slice(synced);
        expect(updates).toHaveLength(stepCount + 2);

        for (const index of order) {
          Y.applyUpdate(receiver.ydoc, updates[index]!);
          expect(receiver.refused).toEqual([]);
        }
        expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
        expect(receiver.editor.doc).toEqual(peer.editor.doc);
      }),
      { numRuns: propertyRuns() },
    );
  });
});

/** A replica that edits and receives at once: its updates wait in `sent` for each other replica. */
interface Replica {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly refused: string[];
  readonly sent: Uint8Array[];
  apply(ops: readonly Operation[]): boolean;
}

const fromPeer = Symbol("peer");

function createReplicas(count: number, blocks: readonly Block[]): Replica[] {
  const seed = createPeer(blocks);
  return Array.from({ length: count }, (_, i) => {
    const ydoc = new Y.Doc();
    ydoc.clientID = i + 2;
    for (const update of seed.updates) Y.applyUpdate(ydoc, update, fromPeer);
    const editor = createEditor({ doc: readDoc(ydoc, schema), actor: { kind: "user", id: `u${i}` } });
    const refused: string[] = [];
    bindEditor(ydoc, editor, { schema, onRemoteRefused: (error) => refused.push(`${error.code}: ${error.message}`) });
    const sent: Uint8Array[] = [];
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromPeer) sent.push(update);
    });
    return { ydoc, editor, refused, sent, apply: (ops) => editor.apply({ ops, actor: editor.actor }).ok };
  });
}

/**
 * The editor refused nothing, holds a valid doc, and holds what `readDoc` reads. The differences allowed
 * are by design (see LAYOUT.md, "Out-of-order updates"): while the new value of a block's type or attrs
 * waits for an earlier update, `readDoc` reads none and the editor may still show the last value it saw.
 * That goes for the blocks inside it too, as their form follows its type. The same goes for its place, so then only the doc's validity is checked.
 * And for the place of a block in a removed container, which depends on the types of the blocks around that. Returns whether the docs were compared.
 */
function expectInStep({ ydoc, editor, refused }: Replica | Receiver): boolean {
  expect(refused).toEqual([]);
  const valid = validateDoc(editor.doc, editor.schema);
  expect(valid.ok ? "valid" : valid.error.message).toBe("valid");
  // With no update held back, nothing is waiting: the docs are the same.
  if (ydoc.store.pendingStructs === null && ydoc.store.pendingDs === null) {
    expect(editor.doc).toEqual(readDoc(ydoc, schema));
    return true;
  }
  const entries = ydoc.getMap<Y.Map<unknown>>("blocks");
  for (const entry of entries.values()) if (entry instanceof Y.Map && (!entry.has("parent") || !entry.has("order"))) return false;
  const isWaitingForType = [...entries.values()].some((entry) => entry instanceof Y.Map && !entry.has("type"));
  if (isWaitingForType && [...entries.values()].some((entry) => entry instanceof Y.Map && entries.get(entry.get("parent") as string)?.get("removed") === true)) return false;
  // Undoing a removal stores the container anew. While that waits, what others put in it has no container; the editor still shows it.
  const isWithoutContainer = (id: string): boolean => {
    const parent = entries.get(id)?.get("parent");
    return typeof parent === "string" && !entries.has(parent);
  };
  // What a block is shown as follows from the type shown for its parent, so it can differ below one that waits too.
  const withoutWaiting = (blocks: readonly Block[], parentWaits = false): unknown[] =>
    blocks.filter(({ id }) => !isWithoutContainer(id)).map(({ type, attrs, children, ...rest }) => {
      const waits = parentWaits || entries.get(rest.id)?.has("type") === false;
      return {
        ...rest,
        ...(waits ? {} : { type }),
        ...(waits || entries.get(rest.id)?.has("attrs") === false ? {} : { attrs }),
        ...(children ? { children: withoutWaiting(children, waits) } : {}),
      };
    });
  expect(withoutWaiting(editor.doc.blocks)).toEqual(withoutWaiting(readDoc(ydoc, schema).blocks));
  return true;
}

const item = (id: string, text = id): Block => ({ id, type: "list_item", children: [paragraph(`p${id}`, text)] });

describe("a container left with no children while its type waits (#337)", () => {
  /** L0 > a and L2 > e. Peer 1 types and then writes L0 again, peer 2 inserts n into L0, peer 3 moves a out of it. */
  function recorded(): { receiver: Replica; peers: Replica[]; updates: Record<"typing" | "rewrite" | "insert" | "move", Uint8Array> } {
    const [receiver, one, two, three] = createReplicas(4, [
      { id: "L0", type: "bullet_list", children: [item("a")] },
      { id: "L2", type: "ordered_list", attrs: { start: 1 }, children: [item("e")] },
    ]) as [Replica, Replica, Replica, Replica];
    const share = (from: Replica, to: Replica): void => Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)), fromPeer);
    expect(one.apply([{ type: "insert_inline", blockId: "pe", offset: 0, inlines: [{ text: "x" }] }])).toBe(true);
    expect(one.apply([{ type: "set_block", blockId: "L0", blockType: "bullet_list", attrs: {} }])).toBe(true);
    share(one, two);
    expect(two.apply([{ type: "insert_block", parentId: "L0", index: 1, block: item("n") }])).toBe(true);
    share(two, three);
    expect(three.apply([{ type: "move_block", blockId: "a", parentId: "L2", index: 1 }])).toBe(true);
    const [typing, rewrite] = one.sent;
    return { receiver, peers: [one, two, three], updates: { typing: typing!, rewrite: rewrite!, insert: two.sent[0]!, move: three.sent[0]! } };
  }

  it("shows the list with no type, then as itself once its type and its new item arrive", () => {
    const { receiver, peers, updates } = recorded();
    Y.applyUpdate(receiver.ydoc, updates.rewrite, fromPeer);
    // Its type waits for the typing, and it still has an item: the last type stays.
    expect(findBlock(receiver.editor.doc, "L0")).toMatchObject({ type: "bullet_list" });
    Y.applyUpdate(receiver.ydoc, updates.move, fromPeer);
    expectInStep(receiver);
    expect(findBlock(receiver.editor.doc, "L0")).toMatchObject({ type: "", children: [] });
    Y.applyUpdate(receiver.ydoc, updates.typing, fromPeer);
    expectInStep(receiver);
    Y.applyUpdate(receiver.ydoc, updates.insert, fromPeer);
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    expect(receiver.editor.doc).toEqual(peers[2]!.editor.doc);
    expect(findBlock(receiver.editor.doc, "L0")!.children!.map((child) => child.id)).toEqual(["n"]);
  });

  it("stays in step in every order of the four updates", () => {
    const names = ["typing", "rewrite", "insert", "move"] as const;
    const orders = (left: readonly (typeof names)[number][]): (typeof names)[number][][] => (left.length === 0 ? [[]] : left.flatMap((name) => orders(left.filter((other) => other !== name)).map((rest) => [name, ...rest])));
    for (const order of orders(names)) {
      const { receiver, peers, updates } = recorded();
      for (const name of order) {
        Y.applyUpdate(receiver.ydoc, updates[name], fromPeer);
        expectInStep(receiver);
      }
      expect(receiver.editor.doc, order.join(" ")).toEqual(peers[2]!.editor.doc);
    }
  });

  it("hides an empty list when its type arrives, and shows it again while a later type waits", () => {
    const { receiver, peers, updates } = recorded();
    for (const update of [updates.rewrite, updates.move, updates.typing]) Y.applyUpdate(receiver.ydoc, update, fromPeer);
    // The type is stored again and no item is: hidden, as readDoc has it.
    expect(findBlock(receiver.editor.doc, "L0") ?? null).toBeNull();
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    // Peer 1 types and writes the list once more; only the second of the two arrives.
    const [one] = peers as [Replica];
    one.apply([{ type: "insert_inline", blockId: "pe", offset: 0, inlines: [{ text: "y" }] }]);
    one.apply([{ type: "set_block", blockId: "L0", blockType: "bullet_list", attrs: {} }]);
    const [typing, rewrite] = one.sent.slice(2);
    Y.applyUpdate(receiver.ydoc, rewrite!, fromPeer);
    expectInStep(receiver);
    expect(findBlock(receiver.editor.doc, "L0")).toMatchObject({ type: "", children: [] });
    Y.applyUpdate(receiver.ydoc, typing!, fromPeer);
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    Y.applyUpdate(receiver.ydoc, updates.insert, fromPeer);
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    expect(findBlock(receiver.editor.doc, "L0")).toMatchObject({ type: "bullet_list", children: [{ id: "n" }] });
  });
});

describe("a block changed in parts that arrive one by one (#736)", () => {
  const share = (from: Replica, to: Replica): void => Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)), fromPeer);
  const task = (id: string): Block => ({ id, type: "task_item", attrs: { checked: false }, children: [paragraph(`p${id}`, id)] });
  const storedType = (replica: Replica, id: string): unknown => replica.ydoc.getMap<Y.Map<unknown>>("blocks").get(id)?.get("type");
  const typeX: Operation = { type: "insert_inline", blockId: "pe", offset: 0, inlines: [{ text: "x" }] };

  for (const landsBeforeUndo of [false, true]) {
    it(`removing a list shown with no type and undoing it keeps the type on its way (${landsBeforeUndo ? "landed before" : "waiting during"} the undo)`, () => {
      const [receiver, one, two, three] = createReplicas(4, [
        { id: "L0", type: "bullet_list", children: [item("a")] },
        { id: "L2", type: "ordered_list", attrs: { start: 1 }, children: [item("e")] },
      ]) as [Replica, Replica, Replica, Replica];
      one.apply([typeX]);
      one.apply([{ type: "set_block", blockId: "L0", blockType: "ordered_list", attrs: { start: 7 } }]);
      share(one, two);
      two.apply([{ type: "insert_block", parentId: "L0", index: 1, block: item("n") }]);
      share(two, three);
      three.apply([{ type: "move_block", blockId: "a", parentId: "L2", index: 1 }]);
      // The list's new type waits for the typing, and its last item left: it shows with no type.
      for (const update of [one.sent[1]!, three.sent[0]!]) Y.applyUpdate(receiver.ydoc, update, fromPeer);
      expect(findBlock(receiver.editor.doc, "L0")).toMatchObject({ type: "", children: [] });

      expect(receiver.apply([{ type: "remove_block", blockId: "L0" }])).toBe(true);
      if (landsBeforeUndo) Y.applyUpdate(receiver.ydoc, one.sent[0]!, fromPeer);
      expect(receiver.editor.run("undo").ok).toBe(true);
      expect(storedType(receiver, "L0")).toBe("ordered_list");
      expectInStep(receiver);
      // Undone again and again, the type stays.
      expect(receiver.editor.run("redo").ok).toBe(receiver.editor.run("undo").ok);
      expectInStep(receiver);
      for (const from of [one, two, three]) share(from, receiver);
      for (const to of [one, two, three]) share(receiver, to);
      for (const replica of [receiver, one, two, three]) {
        expectInStep(replica);
        expect(replica.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
      }
    });
  }

  it("removing a paragraph whose new type waits, and undoing it, brings it back with that type", () => {
    const [receiver, one] = createReplicas(2, [paragraph("h", "title"), item("e")].map((block) => (block.type === "list_item" ? { id: "L", type: "bullet_list", children: [block] } : block))) as [Replica, Replica];
    one.apply([{ type: "set_block", blockId: "h", blockType: "heading", attrs: { level: 1 } }]);
    one.apply([typeX]);
    one.apply([{ type: "set_block", blockId: "h", blockType: "heading", attrs: { level: 2 } }]);
    // The last heading deletes the first one's type before that arrives.
    Y.applyUpdate(receiver.ydoc, one.sent[2]!, fromPeer);
    Y.applyUpdate(receiver.ydoc, one.sent[0]!, fromPeer);
    receiver.apply([{ type: "remove_block", blockId: "h" }]);
    expect(receiver.editor.run("undo").ok).toBe(true);
    expect(findBlock(receiver.editor.doc, "h")).toMatchObject({ type: "heading", attrs: { level: 2 }, content: [{ text: "title" }] });
    expectInStep(receiver);
  });

  it("finds the type on its way when the update that brings it set the type twice", () => {
    const [receiver, one] = createReplicas(2, [paragraph("h", "title"), { id: "L", type: "bullet_list", children: [item("e")] }]) as [Replica, Replica];
    one.apply([typeX]);
    one.apply([
      { type: "set_block", blockId: "h", blockType: "heading", attrs: { level: 1 } },
      { type: "set_block", blockId: "h", blockType: "heading", attrs: { level: 2 } },
    ]);
    Y.applyUpdate(receiver.ydoc, one.sent[1]!, fromPeer);
    receiver.apply([{ type: "remove_block", blockId: "h" }]);
    expect(receiver.editor.run("undo").ok).toBe(true);
    expect(findBlock(receiver.editor.doc, "h")).toMatchObject({ type: "heading", attrs: { level: 2 } });
    expectInStep(receiver);
  });

  it("removes and brings back many blocks whose types wait, each replaced many times, in linear time", () => {
    const timed = (count: number, rewrites: number): number => {
      const [receiver, one] = createReplicas(2, [
        { id: "Q", type: "blockquote", children: Array.from({ length: count }, (_, i) => paragraph(`b${i}`, "t")) },
        { id: "L", type: "bullet_list", children: [item("e")] },
      ]) as [Replica, Replica];
      one.apply([typeX]);
      const blocks = one.ydoc.getMap<Y.Map<unknown>>("blocks");
      // An update per round, all held back: they keep the values a single update would drop.
      for (let round = 0; round < rewrites; round++) {
        one.ydoc.transact(() => {
          for (let i = 0; i < count; i++) blocks.get(`b${i}`)!.set("type", round % 2 === 0 ? "paragraph" : "heading");
        });
      }
      Y.applyUpdate(receiver.ydoc, Y.mergeUpdates(one.sent.slice(1)), fromPeer);
      expect(storedType(receiver, "b0")).toBeUndefined();
      const start = performance.now();
      expect(receiver.apply([{ type: "remove_block", blockId: "Q" }])).toBe(true);
      expect(receiver.editor.run("undo").ok).toBe(true);
      const took = performance.now() - start;
      expect(storedType(receiver, `b${count - 1}`)).toBe("heading");
      return took;
    };
    timed(20, 2);
    expect(Math.min(timed(200, 100), timed(200, 100), timed(200, 100))).toBeLessThan(timeBudgetMs()); // the fastest of three runs
  });

  /** A receiver that got only the second update of a peer: "a" moved from a bullet list into a task list as a task. It shows "a" as `shown`. */
  function movedBySecondUpdate(shown: "list_item" | ""): { receiver: Replica; peer: Replica } {
    const [receiver, peer] = createReplicas(2, [
      { id: "L0", type: "bullet_list", children: [item("a"), item("b")] },
      { id: "T", type: "task_list", children: [task("e")] },
    ]) as [Replica, Replica];
    // Stored with no type, as a block split from one whose own type waits is.
    if (shown === "") peer.ydoc.getMap<Y.Map<unknown>>("blocks").get("a")!.delete("type");
    for (const update of peer.sent) Y.applyUpdate(receiver.ydoc, update, fromPeer);
    peer.sent.length = 0;
    peer.apply([typeX]);
    // Written to the entry, as the editor lets nobody retype a block with no type.
    const entries = peer.ydoc.getMap<Y.Map<unknown>>("blocks");
    peer.ydoc.transact(() => {
      for (const [key, value] of Object.entries({ parent: "T", order: `${entries.get("e")!.get("order")}V`, type: "task_item", attrs: { checked: false } })) entries.get("a")!.set(key, value);
    });
    Y.applyUpdate(receiver.ydoc, peer.sent[1]!, fromPeer);
    expect(findBlock(receiver.editor.doc, "a")).toMatchObject({ type: shown });
    expect(findBlock(receiver.editor.doc, "L0")!.children).toHaveLength(2);
    return { receiver, peer };
  }

  /** Once everything arrived, both show the same valid document, and so does someone who opens it. */
  function expectSameAfterSync(...replicas: [Replica, Replica]): void {
    const [a, b] = replicas;
    share(b, a);
    share(a, b);
    const doc = readDoc(a.ydoc, schema);
    expect(validateDoc(doc, a.editor.schema)).toMatchObject({ ok: true });
    for (const replica of replicas) {
      expectInStep(replica);
      expect(replica.editor.doc).toEqual(doc);
    }
  }

  /** One peer moves "a" from a bullet list into a task list as a task, then types, then writes its place again. */
  function movedAndRetyped(): { receiver: Replica; peer: Replica } {
    const [receiver, peer] = createReplicas(2, [
      { id: "L0", type: "bullet_list", children: [item("a"), item("b")] },
      { id: "T", type: "task_list", children: [task("e"), task("f")] },
    ]) as [Replica, Replica];
    peer.apply([
      { type: "move_block", blockId: "a", parentId: "T", index: 2 },
      { type: "set_block", blockId: "a", blockType: "task_item", attrs: { checked: false } },
    ]);
    peer.apply([typeX]);
    peer.apply([{ type: "move_block", blockId: "a", parentId: "T", index: 0 }]);
    return { receiver, peer };
  }

  it("hides a block whose new type arrives before its new parent, and shows it in its place once that lands", () => {
    const { receiver, peer } = movedAndRetyped();
    const [move, typing, again] = peer.sent;
    Y.applyUpdate(receiver.ydoc, again!, fromPeer);
    expectInStep(receiver);
    Y.applyUpdate(receiver.ydoc, move!, fromPeer);
    // A task, last seen in a bullet list, whose new parent waits for the typing.
    expectInStep(receiver);
    expect(findBlock(receiver.editor.doc, "a") ?? null).toBeNull();
    expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
    Y.applyUpdate(receiver.ydoc, typing!, fromPeer);
    expectInStep(receiver);
    expect(receiver.editor.doc).toEqual(peer.editor.doc);
  });

  it("brings back a block moved and retyped at once as it showed, under its old parent, when both wait", () => {
    const { receiver, peer } = movedBySecondUpdate("list_item");
    expect(receiver.apply([{ type: "remove_block", blockId: "a" }])).toBe(true);
    expect(receiver.editor.run("undo").ok).toBe(true);
    expect(storedType(receiver, "a")).toBe("list_item");
    expectInStep(receiver);
    expectSameAfterSync(receiver, peer);
  });

  it("gives a block shown with no type one that fits, when the type on its way does not", () => {
    const { receiver, peer } = movedBySecondUpdate("");
    expect(receiver.apply([{ type: "remove_block", blockId: "a" }])).toBe(true);
    expect(receiver.editor.run("undo").ok).toBe(true);
    expect(storedType(receiver, "a")).toBe("list_item");
    expectInStep(receiver);
    expectSameAfterSync(receiver, peer);
  });

  it("brings back a list retyped with its items as it showed, when an item shown there doesn't fit the type on its way", () => {
    const [receiver, peer] = createReplicas(2, [{ id: "L0", type: "bullet_list", children: [item("a"), item("b")] }, { id: "L", type: "bullet_list", children: [item("e")] }]) as [Replica, Replica];
    peer.apply([typeX]);
    peer.apply([{ type: "set_block", blockId: "L0", blockType: "task_list", attrs: {} }, ...["a", "b"].map((id): Operation => ({ type: "set_block", blockId: id, blockType: "task_item", attrs: { checked: true } }))]);
    Y.applyUpdate(receiver.ydoc, peer.sent[1]!, fromPeer);
    // Whole, all of it fits: the list and both items come back as tasks.
    receiver.apply([{ type: "remove_block", blockId: "L0" }]);
    expect(receiver.editor.run("undo").ok).toBe(true);
    expect(["L0", "a", "b"].map((id) => storedType(receiver, id))).toEqual(["task_list", "task_item", "task_item"]);
    expectInStep(receiver);

    // An item added here, a list item, while the same change waits.
    const [other, retyper] = createReplicas(2, [{ id: "L0", type: "bullet_list", children: [item("a")] }, { id: "L", type: "bullet_list", children: [item("e")] }]) as [Replica, Replica];
    retyper.apply([typeX]);
    retyper.apply([{ type: "set_block", blockId: "L0", blockType: "task_list", attrs: {} }, { type: "set_block", blockId: "a", blockType: "task_item", attrs: {} }]);
    Y.applyUpdate(other.ydoc, retyper.sent[1]!, fromPeer);
    expect(other.apply([{ type: "insert_block", parentId: "L0", index: 1, block: item("n") }])).toBe(true);
    other.apply([{ type: "remove_block", blockId: "L0" }]);
    expect(other.editor.run("undo").ok).toBe(true);
    expect(["L0", "a", "n"].map((id) => storedType(other, id))).toEqual(["bullet_list", "list_item", "list_item"]);
    expectInStep(other);
    expectSameAfterSync(other, retyper);
  });

  it("finds a block's first type while it waits", () => {
    const [receiver, peer] = createReplicas(2, [paragraph("h", "title"), { id: "L", type: "bullet_list", children: [item("e")] }]) as [Replica, Replica];
    const entryOf = (replica: Replica): Y.Map<unknown> => replica.ydoc.getMap<Y.Map<unknown>>("blocks").get("h")!;
    // Stored with no type, as a block split from one whose own type waits is.
    const bare = new Y.Map<unknown>();
    for (const [key, value] of entryOf(peer).entries()) if (key !== "type" && key !== "attrs") bare.set(key, value);
    peer.ydoc.getMap("blocks").set("h", bare);
    Y.applyUpdate(receiver.ydoc, peer.sent[0]!, fromPeer);
    expect(findBlock(receiver.editor.doc, "h")).toMatchObject({ type: "" });
    peer.apply([typeX]);
    peer.ydoc.transact(() => {
      entryOf(peer).set("attrs", { level: 2 });
      entryOf(peer).set("type", "heading");
    });
    Y.applyUpdate(receiver.ydoc, peer.sent[2]!, fromPeer);
    expect(storedType(receiver, "h")).toBeUndefined();
    expect(receiver.apply([{ type: "remove_block", blockId: "h" }])).toBe(true);
    expect(receiver.editor.run("undo").ok).toBe(true);
    expect(findBlock(receiver.editor.doc, "h")).toMatchObject({ type: "heading", attrs: { level: 2 }, content: [{ text: "title" }] });
    expectInStep(receiver);
  });

  it("finds the type Yjs ends with when two people retyped the block at once", () => {
    const [receiver, one, two, three] = createReplicas(4, [paragraph("h", "title"), { id: "L", type: "bullet_list", children: [item("e")] }]) as [Replica, Replica, Replica, Replica];
    const heading = (level: number): Operation => ({ type: "set_block", blockId: "h", blockType: "heading", attrs: { level } });
    one.apply([heading(1)]);
    // Two builds on the first change, three didn't see it: three's comes last in Yjs's order.
    share(one, two);
    two.apply([typeX]);
    two.apply([heading(2)]);
    three.apply([typeX]);
    three.apply([heading(3)]);
    for (const update of [one.sent[0]!, two.sent[1]!, three.sent[1]!]) Y.applyUpdate(receiver.ydoc, update, fromPeer);
    expect(storedType(receiver, "h")).toBeUndefined();
    receiver.apply([{ type: "remove_block", blockId: "h" }]);
    expect(receiver.editor.run("undo").ok).toBe(true);
    expect(findBlock(receiver.editor.doc, "h")).toMatchObject({ type: "heading", attrs: { level: 3 } });
    expectInStep(receiver);
  });

  it("finds a value set on top of one that its writer replaced several times, when those arrive as one item", () => {
    const [receiver, one, two] = createReplicas(3, [paragraph("h", "title"), { id: "L", type: "bullet_list", children: [item("e")] }]) as [Replica, Replica, Replica];
    const type = ({ ydoc }: Replica): Y.Map<unknown> => ydoc.getMap<Y.Map<unknown>>("blocks").get("h")!;
    one.apply([typeX]);
    const from = Y.encodeStateVector(one.ydoc);
    type(one).set("type", "heading");
    share(one, two);
    for (const next of ["code_block", "heading"]) type(one).set("type", next);
    const replaced = Y.encodeStateAsUpdate(one.ydoc, from);
    expect(Y.decodeUpdate(replaced).structs.map((struct) => struct.length)).toEqual([2, 1]);
    // Two has the higher client id, so its value beats the second and third of one's.
    const before = Y.encodeStateVector(two.ydoc);
    type(two).set("type", "code_block");
    for (const update of [replaced, Y.encodeStateAsUpdate(two.ydoc, before)]) Y.applyUpdate(receiver.ydoc, update, fromPeer);
    expect(storedType(receiver, "h")).toBeUndefined();
    receiver.apply([{ type: "remove_block", blockId: "h" }]);
    expect(receiver.editor.run("undo").ok).toBe(true);
    share(two, one);
    expect([storedType(receiver, "h"), storedType(one, "h")]).toEqual(["code_block", "code_block"]);
  });

  it("finds the value Yjs ends with, whoever set it on top of whichever (property)", () => {
    let found = 0;
    // Each step: a client sets the key, writes something else (often still missing, so that what it writes next waits), or takes over all another has.
    const step = fc.record({ by: fc.nat(3), from: fc.nat(3), does: fc.constantFrom("set", "set", "set", "write", "share", "resend"), arrives: fc.nat(9) });
    fc.assert(
      fc.property(fc.array(step, { minLength: 3, maxLength: 20 }), fc.boolean(), fc.boolean(), (steps, startsStored, isJoined) => {
        const seed = new Y.Doc();
        seed.clientID = 50;
        const entry = new Y.Map<unknown>();
        seed.getMap("blocks").set("h", entry);
        if (startsStored) entry.set("type", "start");
        // Client ids in no order of age.
        const clients = [70, 20, 90, 40].map((clientID) => {
          const ydoc = new Y.Doc();
          Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed));
          ydoc.clientID = clientID;
          return ydoc;
        });
        const receiver = new Y.Doc();
        Y.applyUpdate(receiver, Y.encodeStateAsUpdate(seed));
        const entryOf = (ydoc: Y.Doc): Y.Map<unknown> => ydoc.getMap<Y.Map<unknown>>("blocks").get("h")!;
        const updates: Uint8Array[] = [];
        const arriving: Uint8Array[] = [];
        const written = new Map<number, number>();
        for (const ydoc of clients) ydoc.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => transaction.local && updates.push(update));
        steps.forEach(({ by, from, does, arrives }, i) => {
          if (does === "set") entryOf(clients[by]!).set("type", `v${i}`);
          if (does === "write") {
            clients[by]!.getMap("other").set(`${i}`, i);
            written.set(clients[by]!.clientID, Y.getState(clients[by]!.store, clients[by]!.clientID));
          }
          if (does === "resend") {
            // All it wrote itself since its last other write, as one update: Yjs joins values it replaced one after the other into one item.
            const { clientID } = clients[by]!;
            const known = Y.decodeStateVector(Y.encodeStateVector(clients[by]!));
            known.set(clientID, written.get(clientID) ?? 0);
            return void (arrives < 7 && arriving.push(Y.encodeStateAsUpdate(clients[by]!, Y.encodeStateVector(known))));
          }
          if (does !== "share") return void (arrives < (does === "write" ? 4 : isJoined ? 1 : 9) && arriving.push(updates.at(-1)!));
          Y.applyUpdate(clients[by]!, Y.encodeStateAsUpdate(clients[from]!));
        });
        for (const update of arriving) Y.applyUpdate(receiver, update);
        if (entryOf(receiver).has("type") || receiver.store.pendingStructs === null) return;
        const value = heldBackValues(receiver)(entryOf(receiver), "type");
        const landed = new Y.Doc();
        for (const update of [Y.encodeStateAsUpdate(receiver), ...updates]) Y.applyUpdate(landed, update);
        const isReceived = ({ client, clock }: Y.ID): boolean => clock < Y.getState(receiver.store, client) || held.has(`${client}:${clock}`);
        const itemsOf = (structs: readonly unknown[]): Y.Item[] => structs.filter((struct) => struct instanceof Y.Item);
        const held = new Set(itemsOf(Y.decodeUpdateV2(receiver.store.pendingStructs.update).structs).flatMap(({ id, length }) => Array.from({ length }, (_, i) => `${id.client}:${id.clock + i}`)));
        const origins = new Map(updates.flatMap((update) => itemsOf(Y.decodeUpdate(update).structs).map(({ id, origin }) => [`${id.client}:${id.clock}`, origin])));
        // A value it never got can come last, or be one the last was set on: no lookup can know then.
        for (let id: Y.ID | null | undefined = entryOf(landed)._map.get("type")?.lastId; id; id = origins.get(`${id.client}:${id.clock}`)) if (!isReceived(id)) return;
        expect(value).toBe(entryOf(landed).get("type"));
        found++;
      }),
      { numRuns: propertyRuns() * 5 },
    );
    // About one in 35 has such a value; too few runs to tell say nothing.
    if (propertyRuns() >= 1000) expect(found).toBeGreaterThan(propertyRuns() / 15);
  });

  for (const [name, value] of [["a string", () => "x"], ["a text", () => new Y.Text("x")], ["nothing", undefined]] as const) {
    it(`takes an update when a peer put ${name} in the place of a waiting block's parent`, () => {
      const { receiver, peer } = movedAndRetyped();
      const [move, typing, again] = peer.sent;
      Y.applyUpdate(receiver.ydoc, again!, fromPeer);
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(receiver.ydoc));
      const before = Y.encodeStateVector(other);
      if (value === undefined) other.getMap("blocks").delete("L0");
      else other.getMap("blocks").set("L0", value());
      Y.applyUpdate(receiver.ydoc, Y.encodeStateAsUpdate(other, before), fromPeer);
      expectInStep(receiver);
      for (const update of [move!, typing!]) {
        Y.applyUpdate(receiver.ydoc, update, fromPeer);
        expectInStep(receiver);
      }
      expect(receiver.editor.doc).toEqual(readDoc(receiver.ydoc, schema));
      expect(findBlock(receiver.editor.doc, "T")!.children!.map((child) => child.id)).toEqual(["a", "e", "f"]);
    });

    it(`undoes a removal when a peer put ${name} in the place of the block's parent`, () => {
      const { receiver } = movedBySecondUpdate("list_item");
      receiver.apply([{ type: "remove_block", blockId: "a" }]);
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(receiver.ydoc));
      const before = Y.encodeStateVector(other);
      if (value === undefined) other.getMap("blocks").delete("L0");
      else other.getMap("blocks").set("L0", value());
      Y.applyUpdate(receiver.ydoc, Y.encodeStateAsUpdate(other, before), fromPeer);
      receiver.editor.run("undo");
      expectInStep(receiver);
    });
  }

  it("checks a quote left empty by a paragraph that comes back elsewhere with other text", () => {
    const [receiver, one, two, three] = createReplicas(4, [
      { id: "Q", type: "blockquote", children: [paragraph("p", "quoted")] },
      paragraph("z", "end"),
      { id: "L", type: "bullet_list", children: [item("e")] },
    ]) as [Replica, Replica, Replica, Replica];
    one.apply([typeX]);
    one.apply([{ type: "set_block", blockId: "Q", blockType: "blockquote", attrs: {} }]);
    share(one, two);
    two.apply([{ type: "insert_block", parentId: "Q", index: 1, block: paragraph("n", "new") }]);
    share(two, three);
    // One transaction: the id leaves the quote and comes back at the end, with an entry and text of its own.
    three.apply([
      { type: "remove_block", blockId: "p" },
      { type: "insert_block", parentId: null, index: 3, block: paragraph("p", "again") },
    ]);
    Y.applyUpdate(receiver.ydoc, one.sent[1]!, fromPeer);
    Y.applyUpdate(receiver.ydoc, three.sent[0]!, fromPeer);
    expectInStep(receiver);
    expect(findBlock(receiver.editor.doc, "Q")).toMatchObject({ type: "", children: [] });
    expect(findBlock(receiver.editor.doc, "p")).toMatchObject({ content: [{ text: "again" }] });
    for (const update of [one.sent[0]!, two.sent[0]!]) {
      Y.applyUpdate(receiver.ydoc, update, fromPeer);
      expectInStep(receiver);
    }
    expect(receiver.editor.doc).toEqual(three.editor.doc);
  });
});

describe("several peers' updates delivered in any order (property)", () => {
  const edits = ["type", "rewrite", "insert", "remove", "move", "nest"] as const;
  /** Edits that also change types, and those that bring a removed block back. */
  const retypingEdits = [...edits, "retype", "remove waiting", "undo", "undo", "redo"] as const;
  type Edit = (typeof retypingEdits)[number];
  type Step =
    | { readonly kind: "edit"; readonly replica: number; readonly edit: Edit; readonly pick: number; readonly to: number }
    | { readonly kind: "deliver"; readonly to: number; readonly pick: number };
  const stepOf = (from: readonly Edit[]): fc.Arbitrary<Step> => fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), replica: fc.nat(2), edit: fc.constantFrom(...from), pick: fc.nat(1000), to: fc.nat(1000) }) },
    { weight: 4, arbitrary: fc.record({ kind: fc.constant("deliver" as const), to: fc.nat(2), pick: fc.nat(1000) }) },
  );

  const blocksIn = (doc: Doc): Block[] => {
    const all: Block[] = [];
    const visit = (block: Block): void => {
      all.push(block);
      block.children?.forEach(visit);
    };
    doc.blocks.forEach(visit);
    return all;
  };

  /**
   * The type a replica holds back for a block: the one a copy ends with once it gets the updates still
   * on their way. Undefined when that type, or one it was set on, comes from one of those updates instead.
   */
  function typeOnItsWay(replica: Replica, queue: readonly Uint8Array[], id: string): unknown {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(replica.ydoc));
    const entry = copy.getMap<Y.Map<unknown>>("blocks").get(id);
    // All of the queue: when two people gave it a type, the first to show needn't be the last.
    for (const update of queue) Y.applyUpdate(copy, update);
    const stored = entry?._map.get("type");
    if (stored === undefined || stored.deleted) return undefined;
    const structs = queue.flatMap((update) => Y.decodeUpdate(update).structs);
    // Nor can a replica tell that it ends with this one while it lacks a type this one was set on.
    for (let id: Y.ID | null = stored.lastId; id !== null; ) {
      const { client, clock: last } = id;
      const item: Y.Item | Y.GC = Y.getItem(copy.store, id);
      if (structs.some((struct) => struct.id.client === client && struct.id.clock <= last && item.id.clock < struct.id.clock + struct.length)) return undefined;
      id = item instanceof Y.Item ? item.origin : null;
    }
    return entry!.get("type");
  }

  /** The items of lists shown with no type that no one type takes together: once such a list gets a type, some show in another form. */
  const mixedItems = ({ editor, ydoc }: Replica): string[] =>
    blocksIn(editor.doc)
      .filter(({ type, children }) => type === "" && new Set(children?.map((child) => child.type)).size > 1)
      .flatMap(({ children }) => children!.map(({ id }) => `${id} ${String(ydoc.getMap<Y.Map<unknown>>("blocks").get(id)?.get("type") ?? "")}`));

  /** The items of lists whose type is on its way, as they show, each with its list. */
  const itemsBeforeRetype = ({ editor, ydoc }: Replica): string[] => {
    const entries = ydoc.getMap<Y.Map<unknown>>("blocks");
    return blocksIn(editor.doc)
      .filter(({ id, type }) => type.endsWith("_list") && entries.get(id)?.has("type") === false)
      .flatMap((list) => list.children!.map(({ id, type }) => `${id} ${type} in ${list.id}`));
  };

  /** The container a block, given as `storedOtherwise` does, is stored in. */
  const parentOf = ({ ydoc }: Replica, block: string): unknown => ydoc.getMap<Y.Map<unknown>>("blocks").get(block.slice(0, block.indexOf(" ")))!.get("parent");

  /** The blocks shown as another type than they are stored with, with that stored type. An empty document's placeholder isn't stored. */
  const storedOtherwise = ({ ydoc }: Replica): string[] => {
    const entries = ydoc.getMap<Y.Map<unknown>>("blocks");
    return blocksIn(readDoc(ydoc, schema)).flatMap(({ id, type }) => {
      if (!entries.has(id)) return [];
      const stored = entries.get(id)!.get("type") ?? "";
      return stored === type ? [] : [`${id} ${String(stored)}`];
    });
  };

  const textsIn = (doc: Doc): string[] => blocksIn(doc).flatMap(({ id, content }) => (content ? [`${id} ${contentText(content)}`] : []));

  /** One edit by a replica, on what its editor shows now. An edit its editor refuses (emptying a list) is left out. */
  function run(replica: Replica, each: Extract<Step, { kind: "edit" }>, id: string, queue: readonly Uint8Array[]): void {
    const all = blocksIn(replica.editor.doc);
    const lists = all.filter((block) => block.type.endsWith("_list"));
    const items = all.filter((block) => block.type.endsWith("_item"));
    const pickFrom = (blocks: readonly Block[], pick: number): Block | undefined => blocks[pick % Math.max(1, blocks.length)];
    const target = pickFrom(items, each.pick);
    const list = pickFrom(lists, each.to);
    /** An item as `listType` holds it: a task in a task list, a list item elsewhere. */
    const itemTypeIn = (listType: string): { blockType: string; attrs: Attrs } => (listType === "task_list" ? { blockType: "task_item", attrs: { checked: false } } : { blockType: "list_item", attrs: {} });
    const itemFor = (listType: string, name: string): Block => {
      const { blockType, attrs } = itemTypeIn(listType);
      return { ...item(name), type: blockType, ...(blockType === "task_item" ? { attrs } : {}) };
    };
    if (each.edit === "undo" || each.edit === "redo") {
      replica.editor.run(each.edit);
    } else if (each.edit === "retype") {
      if (!list) return;
      const type = ["bullet_list", "ordered_list", "task_list"].filter((other) => other !== list.type)[each.pick % 2]!;
      const { blockType, attrs } = itemTypeIn(type);
      replica.apply([
        { type: "set_block", blockId: list.id, blockType: type, attrs: type === "ordered_list" ? { start: 1 } : {} },
        ...list.children!.filter((child) => child.type !== blockType).map((child): Operation => ({ type: "set_block", blockId: child.id, blockType, attrs })),
      ]);
    } else if (each.edit === "remove waiting") {
      // A block whose type is on its way, one shown with no type first; undone at once half the time.
      const entries = replica.ydoc.getMap<Y.Map<unknown>>("blocks");
      const untyped = all.filter((block) => block.type === "");
      const removed = pickFrom(untyped.length > 0 ? untyped : all.filter((block) => entries.get(block.id)?.has("type") === false), each.pick);
      if (removed === undefined) return;
      const onItsWay = typeOnItsWay(replica, queue, removed.id);
      const parent = entries.get(removed.id)!.get("parent") as string | null;
      // The parent's type can be on its way too; when that isn't known, neither is what fits.
      const parentType = typeof parent === "string" ? entries.get(parent)!.get("type") ?? typeOnItsWay(replica, queue, parent) : null;
      // Two people can have retyped a list and its items: then the type it ends with need not take the one an item ends with.
      const childTypes = (removed.children ?? []).map((child) => entries.get(child.id)!.get("type") ?? typeOnItsWay(replica, queue, child.id));
      const texts = textsIn(replica.editor.doc);
      if (!replica.apply([{ type: "remove_block", blockId: removed.id }]) || each.to % 2 === 1) return;
      if (!replica.editor.run("undo").ok) return;
      expect(textsIn(replica.editor.doc)).toEqual(texts);
      if (typeof onItsWay !== "string" || parentType === undefined) return;
      // The type on its way is stored, unless the block's parent or a child doesn't allow it, with the types on their way for those.
      const entry = entries.get(removed.id)!;
      const allows = (parentType: unknown, type: unknown): boolean => (parentType === null ? schema.topLevel : schema.blocks[parentType as string]?.children)?.includes(type as string) ?? true;
      const isFitting = allows(parentType, onItsWay) && childTypes.every((type) => type !== undefined && allows(onItsWay, type));
      if (isFitting) expect(entry.get("type")).toBe(onItsWay);
    } else if (each.edit === "rewrite") {
      const container = pickFrom([...lists, ...items], each.pick);
      if (container) replica.apply([{ type: "set_block", blockId: container.id, blockType: container.type, attrs: container.attrs ?? {} }]);
    } else if (each.edit === "insert") {
      if (list) replica.apply([{ type: "insert_block", parentId: list.id, index: each.pick % (list.children!.length + 1), block: itemFor(list.type, id) }]);
    } else if (target === undefined) {
      return;
    } else if (each.edit === "type") {
      const text = target.children!.find((child) => child.content !== undefined);
      if (text) replica.apply([{ type: "insert_inline", blockId: text.id, offset: 0, inlines: [{ text: "x" }] }]);
    } else if (each.edit === "remove") {
      replica.apply([{ type: "remove_block", blockId: target.id }]);
    } else if (each.edit === "nest") {
      replica.apply([{ type: "insert_block", parentId: target.id, index: target.children!.length, block: { id: `${id}l`, type: "bullet_list", children: [item(id)] } }]);
    } else if (list && !blocksIn({ blocks: [target] }).includes(list)) {
      const { blockType, attrs } = itemTypeIn(list.type);
      replica.apply([
        { type: "move_block", blockId: target.id, parentId: list.id, index: 0 },
        ...(target.type === blockType ? [] : [{ type: "set_block" as const, blockId: target.id, blockType, attrs }]),
      ]);
    }
  }

  it("keeps every editor in step with its Y.Doc after each update, and all of them equal at the end", () => {
    let deliveries = 0;
    let compared = 0;
    fc.assert(
      fc.property(fc.array(stepOf(edits), { minLength: 5, maxLength: 30 }), (all) => {
        const replicas = createReplicas(3, [
          { id: "L0", type: "bullet_list", children: [item("a")] },
          { id: "L1", type: "bullet_list", children: [item("b"), item("c")] },
          { id: "L2", type: "ordered_list", attrs: { start: 1 }, children: [item("e")] },
        ]);
        const waiting: Uint8Array[][] = replicas.map(() => []);
        const deliver = (to: number, pick: number): void => {
          const queue = waiting[to]!;
          if (queue.length === 0) return;
          Y.applyUpdate(replicas[to]!.ydoc, queue.splice(pick % queue.length, 1)[0]!, fromPeer);
          deliveries++;
          if (expectInStep(replicas[to]!)) compared++;
        };
        all.forEach((each, i) => {
          if (each.kind === "deliver") return deliver(each.to, each.pick);
          const replica = replicas[each.replica]!;
          run(replica, each, `n${i}`, waiting[each.replica]!);
          expectInStep(replica);
          for (const update of replica.sent.splice(0)) waiting.forEach((queue, to) => to !== each.replica && queue.push(update));
        });
        waiting.forEach((queue, to) => {
          while (queue.length > 0) deliver(to, queue.length - 1);
        });
        // Yjs can keep updates waiting for good after some orders; a full sync brings the rest, as reconnecting does.
        for (const from of replicas) for (const to of replicas) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc), fromPeer);
        const expected = readDoc(replicas[0]!.ydoc, schema);
        for (const replica of replicas) {
          expectInStep(replica);
          expect(replica.editor.doc).toEqual(expected);
        }
      }),
      { numRuns: propertyRuns() },
    );
    // Most updates leave no block's place waiting, so the docs really are compared.
    expect(compared).toBeGreaterThan(deliveries / 2);
  }, 60_000);

  /** Plays the steps for three people, then delivers everything. Returns the document they all end with, and how many deliveries there were and could be compared. */
  function play(all: readonly Step[]): { readonly doc: Doc; readonly deliveries: number; readonly compared: number } {
    let deliveries = 0;
    let compared = 0;
    const replicas = createReplicas(3, [
      { id: "L0", type: "bullet_list", children: [item("a")] },
      { id: "L1", type: "task_list", children: ["b", "c"].map((id) => ({ ...item(id), type: "task_item", attrs: { checked: false } })) },
      { id: "L2", type: "ordered_list", attrs: { start: 1 }, children: [item("e")] },
    ]);
    const clashed = replicas.map(() => new Set<string>());
    const beforeRetype = replicas.map(() => new Set<string>());
    // The types somebody gave each list.
    const chosen = new Map([["L0", new Set(["bullet_list"])], ["L1", new Set(["task_list"])], ["L2", new Set(["ordered_list"])]]);
    const waiting: Uint8Array[][] = replicas.map(() => []);
    const deliver = (to: number, pick: number): void => {
      const queue = waiting[to]!;
      if (queue.length === 0) return;
      const replica = replicas[to]!;
      // Mostly the newest first, so that values often wait for an update before them.
      const at = pick % 3 === 0 ? pick % queue.length : queue.length - 1;
      Y.applyUpdate(replica.ydoc, queue.splice(at, 1)[0]!, fromPeer);
      deliveries++;
      if (expectInStep(replica)) compared++;
    };
    all.forEach((each, i) => {
      if (each.kind === "deliver") return deliver(each.to, each.pick);
      const replica = replicas[each.replica]!;
      const before = storedOtherwise(replica);
      for (const block of [...before, ...mixedItems(replica)]) clashed[each.replica]!.add(block);
      for (const block of itemsBeforeRetype(replica)) beforeRetype[each.replica]!.add(block);
      const lists = new Map(blocksIn(replica.editor.doc).map(({ id, type }) => [id, type]));
      run(replica, each, `n${i}`, waiting[each.replica]!);
      if (each.edit === "retype" || each.edit === "nest") {
        for (const { id, type } of blocksIn(replica.editor.doc)) if (type.endsWith("_list") && lists.get(id) !== type) chosen.set(id, (chosen.get(id) ?? new Set()).add(type));
      }
      // Only edits that clash leave a block stored as the schema doesn't allow: one alone never does.
      // Only undo and redo can bring back a block that was stored so when this person removed it, or an item of a mix.
      // They can also put an item back in a list as it was before someone retyped that list, when that arrived only in part.
      const isUndoing = each.edit === "undo" || each.edit === "redo" || each.edit === "remove waiting";
      if (before.length === 0) expect(storedOtherwise(replica).filter((block) => !isUndoing || !(clashed[each.replica]!.has(block) || beforeRetype[each.replica]!.has(`${block} in ${parentOf(replica, block)}`)))).toEqual([]);
      expectInStep(replica);
      for (const update of replica.sent.splice(0)) waiting.forEach((queue, to) => to !== each.replica && queue.push(update));
    });
    waiting.forEach((queue, to) => {
      while (queue.length > 0) deliver(to, queue.length - 1);
    });
    for (const from of replicas) for (const to of replicas) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc), fromPeer);
    const expected = readDoc(replicas[0]!.ydoc, schema);
    for (const replica of replicas) {
      expect(readDoc(replica.ydoc, schema)).toEqual(expected);
      expectInStep(replica);
      expect(replica.editor.doc).toEqual(expected);
      // Nobody gave a block the empty type, so none was stored for one whose type was on its way.
      expect(blocksIn(expected).filter((block) => block.type === "")).toEqual([]);
    }
    for (const { id, type } of blocksIn(expected)) if (type.endsWith("_list")) expect([...chosen.get(id)!]).toContain(type);
    return { doc: expected, deliveries, compared };
  }

  const edit = (replica: number, kind: Edit, pick = 0, to = 0): Step => ({ kind: "edit", replica, edit: kind, pick, to });
  const deliver = (to: number, pick: number): Step => ({ kind: "deliver", to, pick });
  /** Each list with its items and the lists in those: `L0 bullet_list: a list_item 'text' [n1l bullet_list: n1 list_item 'n1']`. */
  const listsOf = (lists: readonly Block[]): string[] =>
    lists.map(({ id, type, children }) => {
      const items = children!.map(({ id, type, children }) => [`${id} ${type} '${contentText(children![0]!.content!)}'`, ...listsOf(children!.slice(1)).map((nested) => `[${nested}]`)].join(" "));
      return `${id} ${type}: ${items.join(", ")}`;
    });

  it.each<[string, Step[], string[]]>([
    [
      "an item whose move out of a list is undone while someone retypes that list shows as an item of the new kind (#991)",
      [edit(2, "move", 2), edit(0, "type"), edit(1, "remove", 1), edit(2, "undo"), deliver(1, 0), edit(1, "move"), deliver(1, 0), deliver(1, 0), edit(1, "retype", 0, 1), deliver(2, 1), deliver(2, 0), deliver(2, 0), edit(2, "redo"), edit(2, "undo")],
      ["L0 bullet_list: a list_item 'xa'", "L1 bullet_list: c list_item 'c'", "L2 ordered_list: e list_item 'e'"],
    ],
    [
      "a list removed and brought back while an earlier change of the last one to retype it is missing has a type somebody gave it (#991)",
      [edit(0, "type"), edit(0, "retype", 0, 2), deliver(1, 1), edit(2, "retype", 0, 2), edit(2, "undo"), deliver(1, 1), edit(1, "remove waiting")],
      ["L0 bullet_list: a list_item 'xa'", "L1 task_list: b task_item 'b', c task_item 'c'", "L2 bullet_list: e list_item 'e'"],
    ],
    [
      "a list removed and brought back while two people retype it keeps its type when the new one doesn't take the item type of the other (#991)",
      [edit(2, "type"), edit(2, "retype", 0, 2), deliver(1, 1), edit(0, "type"), edit(0, "retype", 1, 2), deliver(1, 1), edit(1, "remove waiting")],
      ["L0 bullet_list: a list_item 'xxa'", "L1 task_list: b task_item 'b', c task_item 'c'", "L2 ordered_list: e list_item 'e'"],
    ],
    [
      "a list put in an item that someone else removes and brings back is in that item, also when the undo arrives before the removal",
      [edit(0, "nest", 1), edit(1, "remove", 1), deliver(0, 0), edit(2, "remove", 1), edit(2, "undo")],
      ["L0 bullet_list: a list_item 'a'", "L1 task_list: b task_item 'b' [n0l bullet_list: n0 list_item 'n0'], c task_item 'c'", "L2 ordered_list: e list_item 'e'"],
    ],
    [
      "an item beside the one whose list, removed by someone else, it was put in stays in its list when that one is moved to a list of another kind (#991)",
      [edit(2, "nest"), deliver(0, 0), edit(0, "move", 2, 1), edit(2, "undo"), deliver(0, 0), edit(0, "move", 0, 1)],
      ["L0 bullet_list: b list_item 'b'", "L1 task_list: a task_item 'a', c task_item 'c'", "L2 ordered_list: e list_item 'e'"],
    ],
    [
      "an item added to a list someone else removed stays when the item that list was in is moved to a list of another kind (#991)",
      [edit(1, "nest", 2), deliver(2, 0), edit(2, "retype", 1, 2), deliver(0, 0), deliver(0, 0), edit(0, "insert", 0, 2), edit(1, "undo"), edit(0, "nest"), deliver(0, 0), edit(0, "move", 3)],
      ["L0 bullet_list: c list_item 'c', a list_item 'a' [n7l bullet_list: n7 list_item 'n7']", "L1 task_list: b task_item 'b', n5 task_item 'n5'", "L2 ordered_list: e list_item 'e'"],
    ],
    [
      "a list whose new type arrived while it was empty has a type again when an item is brought back to it",
      [edit(1, "remove", 2), edit(2, "remove", 1), deliver(1, 0), edit(2, "retype", 0, 0), edit(2, "retype", 0, 1), deliver(1, 1), deliver(1, 0), edit(1, "undo")],
      ["L0 ordered_list: a list_item 'a'", "L1 task_list: c task_item 'c'", "L2 ordered_list: e list_item 'e'"],
    ],
  ])("%s", (_name, steps, lists) => {
    expect(listsOf(play(steps).doc.blocks)).toEqual(lists);
  });

  // Four tests that share the runs, so each has a time limit of its own: a run takes 10 to 20 ms in CI, spread over its steps.
  const parts = [1, 2, 3, 4];
  it.each(parts)("does so too with retypes, moves between kinds of list, and local removals and undo (#736, #748), part %s", () => {
    let deliveries = 0;
    let compared = 0;
    fc.assert(
      fc.property(fc.array(stepOf(retypingEdits), { minLength: 20, maxLength: 40 }), (all) => {
        const played = play(all);
        deliveries += played.deliveries;
        compared += played.compared;
      }),
      { numRuns: Math.ceil(propertyRuns() / parts.length) },
    );
    // The rest had a place waiting.
    expect(compared).toBeGreaterThan(deliveries / 2);
  });
});
