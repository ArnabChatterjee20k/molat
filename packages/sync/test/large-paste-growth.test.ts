// Counts the steps of a long paste into a shared document and of its undo, in its own file because the
// counter has to load the code itself (test-support/step-count.ts). It doesn't see the work inside Yjs:
// large-paste.test.ts holds the time of both against the budget.
import * as Y from "yjs";
import type { Editor } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { createEditor } = await loadCounted(() => import("@molat/engine"));
const { bindEditor, bindYDoc, readDoc } = await loadCounted(() => import("../src/index.ts"));

const bindings: { destroy(): void }[] = [];
afterEach(() => {
  for (const binding of bindings.splice(0)) binding.destroy();
});

/** An editor on a shared document of one line, with the caret inside it. */
function sharedEditor(): Editor {
  const ydoc = new Y.Doc();
  const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  writer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "a", type: "paragraph", content: [{ text: "ab" }] } }]);
  writer.destroy();
  const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: "ada" } });
  bindings.push(bindEditor(ydoc, editor));
  const caret = { blockId: "a", offset: 1 };
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret }, addToHistory: false }).ok).toBe(true);
  return editor;
}

const paste = (editor: Editor, lines: number): void => {
  expect(editor.run("insertText", { text: "some text\n".repeat(lines) }).ok).toBe(true);
  expect(editor.doc.blocks).toHaveLength(lines + 1);
};
const undo = (editor: Editor): void => {
  expect(editor.run("undo").ok).toBe(true);
  expect(editor.doc.blocks).toHaveLength(1);
};

describe("a long paste into a shared document", () => {
  it("takes steps that grow linearly with its lines, and so does its undo", () => {
    const [small, large] = [sharedEditor(), sharedEditor()];
    const pasting = measureGrowth(() => paste(small, 1000), () => paste(large, 8000));
    expect(pasting.ratio, pasting.text).toBeLessThan(LINEAR_LIMIT);
    const undoing = measureGrowth(() => undo(small), () => undo(large));
    expect(undoing.ratio, undoing.text).toBeLessThan(LINEAR_LIMIT);
  });
});
