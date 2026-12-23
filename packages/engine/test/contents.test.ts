// Tables of contents: which headings they list, how deep each is set in, and the list exports write.
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { blockHref, contentsDepth, contentsEntries, contentsReader, createEditor, maxContentsEntries, maxWrittenContentsEntries, withContentsWritten, type Attrs, type Block, type Doc, type Inline } from "../src/index.ts";

const h = (id: string, level: number, ...content: Inline[]): Block => ({ id, type: "heading", attrs: { level }, content: content.length > 0 ? content : [{ text: id }] });
const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
const toc = (attrs?: Attrs): Block => ({ id: "toc", type: "table_of_contents", ...(attrs ? { attrs } : {}) });
const lines = (blocks: Block[], depth?: number) => contentsEntries(blocks, depth).map(({ text, indent }) => `${"  ".repeat(indent)}${text}`);
/** A written list as text, one line each. */
const written = (block: Block, indent = ""): string[] =>
  (block.children ?? []).flatMap((item) => (item.children ?? []).flatMap((child) => (child.children ? written(child, `${indent}  `) : [`${indent}${child.content!.map((inline) => ("text" in inline ? inline.text : "")).join("")}`])));

describe("contentsEntries", () => {
  it("lists headings in order, down to a depth, set in under the ones above", () => {
    const blocks = [h("a", 1), p("x"), h("b", 2), h("c", 3), h("d", 4), h("e", 2), h("f", 1)];
    expect(lines(blocks)).toEqual(["a", "  b", "    c", "  e", "f"]);
    expect(lines(blocks, 1)).toEqual(["a", "f"]);
    expect(lines(blocks, 6)).toEqual(["a", "  b", "    c", "      d", "  e", "f"]);
  });

  it("sets a heading in once under one several levels up, and not at all before any", () => {
    expect(lines([h("a", 3), h("b", 1), h("c", 3), h("d", 2)])).toEqual(["a", "b", "  c", "  d"]);
  });

  it("finds headings inside other blocks", () => {
    expect(lines([h("a", 1), { id: "q", type: "callout", children: [p("x"), { id: "q2", type: "blockquote", children: [h("b", 2)] }, h("c", 2)] }, h("d", 1)])).toEqual(["a", "  b", "  c", "d"]);
  });

  it("writes a heading's text on one line, with labels, and leaves out empty ones", () => {
    const blocks = [h("a", 1, { text: "One" }, { type: "hard_break" }, { text: " two ", marks: [{ type: "bold" }] }, { type: "mention", attrs: { id: "1", label: "Ana" } }), h("b", 1, { text: "  " }), { id: "c", type: "heading", content: [{ text: "No level" }] }];
    expect(contentsEntries(blocks)).toEqual([{ id: "a", text: "One two @Ana", level: 1, indent: 0 }, { id: "c", text: "No level", level: 1, indent: 0 }]);
    const long = contentsEntries([h("l", 1, { text: "\u{1F600}".repeat(500) })])[0]!.text;
    expect([long.length <= 301, long.endsWith("\u{1F600}…")]).toEqual([true, true]);
  });

  it("writes an equation in a heading as its TeX", () => {
    const math: Inline = { type: "math", attrs: { tex: "\\pi" } };
    expect(lines([h("a", 1, { text: "On " }, math), h("b", 1, math)])).toEqual(["On \\pi", "\\pi"]);
  });

  it("leaves out what is suggested for removal", () => {
    const by = { kind: "user", id: "ben" } as const;
    const editor = createEditor({ doc: { blocks: [h("a", 1), h("b", 1, { text: "Keep this" })] }, actor: by });
    editor.run("setSuggesting", { on: true });
    editor.apply({ ops: [], actor: by, selectionAfter: { kind: "text", anchor: { blockId: "b", offset: 4 }, head: { blockId: "b", offset: 9 } } });
    editor.run("deleteSelection");
    editor.apply({ ops: [], actor: by, selectionAfter: { kind: "blocks", blockIds: ["a"] } });
    editor.run("deleteSelection");
    expect(lines([...editor.doc.blocks])).toEqual(["Keep"]);
  });

  it("follows an edit, inside a container too", () => {
    const editor = createEditor({ doc: { blocks: [{ id: "q", type: "blockquote", children: [h("a", 1)] }] } });
    expect(lines([...editor.doc.blocks])).toEqual(["a"]);
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 1, inlines: [{ text: "bc" }] }], actor: editor.actor });
    expect(lines([...editor.doc.blocks])).toEqual(["abc"]);
  });

  it("reads any other depth as 3", () => {
    const given: (Attrs | undefined)[] = [undefined, {}, { depth: 0 }, { depth: 7 }, { depth: 2.5 }, { depth: "2" }, { depth: 2 }, { depth: 6 }];
    expect(given.map((attrs) => contentsDepth(attrs))).toEqual([3, 3, 3, 3, 3, 3, 2, 6]);
  });
});

describe("the block", () => {
  it("is inserted, changed and undone one step each", () => {
    const editor = createEditor({ doc: { blocks: [p("a")] } });
    expect(editor.run("insertAtom", { type: "table_of_contents" }).ok).toBe(true);
    const id = editor.doc.blocks[1]!.id;
    expect(editor.run("setBlockAttrs", { blockId: id, attrs: { depth: 2 } }).ok).toBe(true);
    expect(editor.doc.blocks[1]).toMatchObject({ type: "table_of_contents", attrs: { depth: 2 } });
    for (const depth of [0, 7, 1.5, "2"]) expect(editor.run("setBlockAttrs", { blockId: id, attrs: { depth } }).ok).toBe(false);
    editor.run("undo");
    editor.run("undo");
    expect(editor.doc.blocks).toEqual([p("a")]);
  });
});

describe("withContentsWritten", () => {
  it("writes the list where the block is, linked to the headings, and keeps the rest", () => {
    const quote: Block = { id: "q", type: "blockquote", children: [p("x"), toc()] };
    const doc: Doc = { blocks: [quote, h("a", 1), h("b/ä", 3), h("c", 1)] };
    const out = withContentsWritten(doc);
    const list = out.blocks[0]!.children![1]!;
    expect([list.id, list.type]).toEqual(["toc", "bullet_list"]);
    expect(written(list)).toEqual(["a", "  b/ä", "c"]);
    expect(JSON.stringify(list).match(/"href":"[^"]*"/g)).toEqual(['"href":"#a"', '"href":"#b%2F%C3%A4"', '"href":"#c"']);
    expect(out.blocks[1]).toBe(doc.blocks[1]);
    expect(JSON.stringify(withContentsWritten(doc, { links: false }))).not.toContain("href");
    expect(() => createEditor({ doc: out })).not.toThrow();
  });

  it("gives an empty line without headings, and the document itself without the block", () => {
    expect(withContentsWritten({ blocks: [toc()] }).blocks).toEqual([{ id: "toc", type: "paragraph", content: [] }]);
    const doc = { blocks: [h("a", 1)] };
    expect(withContentsWritten(doc)).toBe(doc);
  });

  it("links to an id that can't be percent-encoded", () => {
    expect(blockHref("a\uD800b")).toBe("#a%EF%BF%BDb");
  });

  it("holds up against many lists, many headings and deep nesting", () => {
    let deep: Block = h("deep", 1);
    for (let i = 0; i < 20_000; i++) deep = { id: `q${i}`, type: "blockquote", children: [deep] };
    const many: Block[] = [deep];
    for (let i = 0; i < 20_000; i++) many.push(h(`h${i}`, (i % 6) + 1), { id: `t${i}`, type: "table_of_contents", attrs: { depth: (i % 6) + 1 } });
    let out: Doc = { blocks: [] };
    const { ms } = timeFastest(() => (out = withContentsWritten({ blocks: many.map((block) => ({ ...block })) })));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(contentsReader(many)(undefined)).toHaveLength(maxContentsEntries);
    const total = out.blocks.reduce((sum, block) => sum + (block.type === "bullet_list" ? written(block).length : 0), 0);
    expect(total).toBe(maxWrittenContentsEntries);
  });
});
