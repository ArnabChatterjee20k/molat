import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { createEditor, tableGrid } from "../src/index.ts";
import type { Block, Result, Selection } from "../src/index.ts";

// A text range that crosses content of a type the schema doesn't know keeps that content: only the
// selected text on either side is deleted, the two ends don't join, and the caret lands at the start.

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const callout = (id = "c"): Block => ({ id, type: "callout_v9", attrs: { tone: "warn" }, extra: { v: 9 }, children: [p(`${id}p`, "inside")] });
const point = (blockId: string, offset: number) => ({ blockId, offset });
const range = (from: ReturnType<typeof point>, to: ReturnType<typeof point>): Selection => ({ kind: "text", anchor: from, head: to });
const caret = (blockId: string, offset: number): Selection => range(point(blockId, offset), point(blockId, offset));
const outcome = (result: Result<unknown>) => (result.ok ? "ok" : `${result.error.code}: ${result.error.message}`);
const textOf = (block: Block | undefined) => (block?.content ?? []).map((inline) => ("text" in inline ? inline.text : `<${inline.type}>`)).join("");

/** A table with two columns and two rows; the second cell of the first row holds `second`. */
const table = (id: string, second: Block[]): Block => ({
  id,
  type: "table",
  children: [
    { id: `${id}c1`, type: "table_column" },
    { id: `${id}c2`, type: "table_column" },
    { id: `${id}r1`, type: "table_row", children: [
      { id: `${id}a`, type: "table_cell", attrs: { column: `${id}c1` }, children: [p(`${id}ap`, "x")] },
      { id: `${id}b`, type: "table_cell", attrs: { column: `${id}c2` }, children: second },
    ] },
    { id: `${id}r2`, type: "table_row", children: [
      { id: `${id}d`, type: "table_cell", attrs: { column: `${id}c1` }, children: [p(`${id}dp`, "y")] },
      { id: `${id}e`, type: "table_cell", attrs: { column: `${id}c2` }, children: [p(`${id}ep`, "z")] },
    ] },
  ],
});

/** What is wrong with the tables in a block tree, in the terms of the table-editing property test. */
function tableProblems(blocks: readonly Block[]): string[] {
  const problems: string[] = [];
  const stack = [...blocks];
  while (stack.length) {
    const b = stack.pop()!;
    stack.push(...(b.children ?? []));
    if (b.type !== "table") continue;
    const grid = tableGrid(b);
    if (!grid.ok) problems.push(`${b.id}: ${grid.error.code}`);
    else if (grid.value.problems.length) problems.push(`${b.id}: ${JSON.stringify(grid.value.problems)}`);
    else if (grid.value.rows.length === 0 || grid.value.columnCount === 0) problems.push(`${b.id}: empty`);
  }
  return problems;
}

const commands: [string, Record<string, unknown> | undefined][] = [
  ["insertText", { text: "x" }],
  ["splitBlock", undefined],
  ["insertHardBreak", undefined],
  ["insertAtom", { type: "mention", attrs: { id: "u1" } }],
  ["deleteBackward", undefined],
  ["deleteForward", undefined],
  ["deleteSelection", undefined],
  ["insertContent", { blocks: [{ id: "pasted", type: "paragraph", content: [{ text: "x" }] }] }],
  ["insertContent", { blocks: [{ id: "a", type: "paragraph", content: [{ text: "A" }] }, { id: "b", type: "heading", attrs: { level: 2 }, content: [{ text: "B" }] }] }],
  ["insertTable", undefined],
];

describe("a text range across a block of unknown type", () => {
  const blocks = (): Block[] => [p("p1", "one"), callout(), p("p2", "two")];
  const across = range(point("p1", 1), point("p2", 1));

  for (const [name, args] of commands) {
    const blockCount = Array.isArray(args?.blocks) ? ` (blocks: ${args.blocks.length})` : "";
    it(`${name}${blockCount} deletes the text on both sides and keeps the block between`, () => {
      const editor = createEditor({ doc: { blocks: blocks() }, selection: across });
      expect(outcome(editor.run(name, args))).toBe("ok");
      const ids = editor.doc.blocks.map((b) => b.id);
      expect(ids).toContain("c");
      expect(editor.doc.blocks.find((b) => b.id === "c")).toEqual(callout());
      // The ends did not join across it.
      expect(ids.indexOf("p1")).toBeLessThan(ids.indexOf("c"));
      expect(ids.indexOf("c")).toBeLessThan(ids.indexOf("p2"));
      expect(textOf(editor.doc.blocks.find((b) => b.id === "p2"))).toBe("wo");
      expect(textOf(editor.doc.blocks.find((b) => b.id === "p1"))).toMatch(/^o/);
      // Undo brings back the text and leaves the block as it was.
      expect(outcome(editor.run("undo"))).toBe("ok");
      expect(editor.doc).toEqual({ blocks: blocks() });
    });
  }

  it("typing puts the text at the start end and the caret after it", () => {
    const editor = createEditor({ doc: { blocks: blocks() }, selection: across });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", "ox"), callout(), p("p2", "wo")]);
    expect(editor.selection).toEqual(caret("p1", 2));
  });

  it("pasted paragraphs go between the start end and the block, with the caret after the last one", () => {
    const editor = createEditor({ doc: { blocks: blocks() }, selection: across });
    expect(outcome(editor.run("insertContent", { blocks: [p("a", "A"), p("b", "B")] }))).toBe("ok");
    const pasted = editor.doc.blocks[1]!.id;
    expect(editor.doc.blocks).toEqual([p("p1", "oA"), p(pasted, "B"), callout(), p("p2", "wo")]);
    expect(editor.selection).toEqual(caret(pasted, 1));
    expect(outcome(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks: blocks() });
  });

  it("a backward selection behaves the same", () => {
    const editor = createEditor({ doc: { blocks: blocks() }, selection: range(point("p2", 1), point("p1", 1)) });
    expect(outcome(editor.run("deleteBackward"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", "o"), callout(), p("p2", "wo")]);
    expect(editor.selection).toEqual(caret("p1", 1));
  });

  it("Backspace and Delete leave the caret at the start end", () => {
    for (const name of ["deleteBackward", "deleteForward"]) {
      const editor = createEditor({ doc: { blocks: blocks() }, selection: across });
      expect(outcome(editor.run(name))).toBe("ok");
      expect(editor.doc.blocks).toEqual([p("p1", "o"), callout(), p("p2", "wo")]);
      expect(editor.selection).toEqual(caret("p1", 1));
    }
  });

  it("a range that ends at the start of the block after it or begins at the end of the block before it keeps it too", () => {
    const toStart = createEditor({ doc: { blocks: blocks() }, selection: range(point("p1", 1), point("p2", 0)) });
    expect(outcome(toStart.run("deleteSelection"))).toBe("ok");
    expect(toStart.doc.blocks).toEqual([p("p1", "o"), callout(), p("p2", "two")]);
    const fromEnd = createEditor({ doc: { blocks: blocks() }, selection: range(point("p1", 3), point("p2", 1)) });
    expect(outcome(fromEnd.run("deleteSelection"))).toBe("ok");
    expect(fromEnd.doc.blocks).toEqual([p("p1", "one"), callout(), p("p2", "wo")]);
    expect(fromEnd.selection).toEqual(caret("p1", 3));
  });

  it("a range with an unknown block directly before its end keeps the block and the text after the end", () => {
    const editor = createEditor({ doc: { blocks: [p("p1", "one"), callout("c1"), callout("c2"), p("p2", "two")] }, selection: range(point("p1", 0), point("p2", 3)) });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", ""), callout("c1"), callout("c2"), p("p2", "")]);
  });

  it("keeps every unknown block between, and removes the known blocks between", () => {
    const doc = { blocks: [p("p1", "one"), p("k", "known"), callout("c1"), p("m", "mid"), callout("c2"), p("p2", "two")] };
    const editor = createEditor({ doc, selection: across });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", "ox"), callout("c1"), callout("c2"), p("p2", "wo")]);
  });

  it("keeps an unknown block nested in a known container, and the container", () => {
    const quote: Block = { id: "q", type: "blockquote", children: [p("qa", "alpha"), callout(), p("qb", "beta")] };
    const editor = createEditor({ doc: { blocks: [p("p1", "one"), quote, p("p2", "two")] }, selection: across });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", "ox"), { id: "q", type: "blockquote", children: [callout()] }, p("p2", "wo")]);
    expect(outcome(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks: [p("p1", "one"), quote, p("p2", "two")] });
  });

  it("keeps known blocks inside an unknown container", () => {
    const outer: Block = { id: "o", type: "panel_v9", children: [{ id: "i", type: "blockquote", children: [p("ip", "deep")] }] };
    const editor = createEditor({ doc: { blocks: [p("p1", "one"), outer, p("p2", "two")] }, selection: across });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", "o"), outer, p("p2", "wo")]);
  });

  it("keeps an unknown block between two ends inside list items", () => {
    const item = (id: string, children: Block[]): Block => ({ id, type: "list_item", children });
    const list: Block = { id: "l", type: "bullet_list", children: [item("i1", [p("a", "one")]), item("i2", [callout(), p("b", "two")])] };
    const editor = createEditor({ doc: { blocks: [list] }, selection: range(point("a", 1), point("b", 1)) });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks).toEqual([{ id: "l", type: "bullet_list", children: [item("i1", [p("a", "o")]), item("i2", [callout(), p("b", "wo")])] }]);
  });

  it("keeps the structure of a whole table between the ends that holds an unknown block in a cell", () => {
    const editor = createEditor({ doc: { blocks: [p("p1", "one"), table("t", [callout()]), p("p2", "two")] }, selection: across });
    expect(outcome(editor.run("insertText", { text: "q" }))).toBe("ok");
    expect(tableProblems(editor.doc.blocks)).toEqual([]);
    const kept = editor.doc.blocks.find((b) => b.id === "t")!;
    expect(kept.children!.map((c) => c.id)).toEqual(["tc1", "tc2", "tr1", "tr2"]);
    expect(kept.children![2]!.children!.map((c) => c.id)).toEqual(["ta", "tb"]);
    expect(kept.children![2]!.children![1]!.children).toEqual([callout()]);
    expect(textOf(editor.doc.blocks.find((b) => b.id === "p1"))).toBe("oq");
    expect(outcome(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks: [p("p1", "one"), table("t", [callout()]), p("p2", "two")] });
  });

  it("keeps a table well-formed when the range ends inside it and it holds an unknown block", () => {
    const editor = createEditor({ doc: { blocks: [p("p1", "one"), table("t", [callout(), p("tbp", "w")])] }, selection: range(point("p1", 1), point("tep", 1)) });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(tableProblems(editor.doc.blocks)).toEqual([]);
    expect(editor.doc.blocks.find((b) => b.id === "t")!.children!.map((c) => c.id)).toEqual(["tc1", "tc2", "tr1", "tr2"]);
  });

  it("keeps a whole list between the ends that holds an unknown block in an item", () => {
    const item = (id: string, children: Block[]): Block => ({ id, type: "list_item", children });
    const list: Block = { id: "l", type: "bullet_list", children: [item("i1", [p("a", "one")]), item("i2", [callout()]), item("i3", [p("b", "two")])] };
    const editor = createEditor({ doc: { blocks: [p("p1", "one"), list, p("p2", "two")] }, selection: across });
    expect(outcome(editor.run("insertText", { text: "q" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", "oq"), { id: "l", type: "bullet_list", children: [item("i2", [callout()])] }, p("p2", "wo")]);
  });

  it("still removes a selected unknown block only through a blocks selection", () => {
    const editor = createEditor({ doc: { blocks: blocks() }, selection: { kind: "blocks", blockIds: ["c"] } });
    expect(outcome(editor.run("insertText", { text: "x" }))).toMatch(/^read_only_content/);
    expect(editor.doc).toEqual({ blocks: blocks() });
    expect(outcome(editor.run("deleteSelection"))).toBe("ok");
    expect(editor.doc.blocks.map((b) => b.id)).toEqual(["p1", "p2"]);
  });

  it("a range over known blocks only still joins the two ends", () => {
    const editor = createEditor({ doc: { blocks: [p("p1", "one"), p("m", "mid"), p("p2", "two")] }, selection: across });
    expect(outcome(editor.run("insertText", { text: "x" }))).toBe("ok");
    expect(editor.doc.blocks).toEqual([p("p1", "oxwo")]);
  });
});

describe("no command over a text range removes or changes an unknown block or unknown atom", () => {
  // Top-level shapes: a paragraph, an unknown block, a quote holding paragraphs and an unknown block, an unknown block holding a quote, tables (with and without an unknown block in a cell) and a list with an unknown block in an item.
  const shape = (kind: number, n: number): Block => {
    switch (kind) {
      case 0:
        return p(`p${n}`, `text${n}`);
      case 1:
        return callout(`u${n}`);
      case 2:
        return { id: `q${n}`, type: "blockquote", children: [p(`qa${n}`, "alpha"), callout(`v${n}`), p(`qb${n}`, "beta")] };
      case 4:
        return table(`t${n}`, [callout(`w${n}`)]);
      case 5:
        return table(`t${n}`, [p(`tbp${n}`, "known")]);
      case 6:
        return { id: `l${n}`, type: "bullet_list", children: [{ id: `i${n}`, type: "list_item", children: [p(`la${n}`, "item"), callout(`x${n}`)] }, { id: `j${n}`, type: "list_item", children: [p(`lb${n}`, "next")] }] };
      case 8:
        return { id: `a${n}`, type: "paragraph", content: [{ text: "ab" }, { type: "poll_v9", attrs: { n } }, { text: "cd" }, { type: "poll_v9", attrs: { n: n + 100 } }] };
      case 9:
        return { id: `qq${n}`, type: "blockquote", children: [p(`qx${n}`, "alpha"), { id: `ay${n}`, type: "paragraph", content: [{ type: "poll_v9", attrs: { n } }, { text: "beta" }] }, p(`qz${n}`, "gamma")] };
      case 10:
        return table(`t${n}`, [{ id: `ta${n}`, type: "paragraph", content: [{ text: "cell" }, { type: "poll_v9", attrs: { n } }, { text: "text" }] }]);
      case 11:
        return { id: `l${n}`, type: "bullet_list", children: [{ id: `i${n}`, type: "list_item", children: [{ id: `la${n}`, type: "paragraph", content: [{ type: "poll_v9", attrs: { n } }, { text: "item" }] }] }, { id: `j${n}`, type: "list_item", children: [p(`lb${n}`, "next")] }] };
      default:
        return { id: `o${n}`, type: "panel_v9", children: [{ id: `i${n}`, type: "blockquote", children: [p(`ip${n}`, "deep")] }] };
    }
  };
  const outermostUnknown = (blocks: readonly Block[], out: Block[] = []): Block[] => {
    for (const b of blocks) {
      if (b.type.endsWith("_v9")) out.push(b);
      else outermostUnknown(b.children ?? [], out);
    }
    return out;
  };
  /** Every inline atom of an unknown type, in document order, outside blocks of unknown type (those are compared whole). */
  const unknownAtoms = (blocks: readonly Block[], out: unknown[] = []): unknown[] => {
    for (const b of blocks) {
      if (b.type.endsWith("_v9")) continue;
      for (const inline of b.content ?? []) if (!("text" in inline) && inline.type.endsWith("_v9")) out.push(inline);
      unknownAtoms(b.children ?? [], out);
    }
    return out;
  };
  const block = (blocks: readonly Block[], id: string): Block | undefined => {
    for (const b of blocks) {
      if (b.id === id) return b;
      const inner = block(b.children ?? [], id);
      if (inner) return inner;
    }
    return undefined;
  };
  const editableTexts = (blocks: readonly Block[], out: Block[] = []): Block[] => {
    for (const b of blocks) {
      if (b.type.endsWith("_v9")) continue;
      if (b.content) out.push(b);
      editableTexts(b.children ?? [], out);
    }
    return out;
  };

  it("keeps every unknown block exactly, whatever the range and command", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 11 }), { minLength: 1, maxLength: 6 }), fc.nat(), fc.nat(), fc.nat(), fc.nat(), fc.nat(), (kinds, a, b, x, y, c) => {
        const doc = { blocks: kinds.map((kind, n) => shape(kind, n)) };
        const texts = editableTexts(doc.blocks);
        if (texts.length === 0) return;
        const first = texts[a % texts.length]!;
        const second = texts[b % texts.length]!;
        const lengthOf = (t: Block) => (t.content ?? []).reduce((n, inline) => n + ("text" in inline ? inline.text.length : 1), 0);
        const editor = createEditor({ doc, selection: range(point(first.id, x % (lengthOf(first) + 1)), point(second.id, y % (lengthOf(second) + 1))) });
        const before = structuredClone(outermostUnknown(doc.blocks));
        const [name, args] = commands[c % commands.length]!;
        const atomsBefore = structuredClone(unknownAtoms(doc.blocks));
        // The one explicit removal: a selection that is exactly one atom, with Backspace or Delete.
        const selection = editor.selection as Extract<Selection, { kind: "text" }>;
        const isExactAtom =
          selection.anchor.blockId === selection.head.blockId &&
          Math.abs(selection.anchor.offset - selection.head.offset) === 1 &&
          (name === "deleteBackward" || name === "deleteForward" || name === "deleteSelection") &&
          (block(doc.blocks, first.id)?.content ?? []).some((inline, i, all) => {
            const start = all.slice(0, i).reduce((n, other) => n + ("text" in other ? other.text.length : 1), 0);
            return !("text" in inline) && start === Math.min(selection.anchor.offset, selection.head.offset);
          });
        // A caret (no range) with Backspace or Delete also removes the atom next to it: that is one character, as ever.
        const isCaretRemoval = !isExactAtom && selection.anchor.blockId === selection.head.blockId && selection.anchor.offset === selection.head.offset && (name === "deleteBackward" || name === "deleteForward");
        const result = editor.run(name, args);
        expect(outermostUnknown(editor.doc.blocks)).toEqual(before);
        const atomsAfter = unknownAtoms(editor.doc.blocks);
        if (!isExactAtom && !isCaretRemoval) expect(atomsAfter).toEqual(atomsBefore);
        else if (result.ok) {
          // Exactly one atom went, and the others stayed in order.
          expect(atomsAfter.length).toBeGreaterThanOrEqual(atomsBefore.length - 1);
          if (isExactAtom) expect(atomsAfter.length).toBe(atomsBefore.length - 1);
          let next = 0;
          for (const atom of atomsAfter) {
            while (next < atomsBefore.length && JSON.stringify(atomsBefore[next]) !== JSON.stringify(atom)) next++;
            expect(next).toBeLessThan(atomsBefore.length);
            next++;
          }
        }
        expect(tableProblems(editor.doc.blocks)).toEqual([]);
        if (result.ok && JSON.stringify(editor.doc) !== JSON.stringify(doc)) {
          expect(editor.run("undo").ok).toBe(true);
          expect(editor.doc).toEqual(doc);
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});
