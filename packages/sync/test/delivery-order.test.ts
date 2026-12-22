// One peer's updates can reach a replica in any order (Yjs holds back an update until the ones it
// depends on arrive). Whatever the order, the receiving editor must refuse nothing and end up
// equal to the Y.Doc it is bound to.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { createEditor, defaultSchemaSpec, findBlock, validateDoc, type Attrs, type Block, type Doc, type Editor, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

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
 * The same goes for its place, so then only the doc's validity is checked. Returns whether the docs were compared.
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
  for (const entry of entries.values()) if (!entry.has("parent") || !entry.has("order")) return false;
  const withoutWaiting = (blocks: readonly Block[]): unknown[] =>
    blocks.map(({ type, attrs, children, ...rest }) => ({
      ...rest,
      ...(entries.get(rest.id)!.has("type") ? { type } : {}),
      ...(entries.get(rest.id)!.has("attrs") ? { attrs } : {}),
      ...(children ? { children: withoutWaiting(children) } : {}),
    }));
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

describe("several peers' updates delivered in any order (property)", () => {
  type Step =
    | { readonly kind: "edit"; readonly replica: number; readonly edit: "type" | "rewrite" | "insert" | "remove" | "move" | "nest"; readonly pick: number; readonly to: number }
    | { readonly kind: "deliver"; readonly to: number; readonly pick: number };
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), replica: fc.nat(2), edit: fc.constantFrom("type" as const, "rewrite" as const, "insert" as const, "remove" as const, "move" as const, "nest" as const), pick: fc.nat(1000), to: fc.nat(1000) }) },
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

  /** One edit by a replica, on what its editor shows now. An edit its editor refuses (emptying a list) is left out. */
  function run(replica: Replica, each: Extract<Step, { kind: "edit" }>, id: string): void {
    const all = blocksIn(replica.editor.doc);
    const lists = all.filter((block) => block.type.endsWith("_list"));
    const items = all.filter((block) => block.type === "list_item");
    const pickFrom = (blocks: readonly Block[], pick: number): Block | undefined => blocks[pick % Math.max(1, blocks.length)];
    const target = pickFrom(items, each.pick);
    const list = pickFrom(lists, each.to);
    if (each.edit === "rewrite") {
      const container = pickFrom([...lists, ...items], each.pick);
      if (container) replica.apply([{ type: "set_block", blockId: container.id, blockType: container.type, attrs: container.attrs ?? {} }]);
    } else if (each.edit === "insert") {
      if (list) replica.apply([{ type: "insert_block", parentId: list.id, index: each.pick % (list.children!.length + 1), block: item(id) }]);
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
      replica.apply([{ type: "move_block", blockId: target.id, parentId: list.id, index: 0 }]);
    }
  }

  it("keeps every editor in step with its Y.Doc after each update, and all of them equal at the end", () => {
    let deliveries = 0;
    let compared = 0;
    fc.assert(
      fc.property(fc.array(step, { minLength: 5, maxLength: 30 }), (all) => {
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
          run(replica, each, `n${i}`);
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
});
