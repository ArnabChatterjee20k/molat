// Undoing a change of a list's type after someone else added or moved items (#755), or changed its type too (#1133).
import { describe, expect, it } from "vitest";
import { textBlocks } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const list = (id: string, type: string, item: string, ...texts: string[]): Block => ({ id, type, children: texts.map((text, i) => ({ id: `${id}-item${i}`, type: item, children: [{ id: `${id}-line${i}`, type: "paragraph", content: [{ text }] }] })) });
const textIn = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");
const show = (blocks: readonly Block[]): string => blocks.map((block) => (block.children ? `${block.type}(${show(block.children)})` : textIn(block))).join(" ");

function putCaret(editor: Editor, text: string, offset: number): void {
  const caret = { blockId: [...textBlocks(editor.doc)].find((block) => textIn(block) === text)!.id, offset };
  editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
}

function open(...blocks: Block[]) {
  const pair = new Pair(blocks);
  const [ann, ben] = pair.sides.map((side) => side.editor) as [Editor, Editor];
  const run = (editor: Editor, ...command: Parameters<Editor["run"]>) => {
    expect(editor.run(...command).ok).toBe(true);
    pair.settle();
  };
  const shown = () => {
    expect(show(ann.doc.blocks)).toBe(show(ben.doc.blocks));
    return show(ann.doc.blocks);
  };
  return { pair, ann, ben, run, shown };
}

describe("undoing a change of a list's type (#755)", () => {
  it("also changes an item that someone added since, and redo changes it back", () => {
    const { ann, ben, run, shown } = open(list("l", "bullet_list", "list_item", "one"));
    putCaret(ann, "one", 3);
    run(ann, "toggleList", { type: "task_list" });
    putCaret(ben, "one", 3);
    run(ben, "splitBlock");
    run(ben, "insertText", { text: "two" });
    run(ann, "undo");
    expect(shown()).toBe("bullet_list(list_item(one) list_item(two))");
    run(ann, "redo");
    expect(shown()).toBe("task_list(task_item(one) task_item(two))");
    run(ben, "undo");
    run(ben, "undo");
    expect(shown()).toBe("task_list(task_item(one))");
  });

  it("gives an item the type of the list that someone moved it to since", () => {
    const { pair, ann, ben, run, shown } = open(list("l", "bullet_list", "list_item", "one", "two"), list("m", "task_list", "task_item", "three"));
    putCaret(ann, "one", 0);
    run(ann, "toggleList", { type: "task_list" });
    ben.apply({ ops: [{ type: "move_block", blockId: "l-item1", parentId: "m", index: 1 }], actor: ben.actor });
    pair.settle();
    run(ann, "undo");
    expect(shown()).toBe("bullet_list(list_item(one)) task_list(task_item(three) task_item(two))");
  });

  it("gives the items the type that comes back when someone changed the list's type since (#1133)", () => {
    const { ann, ben, run, shown } = open(list("l", "bullet_list", "list_item", "one", "two"));
    putCaret(ben, "one", 0);
    run(ben, "toggleList", { type: "ordered_list" });
    putCaret(ann, "one", 0);
    run(ann, "toggleList", { type: "task_list" });
    run(ben, "undo");
    expect(shown()).toBe("bullet_list(list_item(one) list_item(two))");
  });

  it("gives an item that goes back into the list the type that someone gave the list since (#1133)", () => {
    const { ann, ben, run, shown } = open(list("l", "bullet_list", "list_item", "one", "two"));
    putCaret(ben, "one", 0);
    run(ben, "deleteBackward");
    expect(shown()).toBe("one bullet_list(list_item(two))");
    putCaret(ann, "two", 0);
    run(ann, "toggleList", { type: "task_list" });
    run(ben, "undo");
    expect(shown()).toBe("task_list(task_item(one) task_item(two))");
  });

  it("brings back every line that was removed before two people changed the list's type (#1133)", () => {
    const { pair, ann, ben, run, shown } = open(list("l", "bullet_list", "list_item", "two"));
    ben.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "first", type: "paragraph", content: [{ text: "one" }] } }], actor: ben.actor, addToHistory: false });
    ben.apply({ ops: [{ type: "remove_block", blockId: "first" }], actor: ben.actor });
    pair.settle();
    putCaret(ben, "two", 0);
    run(ben, "toggleList", { type: "ordered_list" });
    putCaret(ann, "two", 0);
    run(ann, "toggleList", { type: "task_list" });
    run(ben, "undo");
    run(ben, "undo");
    expect(shown()).toBe("one bullet_list(list_item(two))");
  });
});
