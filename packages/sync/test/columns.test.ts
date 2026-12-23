// Two people in one layout of columns: whatever they do at once, both see the same, no text is lost, and a layout left with a wrong number of columns is put right by the next edit in it.
import { describe, expect, it } from "vitest";
import { validateDoc, type Block, type Doc, type Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const layout = (...columns: Block[][]): Block => ({ id: "layout", type: "column_layout", children: columns.map((children, i) => ({ id: `c${i + 1}`, type: "layout_column", children })) });
const outline = (blocks: readonly Block[]): string =>
  blocks
    .map((b): string => (b.type === "column_layout" ? `[${b.children!.map((column) => outline(column.children!)).join(" | ")}]` : (b.content ?? []).map((i) => ("text" in i ? i.text : "")).join("") || "-"))
    .join(" ");

type Edit = (editor: Editor) => void;
const at = (editor: Editor, blockId: string, offset: number): void => {
  const point = { blockId, offset };
  expect(editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
};
const run = (editor: Editor, command: string, args?: Record<string, unknown>): void => {
  const result = editor.run(command, args);
  expect(result.ok ? "" : result.error.message, command).toBe("");
};
const type = (blockId: string, offset: number, text: string): Edit => (editor) => {
  at(editor, blockId, offset);
  run(editor, "insertText", { text });
};
const columns = (count: number): Edit => (editor) => run(editor, "setColumns", { count, columnsId: "layout" });

/** Both edit without seeing the other's edit, then get it. */
function together(blocks: Block[], ana: Edit, ben: Edit): Pair & { shown(): string } {
  const pair = new Pair(blocks);
  ana(pair.sides[0].editor);
  ben(pair.sides[1].editor);
  pair.settle();
  pair.expectEditorsMatch();
  const shown = (): string => {
    const doc: Doc = pair.sides[1].editor.doc;
    const valid = validateDoc(doc, pair.sides[1].editor.schema);
    expect(valid.ok ? "" : valid.error.message).toBe("");
    return outline(doc.blocks);
  };
  return Object.assign(pair, { shown });
}
const three = (): Block[] => [layout([p("a")], [p("b")], [p("c")]), p("y")];

describe("columns two people edit at once", () => {
  it("keeps what one types in a column the other takes away", () => {
    expect(together(three(), columns(2), type("c", 1, "!")).shown()).toBe("[a | b c!] y");
    expect(together(three(), columns(1), type("c", 1, "!")).shown()).toBe("a b c! y");
  });

  it("keeps a line one adds in a column the other takes away", () => {
    const newLine: Edit = (editor) => {
      at(editor, "c", 1);
      run(editor, "splitBlock");
      run(editor, "insertText", { text: "new" });
    };
    for (const count of [1, 2]) {
      const words = together(three(), columns(count), newLine).shown();
      expect(words, String(count)).toContain("new");
      expect(words).toContain("c");
    }
  });

  it("keeps a column one adds and writes in while the other takes the columns away", () => {
    const pair = together(three(), columns(1), (editor) => {
      columns(4)(editor);
      const added = editor.doc.blocks[0]!.children![3]!.children![0]!.id;
      type(added, 0, "new")(editor);
    });
    expect(pair.shown()).toContain("new");
  });

  it("has both columns when both add one, and the next edit in it makes five four", () => {
    expect(together([layout([p("a")], [p("b")]), p("y")], columns(3), columns(3)).shown()).toBe("[a | b | - | -] y");
    const pair = together(three(), columns(4), columns(4));
    expect(pair.shown()).toBe("[a | b | c | - | -] y");
    type("a", 1, "!")(pair.sides[0].editor);
    pair.settle();
    pair.expectEditorsMatch();
    expect(pair.shown()).toBe("[a! | b | c | -] y");
    run(pair.sides[0].editor, "undo");
    pair.settle();
    pair.expectEditorsMatch();
    expect(pair.shown()).toBe("[a | b | c | - | -] y");
  });

  it("shows one column left by two removals at once, and the next edit takes it out", () => {
    const remove = (id: string): Edit => (editor) => expect(editor.apply({ ops: [{ type: "remove_block", blockId: id }], actor: editor.actor }).ok).toBe(true);
    const pair = together(three(), remove("c1"), remove("c3"));
    expect(pair.shown()).toBe("[b] y");
    type("b", 1, "!")(pair.sides[1].editor);
    pair.settle();
    pair.expectEditorsMatch();
    expect(pair.shown()).toBe("b! y");
  });

  it("goes when every column is taken away", () => {
    const remove = (...ids: string[]): Edit => (editor) => expect(editor.apply({ ops: ids.map((blockId) => ({ type: "remove_block" as const, blockId })), actor: editor.actor }).ok).toBe(true);
    expect(together([layout([p("a")], [p("b")]), p("y")], remove("c1"), remove("c2")).shown()).toBe("y");
  });

  it("both taking the columns away, or to different numbers, keeps each text once", () => {
    expect(together(three(), columns(1), columns(1)).shown()).toBe("a b c y");
    const words = together(three(), columns(1), columns(2)).shown();
    expect(words.replace(/[[\]|]/g, " ").split(/\s+/).filter((word) => /[abcy]/.test(word)).sort()).toEqual(["a", "b", "c", "y"]);
  });
});
