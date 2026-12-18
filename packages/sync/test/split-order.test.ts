// Blocks split off another sort by their text (see LAYOUT.md). These cases check that the binding's
// editor Doc keeps matching what its own Y.Doc reads as, after local edits and after delivery.
import { describe, expect, it } from "vitest";
import { MAX_BLOCK_DEPTH, type Block } from "@molat/engine";
import { blocksOf, writePosition } from "../src/layout.ts";
import { keyBetween } from "../src/order-key.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { IdSource, editRandomly } from "./support/random-edits.ts";

function seed(replica: Replica): void {
  replica.edit([
    { type: "insert_block", parentId: null, index: 0, block: { id: "p0", type: "paragraph", content: [{ text: "hello world" }] } },
    { type: "insert_block", parentId: null, index: 1, block: { id: "q0", type: "quote", children: [{ id: "p1", type: "paragraph", content: [{ text: "quoted" }] }] } },
    { type: "insert_block", parentId: null, index: 2, block: { id: "h0", type: "heading", attrs: { level: 1 }, content: [{ text: "title" }] } },
  ]);
}

function expectAllMatch(replicas: readonly Replica[]): void {
  const expected = storedDoc(replicas[0]!);
  for (const replica of replicas) {
    expect(storedDoc(replica), `${replica.name} Y.Doc`).toEqual(expected);
    expect(editorDoc(replica), `${replica.name} editor Doc`).toEqual(expected);
  }
}

describe("blocks split off another", () => {
  it("a block inserted into a shared text in front of a split-off block re-sorts that text", () => {
    const net = new Network();
    const a = net.add("a", 1);
    const b = net.add("b", 2);
    a.edit([
      { type: "insert_block", parentId: null, index: 0, block: { id: "A", type: "paragraph", content: [{ text: "abc" }] } },
      { type: "insert_block", parentId: null, index: 1, block: { id: "Q", type: "quote", children: [{ id: "I", type: "image", attrs: { src: "i.png" } }] } },
    ]);
    a.edit([{ type: "split_block", blockId: "A", offset: 1, newBlockId: "S" }]);
    a.edit([{ type: "split_block", blockId: "A", offset: 1, newBlockId: "M" }]);
    a.edit([{ type: "move_block", blockId: "M", parentId: "Q", index: 0 }]);
    a.edit([{ type: "insert_block", parentId: null, index: 3, block: { id: "X", type: "paragraph", content: [{ text: "x" }] } }]);
    expect(editorDoc(a).blocks.map((block) => block.id)).toEqual(["A", "S", "Q", "X"]);
    expect(editorDoc(a), "a: editor Doc vs Y.Doc").toEqual(storedDoc(a));
    net.settle();
    expectAllMatch([a, b]);
  });

  it("a remote insert of a split-off block takes its key from its text (3 replicas, out of order)", () => {
    const net = new Network(2);
    const replicas = [net.add("r0", 1), net.add("r1", 2), net.add("r2", 3)];
    const [r0, , r2] = replicas;
    seed(r0!);
    net.settle();
    const ids = new IdSource();
    editRandomly(r0!, 1256490164, ids);
    net.deliver(773419649);
    editRandomly(r2!, 2136932125, ids);
    editRandomly(r0!, 644870139, ids);
    net.settle();
    expectAllMatch(replicas);
  });

  it("a block hidden past the depth limit sorts by its text when a local move shows it again", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    // A chain c0 > c1 > … holding MAX_BLOCK_DEPTH - 1 levels and the image `end` in the last (c97 also holds an image
    // `keep`, so the chain stays shown when what is below it is not, and c0 the image `top`, so c0 keeps a child
    // when c1 moves out), and a quote Q at the top level with A and Z in it.
    const image = (id: string): Block => ({ id, type: "image", attrs: { src: `${id}.png` } });
    let chain: Block = { id: `c${MAX_BLOCK_DEPTH - 2}`, type: "quote", children: [image("end")] };
    for (let i = MAX_BLOCK_DEPTH - 3; i >= 0; i--) {
      chain = { id: `c${i}`, type: "quote", children: i === MAX_BLOCK_DEPTH - 3 ? [chain, image("keep")] : i === 0 ? [chain, image("top")] : [chain] };
    }
    a.edit([
      { type: "insert_block", parentId: null, index: 0, block: chain },
      {
        type: "insert_block",
        parentId: null,
        index: 1,
        block: {
          id: "Q",
          type: "quote",
          children: [
            { id: "A", type: "paragraph", content: [{ text: "abc" }] },
            { id: "Z", type: "paragraph", content: [{ text: "z" }] },
          ],
        },
      },
    ]);
    net.settle();
    // One replica splits A while the other moves A after Z: the split-off S sorts after A, wherever A went.
    a.edit([{ type: "split_block", blockId: "A", offset: 1, newBlockId: "S" }]);
    b.edit([{ type: "move_block", blockId: "A", parentId: "Q", index: 1 }]);
    net.settle();
    expectAllMatch([a, b]);
    // A peer moves Q into the last level of the chain: its children pass the limit, so Q (left without a shown child) is hidden with them.
    b.ydoc.transact(() => writePosition(blocksOf(b.ydoc).get("Q")!, `c${MAX_BLOCK_DEPTH - 2}`, keyBetween(null, null)));
    net.settle();
    expect(a.binding.isShown("Q")).toBe(false);
    expect(a.binding.isShown("S")).toBe(false);
    expectAllMatch([a, b]);
    // The replica that split moves the chain up a level (c1 to the top level), which shows Q and its children again.
    a.edit([{ type: "move_block", blockId: "c1", parentId: null, index: 1 }]);
    expect(a.binding.isShown("S")).toBe(true);
    expect(editorDoc(a), "a: editor Doc vs Y.Doc right after the move").toEqual(storedDoc(a));
    net.settle();
    expectAllMatch([a, b]);
  });
});
