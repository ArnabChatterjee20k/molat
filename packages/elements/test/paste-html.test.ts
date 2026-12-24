// @vitest-environment happy-dom
import { createEditor, isTextRun } from "@molat/engine";
import type { Block, Doc, Editor, Mark } from "@molat/engine";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { anchoredTable } from "../../engine/test/table-doc.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { toHTML } from "@molat/format";
import { defaultSchemaSpec, MAX_INSERT_BLOCKS, tableGrid } from "@molat/engine";
import { MolatEditor } from "../src/editor.ts";
import { readPastedHtml, withoutUnknownNames } from "../src/paste-html.ts";
import { loadPasteReader } from "../src/paste-reader.ts";

// As once the caret has been in an editor; paste-reader.test.ts pastes before that.
beforeAll(async () => void (await loadPasteReader()));

afterEach(() => {
  document.body.replaceChildren();
});

const caretAt = (blockId: string, offset: number) => ({ kind: "text" as const, anchor: { blockId, offset }, head: { blockId, offset } });

/** An editor element over a paragraph "ab" with the caret at its end (or `doc`, caret at `selection`), and the controller it shows. */
function mount(options: { doc?: Doc; selection?: ReturnType<typeof caretAt>; viewOptions?: MolatEditor["viewOptions"] } = {}): { element: MolatEditor; controller: Editor } {
  const doc: Doc = options.doc ?? { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "ab" }] }] };
  const controller = createEditor({ doc, selection: options.selection ?? caretAt("p1", 2) });
  const element = document.createElement("molat-editor") as MolatEditor;
  if (options.viewOptions) element.viewOptions = options.viewOptions;
  element.controller = controller;
  document.body.append(element);
  return { element, controller };
}

function paste(element: Element, data: Record<string, string>): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  element.querySelector(".molat-editor-surface")!.dispatchEvent(event);
  return event;
}

function textOf(block: Block): string {
  return (block.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : "￼")).join("");
}

function marksIn(blocks: readonly Block[]): Mark[] {
  const out: Mark[] = [];
  const stack = [...blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    for (const inline of block.content ?? []) out.push(...(inline.marks ?? []));
    stack.push(...(block.children ?? []));
  }
  return out;
}

const author = `{"kind":"user","id":"someone"}`;
const html =
  `<p>x <strong>bold</strong> <a href="https://example.com/">ok</a> <a href="javascript:alert(1)">bad</a></p>` +
  `<ul><li>one</li><li>two</li></ul>` +
  `<p>a <ins data-suggestion="s1" data-author='${author}'>new</ins><del data-suggestion="s1" data-author='${author}'>old</del> c</p>`;

describe("pasting HTML into <molat-editor>", () => {
  it("inserts the blocks it reads: marks and lists kept, unsafe links and review marks dropped", () => {
    const { element, controller } = mount();
    const event = paste(element, { "text/html": html, "text/plain": "plain" });
    expect(event.defaultPrevented).toBe(true);
    const blocks = controller.doc.blocks;
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "bullet_list", "paragraph"]);
    expect(textOf(blocks[0]!)).toBe("abx bold ok bad");
    expect(blocks[1]!.children!.map((item) => textOf(item.children![0]!))).toEqual(["one", "two"]);
    expect(textOf(blocks[2]!)).toBe("a newold c");
    const marks = marksIn(blocks);
    expect(marks.map((mark) => mark.type).sort()).toEqual(["bold", "link"]);
    expect(marks.find((mark) => mark.type === "link")!.attrs).toMatchObject({ href: "https://example.com/" });
    expect(JSON.stringify(controller.doc)).not.toContain("javascript:");
    expect(controller.selection).toMatchObject({ kind: "text", head: { blockId: blocks[2]!.id, offset: 10 } });
  });

  it("is one undo step", () => {
    const { element, controller } = mount();
    paste(element, { "text/html": html, "text/plain": "plain" });
    expect(controller.run("undo").ok).toBe(true);
    expect(controller.doc.blocks.map(textOf)).toEqual(["ab"]);
  });

  it("pastes the plain text when there is no HTML", () => {
    const { element, controller } = mount();
    paste(element, { "text/plain": "x\ny" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["abx", "y"]);
  });

  it("pastes the plain text when the HTML reads to nothing", () => {
    const { element, controller } = mount();
    paste(element, { "text/html": "<meta charset=utf-8><style>p{}</style>", "text/plain": "x" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["abx"]);
  });

  it("pastes the plain text when the blocks don't fit where the caret is", () => {
    // The reader hands over a block the schema doesn't have: nothing goes in as blocks, so the text does.
    const { element, controller } = mount({
      viewOptions: { readPastedHtml: () => [{ id: "x", type: "no_such_block", content: [] }, { id: "y", type: "paragraph", content: [] }] },
    });
    paste(element, { "text/html": "<p>x</p>", "text/plain": "t" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["abt"]);
  });

  it("pastes into a code block as plain text, ignoring the HTML", () => {
    const doc: Doc = { blocks: [{ id: "c1", type: "code_block", content: [{ text: "ab" }] }] };
    const { element, controller } = mount({ doc, selection: caretAt("c1", 1) });
    paste(element, { "text/html": "<p>x <b>y</b></p>", "text/plain": "x  y" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["ax  yb"]);
    expect(marksIn(controller.doc.blocks)).toEqual([]);
  });

  it("uses a reader the host sets instead", () => {
    const { element, controller } = mount({ viewOptions: { readPastedHtml: (source) => [{ id: "z", type: "paragraph", content: [{ text: `read:${source}` }] }] } });
    paste(element, { "text/html": "<p>x</p>", "text/plain": "t" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["abread:<p>x</p>"]);
  });

  it("falls back to the plain text when the reader throws", () => {
    const { element, controller } = mount({
      viewOptions: {
        readPastedHtml: () => {
          throw new Error("unreadable");
        },
      },
    });
    paste(element, { "text/html": "<p>x</p>", "text/plain": "t" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["abt"]);
  });
});

describe("pasting tab-separated plain text", () => {
  const tabbed = "Name\tTeam\nAnn\tEditor\n";
  const cellBlocks = (table: Block) => table.children!.filter((row) => row.type === "table_row").flatMap((row) => row.children!);
  const cellsOf = (table: Block) => cellBlocks(table).map((cell) => cell.children!.map(textOf).join("/"));
  const typesIn = (doc: Doc) => doc.blocks.map((block) => block.type);
  const listDoc: Doc = { blocks: [{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "p1", type: "paragraph", content: [{ text: "ab" }] }] }] }] };

  it("becomes a table after the caret's line, as one undo step", () => {
    const { element, controller } = mount();
    paste(element, { "text/plain": tabbed });
    expect(typesIn(controller.doc).slice(0, 2)).toEqual(["paragraph", "table"]);
    expect(cellsOf(controller.doc.blocks[1]!)).toEqual(["Name", "Team", "Ann", "Editor"]);
    expect(controller.run("undo").ok).toBe(true);
    expect(controller.doc.blocks.map(textOf)).toEqual(["ab"]);
    expect(controller.can("undo")).toBe(false);
  });

  it("keeps the text around it", () => {
    const { element, controller } = mount();
    paste(element, { "text/plain": `Totals\n${tabbed}as of May` });
    expect(typesIn(controller.doc)).toEqual(["paragraph", "table", "paragraph"]);
    expect([controller.doc.blocks[0]!, controller.doc.blocks[2]!].map(textOf)).toEqual(["abTotals", "as of May"]);
  });

  it("goes into a list item, and into a table cell as lines, since a table holds no other", () => {
    const list = mount({ doc: listDoc });
    paste(list.element, { "text/plain": tabbed });
    expect(cellsOf(list.controller.doc.blocks[0]!.children![0]!.children![1]!)).toEqual(["Name", "Team", "Ann", "Editor"]);
    const table = anchoredTable([["x", "y"]]);
    const inCell = cellBlocks(table)[0]!;
    const cell = mount({ doc: { blocks: [table] }, selection: caretAt(inCell.children![0]!.id, 1) });
    paste(cell.element, { "text/plain": tabbed });
    expect(cellsOf(cell.controller.doc.blocks[0]!)).toEqual(["xName\tTeam/Ann\tEditor/", "y"]);
  });

  it("stays text, tabs kept, in a code block", () => {
    const doc: Doc = { blocks: [{ id: "c1", type: "code_block", content: [{ text: "ab" }] }] };
    const { element, controller } = mount({ doc, selection: caretAt("c1", 1) });
    paste(element, { "text/plain": "x\ty\nz\tw" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["ax\ty\nz\twb"]);
  });

  it("leaves an empty heading a heading, with the lines before the table in it", () => {
    for (const type of ["heading", "paragraph"]) {
      const doc: Doc = { blocks: [{ id: "h", type, ...(type === "heading" ? { attrs: { level: 2 } } : {}), content: [] }] };
      const { element, controller } = mount({ doc, selection: caretAt("h", 0) });
      paste(element, { "text/plain": `Totals\n${tabbed}` });
      expect(typesIn(controller.doc).slice(0, 2)).toEqual([type, "table"]);
      expect(controller.doc.blocks[0]).toEqual({ ...doc.blocks[0], content: [{ text: "Totals" }] });
      expect(controller.run("undo").ok).toBe(true);
      expect(controller.doc).toEqual(doc);
    }
  });

  it("takes the look of the block a selection starts in, whichever way it was made", () => {
    const text: Block = { id: "p", type: "paragraph", content: [{ text: "abc" }] };
    const heading: Block = { id: "h", type: "heading", attrs: { level: 2 }, content: [] };
    for (const blocks of [[text, heading], [heading, text]]) {
      const [start, end] = [{ blockId: blocks[0]!.id, offset: 0 }, { blockId: blocks[1]!.id, offset: blocks[1] === text ? 3 : 0 }];
      for (const [anchor, head] of [[start, end], [end, start]] as const) {
        const { element, controller } = mount({ doc: { blocks }, selection: { kind: "text", anchor, head } });
        paste(element, { "text/plain": `Totals\n${tabbed}` });
        expect(controller.doc.blocks[0]).toEqual({ ...blocks[0], content: [{ text: "Totals" }] });
        expect(controller.doc.blocks[1]!.type).toBe("table");
        expect(controller.run("undo").ok).toBe(true);
        expect(controller.doc).toEqual({ blocks });
      }
    }
  });

  it("goes into an empty caption as one line", () => {
    const table = anchoredTable([["x", "y"]]);
    const doc: Doc = { blocks: [{ ...table, children: [{ id: "cap", type: "table_caption", content: [] }, ...table.children!] }] };
    const { element, controller } = mount({ doc, selection: caretAt("cap", 0) });
    paste(element, { "text/plain": `Totals\n${tabbed}` });
    const caption = controller.doc.blocks[0]!.children!.find((block) => block.type === "table_caption")!;
    expect(textOf(caption).split(/\s+/).filter(Boolean)).toEqual(["Totals", "Name", "Team", "Ann", "Editor"]);
  });

  it("keeps a table of thousands of rows, and says so when one is too large to be a table", () => {
    const rows = (count: number, columns: number) => Array.from({ length: count }, (_, i) => Array.from({ length: columns }, (_, j) => `${i}.${j}`).join("\t")).join("\n");
    const large = mount();
    paste(large.element, { "text/plain": rows(3000, 2) });
    expect(cellBlocks(large.controller.doc.blocks[1]!)).toHaveLength(6000);
    expect(pasteNotice(large.element).textContent).toBe("");
    // More cells than a table may have; then more blocks than one paste may insert.
    for (const text of [rows(2100, 10), rows(1500, 10)]) {
      const { element, controller } = mount();
      paste(element, { "text/plain": text });
      expect(controller.doc.blocks.map(textOf)).toEqual(`ab${text}`.split("\n"));
      expect(pasteNotice(element).textContent).toContain("as plain text");
    }
  });

  it("says nothing about long indented text, which is no table", () => {
    const { element, controller } = mount();
    const text = "{\n\ta\n\tb\n}\n".repeat(5_100);
    paste(element, { "text/plain": text });
    expect(controller.doc.blocks).toHaveLength(20_401);
    expect(pasteNotice(element).textContent).toBe("");
  });

  it("stays lines when it isn't a table, or is one too large", () => {
    for (const text of ["x\ty", "if (x) {\n\tone();\n\ttwo();\n}", `${"a\t".repeat(1100)}\n`.repeat(2)]) {
      const { element, controller } = mount();
      paste(element, { "text/plain": text });
      expect(controller.doc.blocks.map(textOf)).toEqual(`ab${text}`.split("\n"));
    }
  });

  it("is suggested in suggestion mode: rejecting it leaves the text as it was", () => {
    const { element, controller } = mount();
    controller.run("setSuggesting", { on: true });
    paste(element, { "text/plain": tabbed });
    const table = controller.doc.blocks.find((block) => block.type === "table")!;
    expect(table.suggestion).toBeDefined();
    const id = table.suggestion!.suggestion;
    expect(controller.run("rejectSuggestion", { suggestion: id }).ok).toBe(true);
    expect(controller.doc.blocks.map(textOf)).toEqual(["ab"]);
  });

  it("leaves the HTML to stand for the paste when there is some", () => {
    const { element, controller } = mount();
    paste(element, { "text/html": "<p>x</p>", "text/plain": tabbed });
    expect(controller.doc.blocks.map(textOf)).toEqual(["abx"]);
  });

  it("uses a reader the host sets instead", () => {
    const { element, controller } = mount({ viewOptions: { readPastedText: () => null } });
    paste(element, { "text/plain": "a\tb\nc\td" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["aba\tb", "c\td"]);
  });
});

describe("pasting Molat HTML with names the schema doesn't know", () => {
  it("pastes the known content: unknown blocks and atoms as text, unknown marks, attrs and extra removed", () => {
    const written: Doc = {
      blocks: [
        { id: "a1", type: "aside", attrs: { tone: "info" }, extra: { rev: 2 }, content: [{ text: "note " }, { type: "spark", attrs: { label: "S" } }, { text: "glow", marks: [{ type: "glow", extra: { k: "v" } }, { type: "bold", extra: { since: 3 } }] }] },
        { id: "h1", type: "heading", attrs: { level: 2, tone: "loud" }, extra: { pinned: true }, content: [{ text: "T" }] },
      ],
    };
    const { element, controller } = mount();
    paste(element, { "text/html": toHTML(written), "text/plain": "plain" });
    const blocks = controller.doc.blocks;
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "heading"]);
    expect(textOf(blocks[0]!)).toBe("abnote Sglow");
    expect(blocks[1]!.attrs).toEqual({ level: 2 });
    expect(JSON.stringify(controller.doc)).not.toMatch(/"type":"(aside|spark|glow)"|extra|pinned|tone/);
    expect(marksIn(blocks).map((mark) => mark.type)).toEqual(["bold"]);
  });
});

describe("pasting an unknown container and a table", () => {
  const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
  const panel = (id: string, ...children: Block[]): Block => ({ id, type: "panel", children });
  const texts = (blocks: readonly Block[]) => blocks.map(textOf);

  it("keeps document order when an unknown container is flattened", () => {
    const a = paragraph("a", "A");
    expect(texts(withoutUnknownNames([a, panel("u", paragraph("b", "B")), paragraph("c", "C")], defaultSchemaSpec))).toEqual(["A", "B", "C"]);
    expect(texts(withoutUnknownNames([panel("u1", paragraph("x", "X")), panel("u2", paragraph("y", "Y"))], defaultSchemaSpec))).toEqual(["X", "Y"]);
    const nested = panel("u1", panel("u2", paragraph("b", "B")), paragraph("c", "C"), panel("u3", paragraph("d", "D")));
    expect(texts(withoutUnknownNames([a, nested, paragraph("e", "E")], defaultSchemaSpec))).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("keeps order inside known containers too", () => {
    const list: Block = { id: "l", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [panel("u", paragraph("b", "B")), paragraph("c", "C")] }, { id: "i2", type: "list_item", children: [paragraph("d", "D")] }] };
    const [read] = withoutUnknownNames([list], defaultSchemaSpec);
    expect(read!.children!.map((item) => texts(item.children!))).toEqual([["B", "C"], ["D"]]);
  });

  it("pastes Molat HTML with an unknown container between known blocks in order", () => {
    const written: Doc = { blocks: [paragraph("a", "A"), panel("u", paragraph("b", "B")), paragraph("c", "C")] };
    const { element, controller } = mount();
    paste(element, { "text/html": toHTML(written), "text/plain": "plain" });
    expect(controller.doc.blocks.map(textOf)).toEqual(["abA", "B", "C"]);
  });

  it("pastes a table written by toHTML with its cells in their columns", () => {
    const source = anchoredTable([["a/c2"], ["b", "c"]]);
    const { element, controller } = mount();
    paste(element, { "text/html": toHTML({ blocks: [source] }), "text/plain": "plain" });
    const table = controller.doc.blocks.find((block) => block.type === "table")!;
    const grid = tableGrid(table);
    expect(grid.ok && grid.value.problems).toEqual([]);
    expect(grid.ok && grid.value.isAnchored).toBe(true);
  });
});

/** `count` paragraphs as Google Docs puts them on the clipboard: every piece of text with a long style. */
function googleDocsHtml(count: number): string {
  const style = (weight: number) => `font-size:11pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-weight:${weight};font-style:normal;font-variant:normal;text-decoration:none;vertical-align:baseline;white-space:pre;white-space:pre-wrap;`;
  const line = (i: number) => `<p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;"><span style="${style(400)}">Paragraph ${i} has </span><span style="${style(700)}">bold text</span><span style="${style(400)}"> in it.</span></p>`;
  return `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1">${Array.from({ length: count }, (_, i) => line(i)).join("")}</b>`;
}

const pasteNotice = (element: MolatEditor) => element.querySelector<HTMLElement>(".molat-paste-notice")!;

describe("pasting a long document", () => {
  it("keeps the formatting of 3,000 paragraphs from Google Docs, as one undo step", () => {
    const { element, controller } = mount();
    const source = googleDocsHtml(3000);
    expect(source.length).toBeGreaterThan(2_000_000);
    paste(element, { "text/html": source, "text/plain": "plain" });
    expect(controller.doc.blocks).toHaveLength(3000);
    expect(marksIn(controller.doc.blocks)).toHaveLength(3000);
    expect(pasteNotice(element).textContent).toBe("");
    controller.run("undo");
    expect(controller.doc.blocks.map(textOf)).toEqual(["ab"]);
  });

  it("reads 10,000 of them within the time budget", () => {
    const source = googleDocsHtml(10_000);
    readPastedHtml(source);
    const { ms, value } = timeFastest(() => readPastedHtml(source));
    expect(value).toHaveLength(10_000);
    // Forty times the length the budget is meant for (a few hundred KB).
    expect(ms).toBeLessThan(4 * timeBudgetMs());
  });

  it("says so when the formatting had to be left out, until the next edit", () => {
    const { element, controller } = mount();
    const notice = pasteNotice(element);
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toBe("");
    paste(element, { "text/html": "<div>".repeat(300) + "x", "text/plain": "x" });
    expect(textOf(controller.doc.blocks[0]!)).toBe("abx");
    expect(notice.textContent).toContain("pasted as plain text");
    // A collaborator's edit leaves it up.
    controller.applyRemote({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "r" }] }], actor: { kind: "user", id: "peer" }, addToHistory: false });
    expect(notice.textContent).toContain("pasted as plain text");
    controller.run("insertText", { text: "y" });
    expect(notice.textContent).toBe("");
  });

  it("says so when nothing could be pasted", () => {
    const { element, controller } = mount();
    paste(element, { "text/plain": "\n".repeat(MAX_INSERT_BLOCKS) });
    expect(controller.doc.blocks.map(textOf)).toEqual(["ab"]);
    expect(pasteNotice(element).textContent).toContain("too large to paste at once");
  });

  it("puts lines over a selection across list items while suggesting", () => {
    const item = (id: string, value: string): Block => ({ id: `item-${id}`, type: "list_item", children: [{ id, type: "paragraph", content: [{ text: value }] }] });
    const doc: Doc = { blocks: [{ id: "l", type: "bullet_list", children: [item("p1", "one"), item("p2", "two")] }] };
    const { element, controller } = mount({ doc, selection: { ...caretAt("p1", 1), head: { blockId: "p2", offset: 1 } } });
    controller.run("setSuggesting", { on: true });
    paste(element, { "text/plain": "x\ny" });
    const inserted = JSON.stringify(controller.doc);
    expect(inserted).toContain('"text":"x"');
    expect(inserted).toContain('"text":"y"');
    expect(pasteNotice(element).textContent).toBe("");
    expect(controller.run("undo").ok).toBe(true);
    expect(controller.doc).toEqual(doc);
  });

  it("says so when the paste can't go in where the caret is, and changes nothing", () => {
    const doc: Doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "ab" }] }, { id: "p2", type: "paragraph", content: [{ text: "cd" }] }] };
    for (const text of ["x", "x\ny"]) {
      const { element, controller } = mount({ doc });
      controller.run("setSuggesting", { on: true });
      expect(controller.apply({ ops: [{ type: "remove_block", blockId: "p1" }], actor: controller.actor }).ok).toBe(true);
      const before = controller.doc;
      paste(element, { "text/plain": text });
      expect(controller.doc).toBe(before);
      // One message, with the reason: a paste is refused as typing is.
      expect(element.querySelector(".molat-refused-edit")!.textContent).toContain("suggested for removal, so nothing can be added");
      expect(pasteNotice(element).textContent).toBe("");
    }
  });

  it("shows only the latest of the two messages, a refusal or what a paste lost", () => {
    const { element, controller } = mount();
    const refusal = () => element.querySelector(".molat-refused-edit")!.textContent;
    const tooLong = { "text/plain": "\n".repeat(MAX_INSERT_BLOCKS) };
    paste(element, tooLong);
    expect(pasteNotice(element).textContent).toContain("too large to paste at once");
    controller.run("setSuggesting", { on: true });
    expect(controller.apply({ ops: [{ type: "remove_block", blockId: "p1" }], actor: controller.actor }).ok).toBe(true);
    paste(element, { "text/plain": "x" });
    expect(refusal()).toContain("suggested for removal");
    expect(pasteNotice(element).textContent).toBe("");
    paste(element, tooLong);
    expect(refusal()).toBe("");
    expect(pasteNotice(element).textContent).toContain("too large to paste at once");
  });

  it("falls back to the notice when a refused paste has no reason to give", () => {
    const { element, controller } = mount();
    const run = controller.run.bind(controller);
    controller.run = (command, ...rest) => (command === "insertText" ? { ok: false, error: { code: "command_not_applicable", message: "No.", fix: "Move." } } : run(command, ...rest));
    paste(element, { "text/plain": "x" });
    expect(element.querySelector(".molat-refused-edit")!.textContent).toBe("");
    expect(pasteNotice(element).textContent).toContain("can't be pasted here");
  });
});

describe("pasting hostile HTML", () => {
  /** Runs `work` once to warm up, then times the fastest of three runs. */
  function timed<T>(work: () => T): { ms: number; value: T } {
    work();
    return timeFastest(work);
  }

  const cases: [name: string, html: string][] = [
    ["nested lists", "<ul><li>".repeat(120) + "x" + "</li></ul>".repeat(120)],
    ["repeated open tags", "<b>".repeat(80_000) + "x"],
    ["unclosed comments", "<!--".repeat(60_000)],
    ["unmatched markup", "<a href=".repeat(20_000) + "<p>".repeat(20_000)],
    ["very many blocks", "<p>a</p>".repeat(MAX_INSERT_BLOCKS + 1)],
    ["many short runs under many marks", Array.from({ length: 190 }, (_, i) => `<span data-mark="m${i}">`).join("") + "<i>x</i>".repeat(200_000)],
    ["many line breaks under many marks", Array.from({ length: 90 }, (_, i) => `<span data-mark="m${i}">`).join("") + "x<br>".repeat(2_000)],
    ["one tag with very many attributes", `<p ${Array.from({ length: 700_000 }, (_, i) => `a${i}`).join(" ")}>x</p>`],
    ["markup up to the longest read", "<b>x</b>".repeat(1_249_999)],
    ["HTML longer than is read", "<p>a</p>".repeat(1_250_001)],
    ["many items in one list", "<ul>" + "<li>a</li>".repeat(20_000) + "</ul>"],
  ];

  for (const [name, source] of cases) {
    it(`reads ${name} (${Math.round(source.length / 1000)} KB) within the time budget, or pastes the plain text`, () => {
      const { ms, value } = timed(() => readPastedHtml(source));
      expect(ms).toBeLessThan(timeBudgetMs());
      expect(value === null || Array.isArray(value)).toBe(true);
      const warmUp = mount();
      paste(warmUp.element, { "text/html": source, "text/plain": "t" });
      let pasteMs = Infinity;
      let mounted = mount();
      for (let run = 0; run < 3; run++) {
        mounted = mount();
        const start = performance.now();
        paste(mounted.element, { "text/html": source, "text/plain": "t" });
        pasteMs = Math.min(pasteMs, performance.now() - start);
      }
      const { controller } = mounted;
      expect(pasteMs).toBeLessThan(timeBudgetMs());
      expect(controller.doc.blocks.map(textOf)[0]!.startsWith("ab")).toBe(true);
    });
  }
});
