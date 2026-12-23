// Undoing the insertion of a quote others moved a block into, with everyone on their own copy (#780).
import { expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, type Block, type Editor, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

it.each(["text", ""])("keeps a paragraph (%j) someone moved into the quote", (text) => {
  const first = new Y.Doc();
  bindYDoc(first, { onRemoteTransaction: () => {} }).applyOperations([paragraph("x", text), paragraph("z", "z")].map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  const people = ["ann", "bob"].map((id) => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first));
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id } });
    bindEditor(ydoc, editor);
    return { editor, ydoc };
  });
  const [ann, bob] = people.map(({ editor }) => editor) as [Editor, Editor];
  const deliver = () => {
    for (const from of people) for (const to of people) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
  };
  const edit = (editor: Editor, op: Operation) => {
    expect(editor.apply({ ops: [op], actor: editor.actor }).ok).toBe(true);
    deliver();
  };
  edit(ann, { type: "insert_block", parentId: null, index: 2, block: { id: "quote", type: "blockquote", children: [paragraph("own", "own")] } });
  edit(bob, { type: "move_block", blockId: "x", parentId: "quote", index: 1 });
  ann.command("undo");
  deliver();
  for (const { doc } of [ann, bob]) expect(doc.blocks).toEqual([paragraph("z", "z"), { id: "quote", type: "blockquote", children: [paragraph("own", ""), paragraph("x", text)] }]);
});
