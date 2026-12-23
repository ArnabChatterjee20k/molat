import { describe, expect, it } from "vitest";
import { createEditor, findBlock } from "../src/index.ts";
import type { Attrs, Block, Doc, Editor } from "../src/index.ts";

const item = (id: string, attrs?: Attrs): Block => ({ id, type: "task_item", ...(attrs ? { attrs } : {}), children: [{ id: `${id}-text`, type: "paragraph", content: [{ text: id }] }] });
const doc = (...items: Block[]): Doc => ({ blocks: [{ id: "list", type: "task_list", children: items }, { id: "after", type: "paragraph", content: [{ text: "after" }] }] });
const checked = (editor: Editor, id: string) => findBlock(editor.doc, id)!.attrs?.checked === true;
const caretIn = (blockId: string, offset = 0) => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } }) as const;

describe("toggleChecked", () => {
  it("ticks the item it is given, whatever is selected, and leaves the selection", () => {
    const editor = createEditor({ doc: doc(item("a"), item("b")), selection: caretIn("after", 2) });
    expect(editor.run("toggleChecked", { blockId: "b" }).ok).toBe(true);
    expect([checked(editor, "a"), checked(editor, "b")]).toEqual([false, true]);
    expect(editor.selection).toEqual(caretIn("after", 2));
  });

  it("is one undo step of its own, also right after typing", () => {
    const editor = createEditor({ doc: doc(item("a")), selection: caretIn("a-text", 1) });
    editor.run("insertText", { text: "x" });
    editor.run("toggleChecked");
    editor.run("insertText", { text: "y" });
    const states: [string, boolean][] = [];
    for (let i = 0; i < 3; i++) {
      editor.run("undo");
      states.push([(findBlock(editor.doc, "a-text")!.content![0] as { text: string }).text, checked(editor, "a")]);
    }
    expect(states).toEqual([["ax", true], ["ax", false], ["a", false]]);
    editor.run("redo");
    editor.run("redo");
    expect(checked(editor, "a")).toBe(true);
  });

  it("is refused where there is nothing to tick", () => {
    const editor = createEditor({ doc: doc(item("a")), selection: caretIn("after") });
    expect(editor.can("toggleChecked")).toBe(false);
    expect(editor.run("toggleChecked")).toMatchObject({ ok: false, error: { code: "command_not_applicable" } });
    expect(editor.run("toggleChecked", { blockId: "list" })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(editor.run("toggleChecked", { blockId: "gone" })).toMatchObject({ ok: false, error: { code: "block_not_found" } });
    expect(editor.run("toggleChecked", { blockId: 1 })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  });

  it.each([["no attrs", undefined], ["checked: false", { checked: false }], ["checked: true", { checked: true }]] as const)("while suggesting, is a suggestion that ticking again takes back (%s)", (_name, attrs) => {
    const editor = createEditor({ doc: doc(item("a", attrs)), selection: caretIn("a-text") });
    const before = checked(editor, "a");
    editor.run("setSuggesting", { on: true });
    editor.run("toggleChecked");
    expect(checked(editor, "a")).toBe(!before);
    expect(findBlock(editor.doc, "a")!.suggestion).toMatchObject({ kind: "set" });
    editor.run("toggleChecked");
    expect(checked(editor, "a")).toBe(before);
    expect(findBlock(editor.doc, "a")!.suggestion).toBeUndefined();
  });

  it.each([["ticked", false], ["unticked", true]] as const)("someone who ticks it back directly takes the suggestion back (suggested as %s)", (_name, checkedBefore) => {
    const ann = createEditor({ doc: doc(item("a", { checked: checkedBefore })), selection: caretIn("a-text") });
    ann.run("setSuggesting", { on: true });
    ann.run("toggleChecked");
    const ben = createEditor({ doc: ann.doc, actor: { kind: "user", id: "ben" } });
    ben.run("toggleChecked", { blockId: "a" });
    expect(checked(ben, "a")).toBe(checkedBefore);
    expect(findBlock(ben.doc, "a")!.suggestion).toBeUndefined();
    ben.run("undo");
    expect(findBlock(ben.doc, "a")).toEqual(findBlock(ann.doc, "a"));
  });

  it("ticked back directly, an item suggested to move is still suggested to move", () => {
    const moved: Block = { ...item("a", { checked: true }), suggestion: { kind: "move", suggestion: "s1", author: { kind: "user", id: "ann" }, from: "spot", previous: { blockType: "task_item" } } };
    const editor = createEditor({ doc: doc(moved) });
    editor.run("toggleChecked", { blockId: "a" });
    expect(findBlock(editor.doc, "a")!.suggestion).toEqual({ kind: "move", suggestion: "s1", author: { kind: "user", id: "ann" }, from: "spot" });
  });
});
