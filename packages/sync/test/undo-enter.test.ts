// Undoing an Enter that other people edited around, with everyone on their own copy (#741).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, textBlocks, type Block, type Editor } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

/** Two people on one paragraph. Each edit reaches the other before the next one. */
function together(text: string) {
  const first = new Y.Doc();
  bindYDoc(first, { onRemoteTransaction: () => {} }).applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text }] } }]);
  const people = ["ann", "bob"].map((id) => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first));
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id } });
    bindEditor(ydoc, editor);
    return { editor, ydoc };
  });
  const deliver = () => {
    for (const from of people) for (const to of people) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
  };
  const lines = (editor: Editor) => [...textBlocks(editor.doc)].map((block: Block) => block.content!.map((inline) => ("text" in inline ? inline.text : "")).join(""));
  return {
    ann: people[0]!.editor,
    bob: people[1]!.editor,
    /** Puts the caret on a line and runs a command there. */
    act(editor: Editor, line: number, offset: number, command: "splitBlock" | "insertText", args?: { text: string }) {
      const point = { blockId: [...textBlocks(editor.doc)][line]!.id, offset };
      expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point }, addToHistory: false }).ok).toBe(true);
      expect((args ? editor.command("insertText", args) : editor.command("splitBlock")).ok).toBe(true);
      deliver();
    },
    undo(editor: Editor) {
      const result = editor.command("undo");
      deliver();
      return result.ok;
    },
    /** The lines, the same for everyone. */
    lines() {
      const [mine, theirs] = people.map(({ editor }) => lines(editor));
      expect(mine).toEqual(theirs);
      return mine;
    },
  };
}

describe("undoing an Enter that reached someone else", () => {
  it("keeps what they typed on the new line above", () => {
    const { ann, bob, act, undo, lines } = together("hello");
    act(ann, 0, 0, "splitBlock");
    act(bob, 0, 0, "insertText", { text: "bob" });
    expect(lines()).toEqual(["bob", "hello"]);
    undo(ann);
    expect(lines()).toEqual(["bob", "hello"]);
  });

  it("joins the two halves it separated after their Enter earlier in the line", () => {
    const { ann, bob, act, undo, lines } = together("abcdefghij");
    act(ann, 0, 7, "splitBlock");
    act(bob, 0, 3, "splitBlock");
    expect(lines()).toEqual(["abc", "defg", "hij"]);
    expect(undo(ann)).toBe(true);
    expect(lines()).toEqual(["abc", "defghij"]);
    expect(undo(bob)).toBe(true);
    expect(lines()).toEqual(["abcdefghij"]);
  });
});
