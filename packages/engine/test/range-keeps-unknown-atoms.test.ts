import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { createEditor } from "../src/index.ts";
import type { Block, Inline, Result, Selection } from "../src/index.ts";

// A text range over an inline atom of a type the schema doesn't know keeps the atom: only the
// selected text around it is deleted, and the caret lands at the start end of the range. Removing
// such an atom is explicit: a selection that is exactly that atom, deleted with Backspace or Delete.

const poll = (q = 1): Inline => ({ type: "poll_v9", attrs: { q } });
const block = (id: string, content: Inline[], type = "paragraph"): Block => ({ id, type, content });
const point = (blockId: string, offset: number) => ({ blockId, offset });
const range = (from: ReturnType<typeof point>, to: ReturnType<typeof point>): Selection => ({ kind: "text", anchor: from, head: to });
const caret = (blockId: string, offset: number): Selection => range(point(blockId, offset), point(blockId, offset));
const outcome = (result: Result<unknown>) => (result.ok ? "ok" : `${result.error.code}: ${result.error.message}`);

/** "ab", an unknown atom, "cd": offsets 0-2 text, 2 the atom, 3-5 text. */
const one = (): Block => block("p1", [{ text: "ab" }, poll(1), { text: "cd" }]);
const two = (): Block => block("p2", [{ text: "ef" }, poll(2), { text: "gh" }]);

const commands: [string, Record<string, unknown> | undefined][] = [
  ["insertText", { text: "x" }],
  ["splitBlock", undefined],
  ["insertHardBreak", undefined],
  ["insertAtom", { type: "mention", attrs: { id: "u1" } }],
  ["deleteBackward", undefined],
  ["deleteForward", undefined],
  ["deleteSelection", undefined],
  ["insertContent", { blocks: [{ id: "pasted", type: "paragraph", content: [{ text: "x" }] }] }],
  ["insertTable", undefined],
];

const atomsOf = (blocks: readonly Block[]): Inline[] => blocks.flatMap((b) => [...(b.content ?? []).filter((i) => !("text" in i) && i.type === "poll_v9"), ...atomsOf(b.children ?? [])]);

describe("a text range over an unknown atom in one block", () => {
  const inside = range(point("p1", 1), point("p1", 4)); // "b", the atom, "c"

  for (const [name, args] of commands) {
    it(`${name} deletes the text around the atom and keeps it`, () => {
      const editor = createEditor({ doc: { blocks: [one()] }, selection: inside });
      expect(outcome(editor.run(name, args))).toBe("ok");
      expect(atomsOf(editor.doc.blocks)).toEqual([poll(1)]);
      expect(outcome(editor.run("undo"))).toBe("ok");
      expect(editor.doc).toEqual({ blocks: [one()] });
    });
  }

  it("typing puts the text at the start end, before the atom, with the caret after it", () => {
    const editor = createEditor({ doc: { blocks: [one()] }, selection: inside });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "ax" }, poll(1), { text: "d" }])]);
    expect(editor.selection).toEqual(caret("p1", 2));
  });

  it("a backward selection behaves the same", () => {
    const editor = createEditor({ doc: { blocks: [one()] }, selection: range(point("p1", 4), point("p1", 1)) });
    expect(outcome(editor.run("deleteBackward"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "a" }, poll(1), { text: "d" }])]);
    expect(editor.selection).toEqual(caret("p1", 1));
  });

  it("Backspace, Delete and deleteSelection leave the caret at the start end, before the atom", () => {
    for (const name of ["deleteBackward", "deleteForward", "deleteSelection"]) {
      const editor = createEditor({ doc: { blocks: [one()] }, selection: inside });
      expect(outcome(editor.run(name))).toBe("ok");
      expect(editor.doc.blocks).toEqual([block("p1", [{ text: "a" }, poll(1), { text: "d" }])]);
      expect(editor.selection).toEqual(caret("p1", 1));
    }
  });

  it("Enter splits around the atom: it moves to the new block with the text after it", () => {
    const editor = createEditor({ doc: { blocks: [one()] }, selection: inside });
    expect(outcome(editor.run("splitBlock"))).toBe("ok");
    expect(editor.doc.blocks.map((b) => b.content)).toEqual([[{ text: "a" }], [poll(1), { text: "d" }]]);
    expect(editor.selection).toEqual(caret(editor.doc.blocks[1]!.id, 0));
  });

  it("a hard break and an inserted atom go at the start end, before the kept atom", () => {
    const hardBreak = createEditor({ doc: { blocks: [one()] }, selection: inside });
    expect(outcome(hardBreak.run("insertHardBreak"))).toBe("ok");
    expect(hardBreak.doc.blocks).toEqual([block("p1", [{ text: "a" }, { type: "hard_break" }, poll(1), { text: "d" }])]);
    expect(hardBreak.selection).toEqual(caret("p1", 2));
    const mention = createEditor({ doc: { blocks: [one()] }, selection: inside });
    expect(outcome(mention.run("insertAtom", { type: "mention", attrs: { id: "u1" } }))).toBe("ok");
    expect(mention.doc.blocks).toEqual([block("p1", [{ text: "a" }, { type: "mention", attrs: { id: "u1" } }, poll(1), { text: "d" }])]);
    expect(mention.selection).toEqual(caret("p1", 2));
  });

  it("keeps every unknown atom when several are in the range, and removes known atoms", () => {
    const content: Inline[] = [{ text: "a" }, poll(1), { type: "mention", attrs: { id: "u" } }, { text: "b" }, poll(2), { text: "c" }];
    const editor = createEditor({ doc: { blocks: [block("p1", content)] }, selection: range(point("p1", 0), point("p1", 5)) });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [poll(1), poll(2), { text: "c" }])]);
    expect(editor.selection).toEqual(caret("p1", 0));
  });

  it("a range of known content only deletes as before, and a known atom is removed with it", () => {
    const editor = createEditor({ doc: { blocks: [block("p1", [{ text: "ab" }, { type: "mention", attrs: { id: "u" } }, { text: "cd" }])] }, selection: range(point("p1", 1), point("p1", 4)) });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "axd" }])]);
  });
});

describe("a selection that is exactly one unknown atom", () => {
  const exactly = range(point("p1", 2), point("p1", 3));

  for (const name of ["deleteBackward", "deleteForward", "deleteSelection"]) {
    it(`${name} removes it, and undo brings it back`, () => {
      const editor = createEditor({ doc: { blocks: [one()] }, selection: exactly });
      expect(outcome(editor.run(name))).toBe("ok");
      expect(editor.doc.blocks).toEqual([block("p1", [{ text: "abcd" }])]);
      expect(editor.selection).toEqual(caret("p1", 2));
      expect(outcome(editor.run("undo"))).toBe("ok");
      expect(editor.doc).toEqual({ blocks: [one()] });
    });
  }

  it("typing over it keeps it, with the text before it", () => {
    const editor = createEditor({ doc: { blocks: [one()] }, selection: exactly });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "abx" }, poll(1), { text: "cd" }])]);
    expect(editor.selection).toEqual(caret("p1", 3));
  });

  it("a caret next to it still removes it with Backspace and Delete", () => {
    const backspace = createEditor({ doc: { blocks: [one()] }, selection: caret("p1", 3) });
    expect(outcome(backspace.run("deleteBackward"))).toBe("ok");
    expect(backspace.doc.blocks).toEqual([block("p1", [{ text: "abcd" }])]);
    const del = createEditor({ doc: { blocks: [one()] }, selection: caret("p1", 2) });
    expect(outcome(del.run("deleteForward"))).toBe("ok");
    expect(del.doc.blocks).toEqual([block("p1", [{ text: "abcd" }])]);
  });
});

describe("a text range over unknown atoms across blocks", () => {
  const across = range(point("p1", 1), point("p2", 3)); // "b", "cd" ... "ef" and the atom of p2

  for (const [name, args] of commands) {
    it(`${name} keeps the atoms at both ends`, () => {
      const editor = createEditor({ doc: { blocks: [one(), two()] }, selection: across });
      expect(outcome(editor.run(name, args))).toBe("ok");
      expect(atomsOf(editor.doc.blocks)).toEqual([poll(1), poll(2)]);
      expect(outcome(editor.run("undo"))).toBe("ok");
      expect(editor.doc).toEqual({ blocks: [one(), two()] });
    });
  }

  it("the ends join as usual, with the kept atoms between the text left of them", () => {
    const editor = createEditor({ doc: { blocks: [one(), two()] }, selection: across });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "a" }, poll(1), poll(2), { text: "gh" }])]);
    expect(editor.selection).toEqual(caret("p1", 1));
  });

  it("typing puts the text at the start end and the caret after it", () => {
    const editor = createEditor({ doc: { blocks: [one(), two()] }, selection: across });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "ax" }, poll(1), poll(2), { text: "gh" }])]);
    expect(editor.selection).toEqual(caret("p1", 2));
  });

  it("a block between the ends loses its text and keeps its atom, and the ends don't join across it", () => {
    const mid = block("m", [{ text: "mid" }, poll(3)]);
    const editor = createEditor({ doc: { blocks: [block("p1", [{ text: "one" }]), mid, block("p2", [{ text: "two" }])] }, selection: range(point("p1", 1), point("p2", 1)) });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "ox" }]), block("m", [poll(3)]), block("p2", [{ text: "wo" }])]);
    expect(outcome(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks: [block("p1", [{ text: "one" }]), mid, block("p2", [{ text: "two" }])] });
  });

  it("a block between the ends inside a known container keeps its atom and the container", () => {
    const quote: Block = { id: "q", type: "blockquote", children: [block("qa", [{ text: "alpha" }]), block("qb", [{ text: "beta" }, poll(4)]), block("qc", [{ text: "gamma" }])] };
    const editor = createEditor({ doc: { blocks: [block("p1", [{ text: "one" }]), quote, block("p2", [{ text: "two" }])] }, selection: range(point("p1", 1), point("p2", 1)) });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "o" }]), { id: "q", type: "blockquote", children: [block("qb", [poll(4)])] }, block("p2", [{ text: "wo" }])]);
  });

  it("known blocks between, without unknown atoms, are still removed and the ends join", () => {
    const editor = createEditor({ doc: { blocks: [block("p1", [{ text: "one" }]), block("m", [{ text: "mid" }]), block("p2", [{ text: "two" }])] }, selection: range(point("p1", 1), point("p2", 1)) });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([block("p1", [{ text: "owo" }])]);
  });
});

describe("a text range over many unknown atoms", () => {
  const COUNT = 20_000;
  const heavy = (): Block => {
    const content: Inline[] = [];
    for (let i = 0; i < COUNT; i++) content.push({ text: "ab", marks: [{ type: "bold" }] }, poll(i));
    content.push({ text: "end" });
    return block("p1", content);
  };
  const run = () => {
    const editor = createEditor({ doc: { blocks: [heavy()] }, selection: range(point("p1", 0), point("p1", COUNT * 3 + 3)) });
    const started = performance.now();
    const result = editor.run("insertText", { text: "x" });
    return { editor, result, elapsed: performance.now() - started };
  };

  it("typing over all of them stays within the time budget, keeps every atom, and one undo restores", () => {
    run(); // warm-up
    // Each run builds its own editor; the fastest of three runs counts.
    const { editor, result, elapsed } = [run(), run(), run()].reduce((fastest, next) => (next.elapsed < fastest.elapsed ? next : fastest));
    expect(outcome(result)).toBe("ok");
    expect(elapsed).toBeLessThan(timeBudgetMs());
    const content = editor.doc.blocks[0]!.content!;
    expect(content[0]).toEqual({ text: "x" });
    expect(content.slice(1)).toEqual(Array.from({ length: COUNT }, (_, i) => poll(i)));
    expect(outcome(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks: [heavy()] });
    expect(outcome(editor.run("redo"))).toBe("ok");
    expect(editor.doc.blocks[0]!.content!.length).toBe(COUNT + 1);
  });

  it("undo and redo restore marks on the remaining text and the attrs of the atoms", () => {
    const original = block("p1", [{ text: "ab", marks: [{ type: "bold" }] }, { type: "poll_v9", attrs: { q: 1 }, marks: [{ type: "italic" }], extra: { v: 2 } }, { text: "cd", marks: [{ type: "italic" }] }, { text: "ef" }]);
    const editor = createEditor({ doc: { blocks: [original] }, selection: range(point("p1", 1), point("p1", 6)) });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "a", marks: [{ type: "bold" }] }, { type: "poll_v9", attrs: { q: 1 }, marks: [{ type: "italic" }], extra: { v: 2 } }, { text: "f" }]);
    const after = structuredClone(editor.doc);
    expect(outcome(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks: [original] });
    expect(outcome(editor.run("redo"))).toBe("ok");
    expect(editor.doc).toEqual(after);
  });
});
