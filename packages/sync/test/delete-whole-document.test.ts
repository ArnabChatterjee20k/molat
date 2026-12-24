import { expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, wholeDocSelection, type Block, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

// One person deletes the whole document while another types in its first line.

const fromPeer = Symbol("peer");
const textOf = ({ content }: Block): string => (content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");
const line = (id: string, type: string, text: string): Block => ({ id, type, ...(type === "heading" ? { attrs: { level: 1 } } : {}), content: [{ text }] });
const list: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [line("t", "paragraph", "Dear Sam")] }] };

it.each([
  ["a title", line("t", "heading", "Dear Sam")],
  ["a list", list],
])("keeps what someone else types in %s meanwhile, and undo brings the rest back", (_, first) => {
  const blocks = [first, line("b", "paragraph", "Thanks")];
  const start = new Y.Doc();
  const writer = bindYDoc(start, { onRemoteTransaction: () => {} });
  writer.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  writer.destroy();
  const [ann, ben] = ["ann", "ben"].map((id) => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(start), fromPeer);
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id } });
    bindEditor(ydoc, editor);
    return { ydoc, editor };
  }) as [{ ydoc: Y.Doc; editor: ReturnType<typeof createEditor> }, { ydoc: Y.Doc; editor: ReturnType<typeof createEditor> }];
  const sync = () => {
    for (const [from, to] of [[ann, ben], [ben, ann]] as const) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc), fromPeer);
    expect(ben.editor.doc).toEqual(ann.editor.doc);
  };
  ann.editor.apply({ ops: [], actor: ann.editor.actor, selectionAfter: wholeDocSelection(ann.editor.doc) });
  expect(ann.editor.run("deleteBackward").ok).toBe(true);
  ben.editor.apply({ ops: [], actor: ben.editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "t", offset: 5 }, head: { blockId: "t", offset: 5 } } });
  expect(ben.editor.run("insertText", { text: "old " }).ok).toBe(true);
  sync();
  expect(ann.editor.doc.blocks.map((block) => [block.id, block.type, textOf(block)])).toEqual([["t", "paragraph", "old "]]);

  expect(ann.editor.run("undo").ok).toBe(true);
  sync();
  // Ben's word can come after the text that returns around it; none of it is lost.
  const text = (block: Block): string => (block.children ? block.children.map(text).join("") : textOf(block));
  const [back, body] = ann.editor.doc.blocks as [Block, Block];
  expect([back.type, back.attrs ?? {}]).toEqual([first.type, first.attrs ?? {}]);
  expect([...(text(back) + text(body))].sort()).toEqual([..."Dear SamThanksold "].sort());
});
