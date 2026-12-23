// An edit outside a table must not search the table again (#707 review). Counted, not timed: test-support/step-count.ts.
import { expect, it } from "vitest";
import * as Y from "yjs";
import type { Block } from "@molat/engine";
import { loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { createEditor } = await loadCounted(() => import("@molat/engine"));
const { bindEditor, bindYDoc, readDoc } = await loadCounted(() => import("../src/index.ts"));

const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: "text" }] });

/** An editor with a paragraph and a table of `rows` rows under it, where the table was looked at once. */
function open(rows: number) {
  const columns = ["c0", "c1"];
  const table: Block = {
    id: "t",
    type: "table",
    children: [
      ...columns.map((id): Block => ({ id, type: "table_column" })),
      ...Array.from({ length: rows }, (_, r): Block => ({ id: `r${r}`, type: "table_row", children: columns.map((column) => ({ id: `${column}r${r}`, type: "table_cell", attrs: { column }, children: [p(`p${column}r${r}`)] })) })),
    ],
  };
  const ydoc = new Y.Doc();
  bindYDoc(ydoc, { onRemoteTransaction: () => {} }).applyOperations([p("above"), table].map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: "me" } });
  bindEditor(ydoc, editor, { canWrite: true });
  const enter = (): void => {
    const caret = { blockId: "above", offset: 0 };
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }).ok).toBe(true);
    expect(editor.run("splitBlock").ok).toBe(true);
  };
  enter();
  return enter;
}

it("Enter outside a table costs the same however large the table is", () => {
  const [small, large] = [open(50), open(400)];
  const growth = measureGrowth(small, large, 1.5);
  expect(growth.ratio, growth.text).toBeLessThan(1.5);
});
