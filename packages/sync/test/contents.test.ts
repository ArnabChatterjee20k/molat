// Two people and one table of contents: its depth and the headings change at once, and both list the same.
import { expect, it } from "vitest";
import { contentsEntries, contentsDepth, type Block, type Doc } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const h = (id: string, level: number): Block => ({ id, type: "heading", attrs: { level }, content: [{ text: id }] });
const listed = (doc: Doc) => contentsEntries(doc.blocks, contentsDepth(doc.blocks.find((block) => block.type === "table_of_contents")?.attrs)).map(({ text }) => text);

it("a depth set by one and a heading written by the other both stay, and undo takes back only one's own", () => {
  const pair = new Pair([{ id: "toc", type: "table_of_contents" }, h("a", 1), h("b", 4)]);
  const [ana, ben] = pair.sides;
  expect(ana.editor.run("setBlockAttrs", { blockId: "toc", attrs: { depth: 6 } }).ok).toBe(true);
  ben.editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 3, block: h("c", 2) }], actor: ben.editor.actor });
  pair.settle();
  pair.expectEditorsMatch();
  for (const { editor } of pair.sides) expect(listed(editor.doc)).toEqual(["a", "b", "c"]);
  ana.editor.run("undo");
  pair.settle();
  for (const { editor } of pair.sides) expect(listed(editor.doc)).toEqual(["a", "c"]);
});

it("removed by one while the other sets its depth, it is gone for both", () => {
  const pair = new Pair([{ id: "toc", type: "table_of_contents" }, h("a", 1)]);
  const [ana, ben] = pair.sides;
  ana.editor.apply({ ops: [{ type: "remove_block", blockId: "toc" }], actor: ana.editor.actor });
  ben.editor.run("setBlockAttrs", { blockId: "toc", attrs: { depth: 1 } });
  pair.settle();
  pair.expectEditorsMatch();
  for (const { editor } of pair.sides) expect(editor.doc.blocks.map((block) => block.id)).toEqual(["a"]);
});
