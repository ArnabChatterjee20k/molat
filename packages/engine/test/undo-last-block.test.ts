// Undo and redo when others removed every other block since: the document must keep one (#1010).
import { describe, expect, it } from "vitest";
import { createEditor, type Actor, type Block, type Operation } from "../src/index.ts";

const me: Actor = { kind: "user", id: "me" };
const peer: Actor = { kind: "user", id: "peer" };
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const emptyLine = { id: expect.any(String), type: "paragraph", content: [] };
const remove = (blockId: string): Operation => ({ type: "remove_block", blockId });

function open(...blocks: Block[]) {
  const editor = createEditor({ doc: { blocks }, actor: me });
  const by = (actor: Actor, ...ops: Operation[]): void => expect(editor.apply({ ops, actor })).toMatchObject({ ok: true });
  return { editor, by };
}

describe("a step that would leave no block", () => {
  it.each<[string, Block]>([
    ["a paragraph", p("n", "new")],
    ["a quote", { id: "n", type: "blockquote", children: [p("n1", "new")] }],
  ])("undoing the insert of %s leaves an empty line, which redo takes away again", (_name, block) => {
    const { editor, by } = open(p("a", "one"));
    by(me, { type: "insert_block", parentId: null, index: 1, block });
    by(peer, remove("a"));
    for (const [command, blocks] of [["undo", [emptyLine]], ["redo", [block]], ["undo", [emptyLine]]] as const) {
      expect(editor.can(command)).toBe(true);
      expect(editor.run(command)).toMatchObject({ ok: true });
      expect(editor.doc.blocks).toEqual(blocks);
    }
    expect(editor.selection).toMatchObject({ kind: "text", head: { blockId: editor.doc.blocks[0]!.id, offset: 0 } });
  });

  it("redoing a removal leaves an empty line, which undo takes away again", () => {
    const { editor, by } = open(p("a", "one"), p("b", "two"));
    by(me, remove("a"));
    expect(editor.run("undo")).toMatchObject({ ok: true });
    by(peer, remove("b"));
    expect(editor.run("redo")).toMatchObject({ ok: true });
    expect(editor.doc.blocks).toEqual([emptyLine]);
    expect(editor.run("undo")).toMatchObject({ ok: true });
    expect(editor.doc.blocks).toEqual([p("a", "one")]);
  });
});
