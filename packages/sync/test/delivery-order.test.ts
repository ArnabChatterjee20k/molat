// One peer's updates can reach a replica in any order (Yjs holds back an update until the ones it
// depends on arrive). Whatever the order, the receiving editor must refuse nothing and end up
// equal to the Y.Doc it is bound to.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { createEditor, defaultSchemaSpec, findBlock, type Attrs, type Block, type Editor, type Operation } from "@molat/engine";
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
