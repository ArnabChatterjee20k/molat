// Undo takes out what one person put in, not what someone else typed in it while apart (#1330).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { contentText, textBlocks, validateDoc, type Block, type Editor } from "@molat/engine";
import { startStreamSession } from "@molat/format";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { readDoc } from "../src/index.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const item = (id: string, text: string): Block => ({ id: `${id}-item`, type: "list_item", children: [p(id, text)] });
const linesOf = (editor: Editor): string[] => [...textBlocks(editor.doc)].map((block) => contentText(block.content!));
const shape = (blocks: readonly Block[]): unknown[] => blocks.map(({ type, content, children }) => (children ? { [type]: shape(children) } : contentText(content ?? [])));

const paste = (editor: Editor, blocks: readonly Block[]): void => {
  const caret = { blockId: "empty", offset: 0 };
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }).ok).toBe(true);
  expect(editor.run("insertContent", { blocks }).ok).toBe(true);
};
const starts = {
  "an agent's answer": (editor: Editor): void => {
    const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "title" } });
    if (!session.ok) throw new Error(session.error.message);
    expect(session.value.push("One\n\n- Two\n- Three\n\n> Four\n\n").ok).toBe(true);
    expect(session.value.finish().ok).toBe(true);
  },
  "a pasted list": (editor: Editor): void => paste(editor, [{ id: "list", type: "bullet_list", children: [item("one", "One"), item("two", "Two")] }]),
  "pasted paragraphs": (editor: Editor): void => paste(editor, [p("one", "One"), p("two", "Two")]),
};
type Start = keyof typeof starts;

/** Ann put something in the document, and Ben has it too. */
function open(start: Start | ((editor: Editor) => void)) {
  const pair = new Pair([p("title", "Title"), p("empty"), p("notes", "Notes")]);
  const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
  (typeof start === "string" ? starts[start] : start)(ann);
  pair.settle();
  const type = (text: string, blockId: string, offset: number): void => {
    const point = { blockId, offset };
    expect(ben.apply({ ops: [], actor: ben.actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
    expect(ben.run("insertText", { text }).ok).toBe(true);
  };
  /** Everything arrives: both have the same valid document, as has someone who opens it now. */
  const settle = (): void => {
    pair.settle();
    pair.expectEditorsMatch();
    expect(ben.doc).toEqual(ann.doc);
    expect(validateDoc(ann.doc, ann.schema).ok).toBe(true);
    const late = new Y.Doc();
    Y.applyUpdate(late, Y.encodeStateAsUpdate(pair.sides[1].ydoc));
    expect(readDoc(late)).toEqual(ann.doc);
  };
  const own = [...textBlocks(ben.doc)].map(({ id, content }) => ({ id, text: contentText(content!) })).filter(({ text }) => /^(One|Two|Three|Four)$/.test(text));
  return { ann, ben, type, settle, own };
}

describe.each(Object.keys(starts) as Start[])("undo of %s that someone typed in while apart", (start) => {
  it("keeps their words as a line, and redo puts them in their paragraph", () => {
    for (let line = 0; line < open(start).own.length; line++) {
      const { ann, type, settle, own } = open(start);
      const { id, text } = own[line]!;
      const whole = JSON.stringify(shape(ann.doc.blocks)).replace(`"${text}"`, `"${text} BEN"`);
      type(" BEN", id, text.length);
      for (let round = 0; round < 2; round++) {
        expect(ann.run("undo").ok).toBe(true);
        settle();
        expect(linesOf(ann).filter((each) => each !== "")).toEqual(["Title", " BEN", "Notes"]);
        expect(ann.run("redo").ok).toBe(true);
        settle();
        expect(JSON.stringify(shape(ann.doc.blocks))).toBe(whole);
      }
    }
  });

  it("keeps their words where they are when undo and redo both came before them", () => {
    for (let line = 0; line < open(start).own.length; line++) {
      const { ann, ben, type, settle, own } = open(start);
      const { id, text } = own[line]!;
      const before = JSON.stringify(shape(ann.doc.blocks));
      type(" BEN", id, text.length);
      for (const name of ["undo", "redo", "undo", "redo"]) expect(ann.run(name).ok).toBe(true);
      settle();
      expect(JSON.stringify(shape(ann.doc.blocks))).toBe(before.replace(`"${text}"`, `"${text} BEN"`));
      // Their own undo still takes them out.
      expect(ben.run("undo").ok).toBe(true);
      settle();
      expect(JSON.stringify(shape(ann.doc.blocks))).toBe(before);
    }
  });

  it("never loses a word, whatever is undone and redone, and whenever updates arrive", () => {
    const step = fc.record({ what: fc.constantFrom("type", "type", "undo", "redo", "settle"), line: fc.nat(), at: fc.nat(3) });
    fc.assert(
      fc.property(fc.array(step, { minLength: 2, maxLength: 12 }), (steps) => {
        const { ann, type, settle, own, ben } = open(start);
        const typed: string[] = [];
        for (const { what, line, at } of steps) {
          if (what === "settle") settle();
          else if (what !== "type") ann.run(what);
          else {
            const { id } = own[line % own.length]!;
            const block = [...textBlocks(ben.doc)].find((each) => each.id === id);
            if (!block) continue;
            const word = String.fromCodePoint(0x4e00 + typed.length);
            type(word, id, Math.min(at, contentText(block.content!).length));
            typed.push(word);
          }
        }
        settle();
        const letters = [...linesOf(ann).join("")].filter((letter) => letter >= "\u4e00");
        expect(letters.sort()).toEqual(typed);
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);
});

it("deleting a pasted block still takes what someone else types in it meanwhile", () => {
  const { ann, type, settle, own } = open("pasted paragraphs");
  const { id } = own.find(({ text }) => text === "Two")!;
  type(" BEN", id, 3);
  expect(ann.apply({ ops: [{ type: "remove_block", blockId: id }], actor: ann.actor }).ok).toBe(true);
  settle();
  expect(linesOf(ann)).toEqual(["Title", "One", "Notes"]);
});

const caretAt = (editor: Editor, blockId: string, offset: number): void => {
  const point = { blockId, offset };
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
};
const redoIsWhole = (ann: Editor, settle: () => void, afterUndo: readonly string[], afterRedo: readonly string[]): void => {
  for (let round = 0; round < 2; round++) {
    expect(ann.run("undo").ok).toBe(true);
    settle();
    expect(linesOf(ann).filter((line) => line !== "")).toEqual(["Title", ...afterUndo, "Notes"]);
    expect(ann.run("redo").ok).toBe(true);
    settle();
    expect(linesOf(ann).filter((line) => line !== "")).toEqual(["Title", ...afterRedo, "Notes"]);
  }
};
const lines = ["One", "Two", "Three", "Four"];
const longer = {
  "an answer": (editor: Editor): void => {
    const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "title" } });
    if (!session.ok) throw new Error(session.error.message);
    expect(session.value.push(`${lines.join("\n\n")}\n\n`).ok).toBe(true);
    expect(session.value.finish().ok).toBe(true);
  },
  "paragraphs pasted in an empty line": (editor: Editor): void => paste(editor, lines.map((text) => p(text, text))),
  "a pasted list": (editor: Editor): void => paste(editor, [{ id: "list", type: "bullet_list", children: lines.map((text) => item(text, text)) }]),
};

describe.each(Object.entries(longer))("four lines of %s", (name, put) => {
  const openLonger = () => {
    const opened = open(put);
    return { ...opened, idOf: (text: string) => opened.own.find((line) => line.text === text)!.id };
  };

  it("redo keeps their order, whichever line someone typed in", () => {
    for (const [i, text] of lines.entries()) {
      const { ann, type, settle, idOf } = openLonger();
      type(" ben", idOf(text), text.length);
      redoIsWhole(ann, settle, [" ben"], lines.with(i, `${text} ben`));
    }
  });

  // Backspace at the start of a list line does something else.
  if (name === "a pasted list") return;

  it.each(["typed first", "joined first"])("redo puts back a line that someone joined to the one before, when they %s", (order) => {
    for (const [i, text] of lines.entries()) {
      if (i === 0) continue;
      const { ann, ben, type, settle, idOf } = openLonger();
      const id = idOf(text);
      const above = lines[i - 1]!;
      if (order === "typed first") type(" ben", id, text.length);
      caretAt(ben, id, 0);
      expect(ben.run("deleteBackward").ok).toBe(true);
      if (order === "joined first") type(" ben", idOf(above), above.length + text.length);
      expect(linesOf(ben)).toContain(`${above}${text} ben`);
      expect(ann.run("undo").ok).toBe(true);
      settle();
      expect(linesOf(ann).join("")).toContain(" ben");
      expect(ann.run("redo").ok).toBe(true);
      settle();
      expect(linesOf(ann).join("").replace(" ben", "")).toBe(`Title${lines.join("")}Notes`);
      expect(linesOf(ann).join("")).toContain(" ben");
    }
  });

  it("redo puts back both lines that someone had joined before the undo", () => {
    for (const at of [0, 2, 8]) {
      const { ann, ben, type, settle, idOf } = openLonger();
      caretAt(ben, idOf("Three"), 0);
      expect(ben.run("deleteBackward").ok).toBe(true);
      settle();
      type("b", idOf("Two"), at);
      redoIsWhole(ann, settle, ["b"], ["One", "TwoThreeb", "Four"]);
    }
  });
});

it("redo puts back a list line that came back in a list line of someone else", () => {
  const { ann, ben, type, settle, own } = open(longer["a pasted list"]);
  const [one, two] = [own[0]!, own[1]!];
  type("b", two.id, 3);
  caretAt(ben, two.id, 0);
  expect(ben.run("indent").ok).toBe(true);
  caretAt(ben, one.id, 1);
  expect(ben.run("splitBlock").ok).toBe(true);
  expect(ann.run("undo").ok).toBe(true);
  settle();
  expect(ann.run("redo").ok).toBe(true);
  settle();
  expect(linesOf(ann)).toContain("Twob");
});
