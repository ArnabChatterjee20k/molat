// Undoing one step that took text from several lines, after someone else removed or replaced one of them (#1300).
import { describe, expect, it } from "vitest";
import { contentText, findBlock, textBlocks, type Block, type BlockId, type Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const list = (text: string): Block => ({ id: "new", type: "bullet_list", children: [{ id: "newi", type: "list_item", children: [line("newp", text)] }] });
const cell = (id: string, column: string, text: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [line(`${id}p`, text)] });
const table: Block = {
  id: "table",
  type: "table",
  children: [
    { id: "c1", type: "table_column" },
    { id: "c2", type: "table_column" },
    ...["Mon", "Tue", "Wed"].map((day): Block => ({ id: day, type: "table_row", children: [cell(`${day}1`, "c1", `Tea ${day}`), cell(`${day}2`, "c2", `Rice ${day}`)] })),
  ],
};

const linesOf = (editor: Editor): string[] => [...textBlocks(editor.doc)].map(({ content }) => contentText(content!)).filter((text) => text !== "");

function select(editor: Editor, from: BlockId, to: BlockId = from): void {
  const end = contentText(findBlock(editor.doc, to)!.content!).length;
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: from, offset: 0 }, head: { blockId: to, offset: end } } }).ok).toBe(true);
}

function run(editor: Editor, command: string, args?: Record<string, unknown>): void {
  const ran = editor.run(command, args);
  if (!ran.ok) throw new Error(ran.error.message);
}

function start(blocks: readonly Block[]) {
  const pair = new Pair(blocks);
  const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
  const lines = (): string[] => {
    pair.settle();
    expect(ann.doc).toEqual(ben.doc);
    return linesOf(ann);
  };
  return { pair, ann, ben, lines };
}

describe("undoing a step over several lines when one of them is gone", () => {
  const cleared = () => {
    const session = start([table, line("end", "End")]);
    session.ann.apply({ ops: ["Mon", "Tue", "Wed"].flatMap((day) => [1, 2].map((n) => ({ type: "remove_inline", blockId: `${day}${n}p`, offset: 0, length: contentText(findBlock(session.ann.doc, `${day}${n}p`)!.content!).length }) as const)), actor: session.ann.actor });
    expect(session.lines()).toEqual(["End"]);
    return session;
  };

  it("brings back the other rows of a cleared table after someone removed an empty row", () => {
    const { ann, ben, lines } = cleared();
    select(ben, "Tue1p");
    run(ben, "deleteRow");
    expect(lines()).toEqual(["End"]);
    run(ann, "undo");
    expect(lines()).toEqual(["Tea Mon", "Rice Mon", "Tea Wed", "Rice Wed", "End"]);
  });

  it("doesn't count what was in a row as lost once someone removed the row", () => {
    const { ann, ben, lines } = start([table, line("end", "End")]);
    select(ann, "Tue1p");
    run(ann, "deleteBackward");
    select(ann, "Mon1p");
    run(ann, "insertText", { text: "Milk" });
    lines();
    select(ben, "Tue2p");
    run(ben, "deleteRow");
    lines();
    run(ann, "undo");
    expect(lines()).toEqual(["Tea Mon", "Rice Mon", "Tea Wed", "Rice Wed", "End"]);
  });

  it("brings back the other cells of a cleared table after someone pasted a list in one", () => {
    const { ann, ben, lines } = cleared();
    select(ben, "Tue1p");
    run(ben, "insertContent", { blocks: [list("Milk")] });
    expect(lines()).toEqual(["Milk", "End"]);
    run(ann, "undo");
    expect(lines()).toEqual(["Tea Mon", "Rice Mon", "Milk", "Rice Tue", "Tea Wed", "Rice Wed", "End"]);
  });

  const foos = () => start([line("a", "one foo"), line("b", "foo"), line("c", "foo two")]);
  const ranges = [{ blockId: "a", from: 4, to: 7 }, { blockId: "b", from: 0, to: 3 }, { blockId: "c", from: 0, to: 3 }];

  it("brings back the other words of a replace-all after someone removed the line that it emptied", () => {
    const { ann, ben, lines } = foos();
    run(ann, "replaceText", { text: "", ranges });
    lines();
    select(ben, "b");
    run(ben, "deleteBackward");
    lines();
    run(ann, "undo");
    expect(lines()).toEqual(["one foo", "foo two"]);
  });

  it.each(["", "bar"])("brings back the other words of a replace-all with '%s' after someone pasted a list over one line", (text) => {
    const { ann, ben, lines } = foos();
    run(ann, "replaceText", { text, ranges });
    lines();
    select(ben, "b");
    run(ben, "insertContent", { blocks: [list("Milk")] });
    lines();
    run(ann, "undo");
    expect(lines()).toEqual(["one foo", "Milk", "foo two"]);
  });

  const selectRange = (editor: Editor, blockId: BlockId, from: number, to: number) => editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } } });

  it("undoes a list pasted over a word that the other person's undo put back since", () => {
    const { ann, ben, lines } = start([line("a", "Call the bank"), { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [line("m", "Buy milk today")] }] }]);
    selectRange(ann, "m", 0, 0);
    run(ann, "insertContent", { blocks: [list("Tea")] });
    lines();
    selectRange(ben, [...textBlocks(ben.doc)].find(({ content }) => contentText(content!) === "Buy milk today")!.id, 9, 14);
    run(ben, "insertContent", { blocks: [list("Eggs")] });
    lines();
    run(ann, "undo");
    expect(lines()).toEqual(["Call the bank", "Buy milk today", "Eggs"]);
    run(ben, "undo");
    expect(lines()).toEqual(["Call the bank", "Buy milk today"]);
  });

  it.each(["typed the same word elsewhere", "deleted the same word elsewhere and took that back"])("is still refused when someone %s since", (how) => {
    const { ann, ben, lines } = start([line("a", "Buy milk"), line("b", "Buy tea")]);
    selectRange(ann, "a", 0, 3);
    run(ann, "insertContent", { blocks: [list("A")] });
    lines();
    select(ben, "a");
    run(ben, "insertContent", { blocks: [list("B")] });
    if (how.startsWith("typed")) {
      selectRange(ben, "b", 7, 7);
      run(ben, "insertText", { text: " Buy" });
    } else {
      selectRange(ben, "b", 0, 3);
      run(ben, "deleteBackward");
      run(ben, "undo");
    }
    const before = lines();
    expect(ann.command("undo")).toMatchObject({ ok: false, error: { code: "undo_conflict" } });
    expect(lines()).toEqual(before);
  });

  const removeLast = (ben: Editor) => {
    const end = (blockId: BlockId) => ({ blockId, offset: contentText(findBlock(ben.doc, blockId)!.content!).length });
    ben.apply({ ops: [], actor: ben.actor, selectionAfter: { kind: "text", anchor: end("b"), head: end("c") } });
    run(ben, "deleteBackward");
  };
  // Each new text holds the old one, so the old one seems to be there all along.
  describe.each(["Acme Inc", "The Acme"])("a replace-all of 'Acme' with '%s'", (text) => {
    it.each([
      { how: "deleted", last: "by Acme", change: removeLast },
      { how: "removed as a block", last: "by Acme", change: (ben: Editor) => ben.apply({ ops: [{ type: "remove_block", blockId: "c" }], actor: ben.actor }) },
      { how: "pasted over", last: "by Acme", change: (ben: Editor) => run(ben, "insertContent", { blocks: [list("Milk")] }) },
      { how: "deleted, with the word in lower case there", last: "by acme", change: removeLast },
    ])("is undone in the other lines after the last one was $how", ({ how, last, change }) => {
      const { ann, ben, lines } = start([line("a", "Acme makes"), line("b", "from Acme"), line("c", last), line("z", "End")]);
      run(ann, "replaceText", { text, ranges: [{ blockId: "a", from: 0, to: 4 }, { blockId: "b", from: 5, to: 9 }, { blockId: "c", from: 3, to: 7 }] });
      lines();
      select(ben, "c");
      change(ben);
      lines();
      run(ann, "undo");
      expect(lines()).toEqual(["Acme makes", "from Acme", ...(how === "pasted over" ? ["Milk"] : []), "End"]);
    });
  });

  it("is refused when the only line it took text from gave way to someone's list, and their undo still works", () => {
    const { ann, ben, lines } = start([line("a", "Buy milk"), line("b", "End")]);
    expect(ann.apply({ ops: [], actor: ann.actor, selectionAfter: { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 3 } } }).ok).toBe(true);
    run(ann, "insertContent", { blocks: [list("A")] });
    lines();
    select(ben, "a");
    run(ben, "insertContent", { blocks: [list("B")] });
    const before = lines();
    expect(ann.command("undo")).toMatchObject({ ok: false, error: { code: "undo_conflict" } });
    expect(lines()).toEqual(before);
    run(ben, "undo");
    expect(lines().join()).not.toContain("B,");
  });
});
