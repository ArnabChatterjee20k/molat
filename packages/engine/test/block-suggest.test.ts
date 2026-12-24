import { describe, expect, it } from "vitest";
import { applyOperation, blockHash, contentLength, contentText, hasChangedSinceMarked, wasEmptyWhenMarked, createEditor, createSchema, createState, defaultSchema, defaultSchemaSpec, findBlock, findBlockSuggestions, findPlace, findSuggestions, invertOperation, isBlockSuggestion, isUnknownBlockSuggestion, findUnknownContent, readDoc, tableGrid, textBlocks, validateDoc } from "../src/index.ts";
import type { Actor, Attrs, Block, BlockSuggestion, Doc, Editor, Inline, Operation } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { parse, render } from "./doc-text.ts";
import { outline } from "./suggest-doc.ts";
import { anchoredTable, docWith } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };
const agent: Actor = { kind: "agent", id: "writer", model: "m1" };
const reviewer: Actor = { kind: "user", id: "reviewer" };

type Step = readonly [string, Record<string, unknown>?];

function expectOk(result: { ok: boolean; error?: { code: string; message: string } }): void {
  if (!result.ok) throw new Error(`${result.error?.code}: ${result.error?.message}`);
}

function codeOf(result: { ok: boolean; error?: { code: string } }): string {
  return result.ok ? "ok" : result.error!.code;
}

function editorOn(text: string, actor: Actor = user, isSuggesting = true): Editor {
  const { doc, selection } = parse(text);
  const editor = createEditor({ doc, ...(selection ? { selection } : {}), actor, now: () => 0 });
  if (isSuggesting) expectOk(editor.run("setSuggesting", { on: true }));
  return editor;
}

/** The text block holding exactly `text`. */
function findText(doc: Doc, text: string): Block {
  const found = [...textBlocks(doc)].find((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("") === text);
  if (!found) throw new Error(`no block with text "${text}"`);
  return found;
}

/** Every suggestion id in the doc, text and block ones. */
function suggestionIds(doc: Doc): string[] {
  return [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];
}

/** The doc after a reviewer accepts (or rejects) every suggestion in one command. */
function resolveAll(doc: Doc, accept: boolean): Doc {
  const editor = createEditor({ doc, actor: reviewer });
  const ids = suggestionIds(doc);
  if (ids.length > 0) expectOk(editor.run(accept ? "acceptSuggestions" : "rejectSuggestions", { suggestions: ids }));
  expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  return editor.doc;
}

/** Runs the steps with suggestion mode on and off, from the same doc. */
function runBoth(text: string, steps: readonly Step[]): { original: Doc; suggested: Editor; direct: Editor } {
  const original = editorOn(text, user, false).doc;
  const suggested = editorOn(text);
  const direct = editorOn(text, user, false);
  for (const [command, args] of steps) {
    expectOk(suggested.run(command, args));
    expectOk(direct.run(command, args));
    expect(validateDoc(suggested.doc, suggested.schema).ok, `${command} on ${text}`).toBe(true);
  }
  return { original, suggested, direct };
}

const kinds = (doc: Doc) => findBlockSuggestions(doc).map((found) => found.kind);

describe("block suggestions: reject all gives the original, accept all gives the direct edits", () => {
  const cases: [string, Step[]][] = [
    ["<p>ab|cd</p>", [["splitBlock"]]],
    ["<p>ab|cd</p>", [["splitBlock"], ["insertText", { text: "X" }]]],
    ["<h1>ab|</h1>", [["splitBlock"], ["insertText", { text: "x" }]]],
    ["<p>|ab</p>", [["splitBlock"], ["insertText", { text: "x" }]]],
    ["<p>ab|</p>", [["splitBlock"], ["splitBlock"], ["insertText", { text: "x" }]]],
    ["<p>ab|cd</p>", [["splitBlock"], ["splitBlock"]]],
    ["<p>ab</p><p>|cd</p>", [["deleteBackward"]]],
    ["<p>ab</p><p>|cd</p>", [["deleteBackward"], ["insertText", { text: "X" }]]],
    ["<p>ab|</p><p>cd</p>", [["deleteForward"]]],
    ["<p>ab</p><p>c|d</p>", [["deleteBackward"], ["deleteBackward"]]],
    ["<p>ab|</p><p>cd</p>", [["deleteForward"], ["splitBlock"]]],
    // Delete goes on in the text it suggested joining (#715).
    ["<p>ab|</p><p>cd</p>", [["deleteForward"], ["deleteForward"]]],
    ["<p>ab|</p><p>cd</p>", [["deleteForward"], ["deleteForward"], ["insertText", { text: "X" }]]],
    ["<p>ab|</p><p>c</p><p>de</p>", [["deleteForward"], ["deleteForward"], ["deleteForward"], ["deleteForward"]]],
    ["<p>ab|</p><p></p><p>de</p>", [["deleteForward"], ["deleteForward"], ["deleteForward"]]],
    ["<p>ab|</p><hr/><p>cd</p>", [["deleteForward"], ["deleteForward"], ["deleteForward"]]],
    ["<p>a|b</p><h2>cd</h2>", [["deleteForward"], ["deleteForward"], ["deleteForward"], ["deleteBackward"]]],
    ["<p>ab|</p><ul><li><p>cd</p></li><li><p>ef</p></li></ul>", [["deleteForward"], ["deleteForward"]]],
    // And Backspace from that text back into the line it joins.
    ["<p>ab|</p><p>cd</p>", [["deleteForward"], ["deleteForward"], ["deleteBackward"]]],
    ["<p>ab</p><p></p><p>|cd</p>", [["deleteBackward"], ["deleteBackward"], ["deleteBackward"]]],
    ["<p>a|b</p>", [["setBlockType", { type: "heading", attrs: { level: 2 } }]]],
    ["<p>a|b</p>", [["setBlockType", { type: "heading", attrs: { level: 2 } }], ["splitBlock"], ["insertText", { text: "x" }]]],
    ["<p>ab</p><p>|cd</p>", [["setBlockType", { type: "heading", attrs: { level: 1 } }], ["deleteBackward"]]],
    ["<h2>|ab</h2>", [["deleteBackward"]]],
    ["<pre>ab</pre><p>|c<b>d</b></p>", [["deleteBackward"]]],
    ["<p>a[b</p><p>c]d</p>", [["deleteSelection"]]],
    ["<p>a[b</p><p>c]d</p>", [["insertText", { text: "X" }]]],
    ["<bq><p>ab</p></bq><p>|cd</p>", [["deleteBackward"]]],
    ["<p>a[b</p><p>c</p><p>d]e</p>", [["deleteSelection"]]],
    ["<p>a[b</p><p>c</p><p>d]e</p>", [["insertText", { text: "X" }]]],
    ["<p>a[b</p><h2>c</h2><ul><li><p>i</p></li><li><p>j</p></li></ul><hr/><p>d]e</p>", [["insertText", { text: "X" }]]],
    ["<p>a[b</p><ul><li><p>i</p></li><li><p>j]k</p></li></ul>", [["deleteSelection"]]],
    ["<p>[ab</p><p>cd</p><p>ef]</p>", [["deleteSelection"]]],
    ["<p>ab</p><hr/><p>|cd</p>", [["deleteBackward"]]],
    ["<p>ab</p><hr/><p>|cd</p>", [["deleteBackward"], ["deleteBackward"]]],
    ["<p>ab|</p><hr/><p>cd</p>", [["deleteForward"]]],
    ["<p>ab|</p><hr/><p>cd</p>", [["deleteForward"], ["deleteForward"]]],
    ["<bq><p>ab</p><hr/></bq><p>|cd</p>", [["deleteBackward"]]],
    ["<p>|</p><p>ab</p>", [["insertAtom", { type: "horizontal_rule" }]]],
    ["<p>ab</p><p>c|d</p>", [["toggleContainer", { type: "blockquote" }]]],
    ["<bq><p>a[b</p><p>c]d</p></bq><p>ef</p>", [["toggleContainer", { type: "blockquote" }]]],
    ["<p>ab</p><p>c|d</p>", [["toggleList", { type: "bullet_list" }]]],
    ["<p>a[b</p><p>c]d</p>", [["toggleList", { type: "task_list" }], ["insertText", { text: "X" }]]],
    ["<ul><li><p>a|b</p></li></ul>", [["toggleList", { type: "bullet_list" }]]],
    ["<ul><li><p>a|b</p></li><li><p>cd</p></li></ul>", [["splitBlock"], ["insertText", { text: "x" }]]],
    ["<ul><li><p>a|b</p><ul><li><p>cd</p></li></ul></li></ul>", [["splitBlock"]]],
    ["<tl><ti checked=true><p>|ab</p><tl><ti><p>cd</p></ti></tl></ti></tl>", [["splitBlock"], ["insertText", { text: "x" }]]],
    ["<tl><ti checked=true><p>a|b</p></ti></tl>", [["deleteBackward"], ["splitBlock"], ["insertText", { text: "x" }]]],
    ["<tl><ti><p>ef</p></ti><ti checked=true><p>|ab</p></ti></tl>", [["deleteBackward"], ["splitBlock"]]],
    ["<ul><li><p>a</p></li><li><p>b[</p></li><li><p>c]</p></li></ul>", [["outdent"]]],
    ["<bq><p>|ab</p><p>cd</p></bq>", [["deleteBackward"]]],
    ["<bq><p>ab</p><p>|</p></bq>", [["splitBlock"], ["insertText", { text: "x" }]]],
  ];
  for (const [text, steps] of cases) {
    it(`${steps.map(([command]) => command).join(", ")} on ${text}`, () => {
      const { original, suggested, direct } = runBoth(text, steps);
      expect(suggestionIds(suggested.doc).length).toBeGreaterThan(0);
      expect(resolveAll(suggested.doc, false)).toEqual(original);
      const accepted = resolveAll(suggested.doc, true);
      expect(render(accepted)).toBe(render(direct.doc));
      expect(suggestionIds(accepted)).toEqual([]);
    });
  }

  it("Delete goes on in text someone else suggested joining, and does nothing more at its end than any Delete there (#715)", () => {
    const { doc, selection } = parse("<p>ab|</p><p>cd</p>");
    const theirs = createEditor({ doc, selection: selection!, actor: agent });
    expectOk(theirs.run("setSuggesting", { on: true }));
    expectOk(theirs.run("deleteForward"));
    const mine = createEditor({ doc: theirs.doc, selection: selection!, actor: user });
    expectOk(mine.run("setSuggesting", { on: true }));
    expectOk(mine.run("deleteForward"));
    expectOk(mine.run("deleteForward"));
    expect(codeOf(mine.run("deleteForward"))).toBe("command_not_applicable");
    expect(render(resolveAll(mine.doc, true))).toBe("<p>ab</p>");
    expect(resolveAll(mine.doc, false)).toEqual(doc);
  });

  it("Backspace at the start of text someone else suggested joining deletes the character before it (#715)", () => {
    const { doc, selection } = parse("<p>ab</p><p>|cd</p>");
    const theirs = createEditor({ doc, selection: selection!, actor: agent });
    expectOk(theirs.run("setSuggesting", { on: true }));
    expectOk(theirs.run("deleteBackward"));
    const mine = createEditor({ doc: theirs.doc, selection: selection!, actor: user });
    expectOk(mine.run("setSuggesting", { on: true }));
    expectOk(mine.run("deleteBackward"));
    expect(render(resolveAll(mine.doc, true))).toBe("<p>acd</p>");
    expect(resolveAll(mine.doc, false)).toEqual(doc);
  });

  it("Delete goes through thousands of lines suggested to join within the time budget (#715)", () => {
    const blocks: Block[] = Array.from({ length: 5000 }, (_, i) => ({ id: `b${i}`, type: "paragraph", content: i === 0 || i === 4999 ? [{ text: "x" }] : [], ...(i > 0 ? { suggestion: { kind: "join" as const, suggestion: "s1", author: user } } : {}) }));
    const { doc } = createState({ doc: { blocks } });
    const press = () => {
      const editor = createEditor({ doc, selection: caretAt("b0", 1), actor: user });
      expectOk(editor.run("setSuggesting", { on: true }));
      expectOk(editor.run("deleteForward"));
      return editor;
    };
    press(); // warm-up
    const { ms, value } = timeFastest(press);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value.selection).toMatchObject({ head: { blockId: "b4999", offset: 1 } });
  });

  it("a paste of several blocks", () => {
    const blocks = [
      { id: "x1", type: "paragraph", content: [{ text: "one" }] },
      { id: "x2", type: "heading", attrs: { level: 2 }, content: [{ text: "two" }] },
    ];
    const { original, suggested, direct } = runBoth("<p>a|b</p>", [["insertContent", { blocks }]]);
    expect(resolveAll(suggested.doc, false)).toEqual(original);
    expect(render(resolveAll(suggested.doc, true))).toBe(render(direct.doc));
  });
});

/** Selects whole blocks, with a caret elsewhere before. */
function selectBlocks(editor: Editor, blockIds: string[]): void {
  expectOk(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "blocks", blockIds } }));
}

const removedIds = (doc: Doc) => findBlockSuggestions(doc).filter((found) => found.kind === "remove").map((found) => found.blockId);

const rowsOf = (table: Block) => table.children!.filter((child) => child.type === "table_row");

describe("a paste of several blocks where other changes are suggested", () => {
  const paragraph = (text: string): Block => ({ id: "x", type: "paragraph", content: [{ text }] });
  const list: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("item")] }] };
  const rule: Block = { id: "r", type: "horizontal_rule" };
  const paste = (...blocks: Block[]): Step => ["insertContent", { blocks }];
  const cases: [string, string, Step[]][] = [
    ["over a selection across two blocks (#702)", "<p>a[b</p><p>c]d</p>", [paste(list)]],
    ["over a selection across two blocks, with a paragraph last (#702)", "<p>a[b</p><p>c]d</p>", [paste(list, paragraph("last"))]],
    ["over a selection across two blocks of different types (#702)", "<h1>a[b</h1><p>c]d</p>", [paste(list)]],
    ["over all of the text of a block (#702)", "<p>a</p><p>[bc]</p><p>d</p>", [["deleteSelection"], paste(list)]],
    ["over all of the text of a block, with a heading first (#702)", "<p>a</p><p>[bc]</p>", [["deleteSelection"], paste({ ...paragraph("t"), type: "heading", attrs: { level: 2 } }, rule)]],
    ["over all of the text of two blocks (#702)", "<p>[ab</p><p>cd]</p>", [["deleteSelection"], paste(rule, list)]],
    ["in a list item (#699)", "<ul><li><p>a|b</p></li><li><p>c</p></li></ul>", [paste(list)]],
    ["in a list item, with a paragraph last (#699)", "<ul><li><p>a|<b>b</b></p></li></ul>", [paste(list, paragraph("last"))]],
    ["in a list item with a sub-list (#699)", "<ul><li><p>a|b</p><ul><li><p>c</p></li></ul></li></ul>", [paste(paragraph("first"), list)]],
    ["over a selection across two list items (#702)", "<ul><li><p>a[b</p></li><li><p>c]d</p></li></ul>", [paste(list)]],
  ];
  for (const [name, text, steps] of cases) {
    it(`${name}: accepting all gives the direct paste, rejecting all the original`, () => {
      const { original, suggested, direct } = runBoth(text, steps);
      expect(render(resolveAll(suggested.doc, true))).toBe(render(direct.doc));
      expect(resolveAll(suggested.doc, false)).toEqual(original);
    });
  }

  const inCode: [string, Step][] = [
    ["a list and a rule", paste(list, rule, paragraph("last"))],
    ["Enter", ["splitBlock"]],
    ["lines of text", ["insertText", { text: "y\n\nz" }]],
  ];
  for (const [name, [command, args]] of inCode) {
    it(`${name} in formatted text suggested to join code: accepting all gives the direct edit, rejecting all the original (#713)`, () => {
      const text = "<pre>x</pre><p>|a<b>b</b></p>";
      const original = editorOn(text, user, false).doc;
      const results = [true, false].map((isSuggesting) => {
        const editor = editorOn(text, user, isSuggesting);
        const { id } = findText(editor.doc, "ab");
        expectOk(editor.run("deleteBackward"));
        const point = isSuggesting ? { blockId: id, offset: 1 } : { blockId: editor.doc.blocks[0]!.id, offset: 2 };
        expectOk(editor.apply({ ops: [], actor: user, selectionAfter: { kind: "text", anchor: point, head: point } }));
        expectOk(editor.run(command, args));
        return editor.doc;
      });
      expect(render(resolveAll(results[0]!, true))).toBe(render(results[1]!));
      expect(resolveAll(results[0]!, false)).toEqual(original);
    });
  }

  describe("over all of a line's text", () => {
    const lineIn = (doc: Doc) => [...textBlocks(doc)].find((block) => contentText(block.content!).includes("keep me"))!;
    const lines = (doc: Doc) => [...textBlocks(doc)].map((block) => contentText(block.content!));
    const resolveIn = (doc: Doc, ...steps: ["acceptSuggestions" | "rejectSuggestions", string][]): Doc => {
      const editor = createEditor({ doc, actor: reviewer });
      for (const [command, id] of steps) if (suggestionIds(editor.doc).includes(id)) expectOk(editor.run(command, { suggestions: [id] }));
      return editor.doc;
    };
    const texts: [string, string][] = [["a line", "<p>top</p><p>[keep me]</p><p>end</p>"], ["a list item", "<ul><li><p>top</p></li><li><p>[keep me]</p></li><li><p>end</p></li></ul>"]];

    it.each(texts)("%s: what someone writes there meanwhile stays when all is accepted or rejected", (_, text) => {
      const editor = editorOn(text, user);
      expectOk(editor.run("insertContent", { blocks: [list] }));
      const ben = createEditor({ doc: editor.doc, actor: agent });
      expectOk(ben.apply({ ops: [{ type: "insert_inline", blockId: lineIn(editor.doc).id, offset: 7, inlines: [{ text: " BEN" }] }], actor: agent }));
      const written = ben.doc;
      expect(lines(resolveAll(written, true))).toEqual(["top", " BEN", "item", "end"]);
      expect(lines(resolveAll(written, false))).toEqual(["top", "keep me BEN", "end"]);
    });

    it.each(texts)("%s: the text and the paste can each be kept, in either order", (_, text) => {
      const editor = editorOn(text, user);
      expectOk(editor.run("insertContent", { blocks: [list] }));
      const struck = String(lineIn(editor.doc).content![0]!.marks!.find(({ type }) => type === "deletion")!.attrs!.suggestion);
      const pasted = suggestionIds(editor.doc).find((id) => id !== struck)!;
      expect(suggestionIds(editor.doc)).toHaveLength(2);
      for (const order of [1, -1]) {
        const steps = (first: "acceptSuggestions" | "rejectSuggestions", second: "acceptSuggestions" | "rejectSuggestions") => {
          const both: ["acceptSuggestions" | "rejectSuggestions", string][] = [[first, struck], [second, pasted]];
          return order > 0 ? both : both.reverse();
        };
        expect(lines(resolveIn(editor.doc, ...steps("rejectSuggestions", "acceptSuggestions")))).toEqual(["top", "keep me", "item", "end"]);
        expect(lines(resolveIn(editor.doc, ...steps("acceptSuggestions", "acceptSuggestions")))).toEqual(["top", "item", "end"]);
        expect(lines(resolveIn(editor.doc, ...steps("rejectSuggestions", "rejectSuggestions")))).toEqual(["top", "keep me", "end"]);
      }
    });

    it.each(texts)("%s that someone else struck: rejecting theirs keeps it, in either order", (_, text) => {
      const theirs = editorOn(text, agent);
      expectOk(theirs.run("deleteSelection"));
      const [struck] = suggestionIds(theirs.doc);
      const point = { blockId: lineIn(theirs.doc).id, offset: 7 };
      const editor = createEditor({ doc: theirs.doc, selection: { kind: "text", anchor: point, head: point }, actor: user, now: () => 0 });
      expectOk(editor.run("setSuggesting", { on: true }));
      expectOk(editor.run("insertContent", { blocks: [list] }));
      const [pasted] = suggestionIds(editor.doc).filter((id) => id !== struck);
      expect(lines(resolveIn(editor.doc, ["rejectSuggestions", struck!], ["acceptSuggestions", pasted!]))).toEqual(["top", "keep me", "item", "end"]);
      expect(lines(resolveIn(editor.doc, ["acceptSuggestions", pasted!], ["rejectSuggestions", struck!]))).toEqual(["top", "keep me", "item", "end"]);
      expect(lines(resolveAll(editor.doc, true))).toEqual(["top", "item", "end"]);
    });

    const code: Block = { id: "c", type: "code_block", content: [{ text: "x = 1" }] };
    it.each<[string, Inline[]]>([
      ["bold", [{ text: "Example", marks: [{ type: "bold" }] }]],
      ["a link", [{ text: "Example", marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }]],
      ["a line break", [{ text: "Exam" }, { type: "hard_break" }, { text: "ple" }]],
    ])("with %s: pasted code replaces it, as directly", (_, content) => {
      const doc: Doc = { blocks: [{ id: "b", type: "paragraph", content }] };
      const paste = (isSuggesting: boolean) => {
        const editor = createEditor({ doc, actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId: "b", offset: 0 }, head: { blockId: "b", offset: contentLength(content) } } });
        expectOk(editor.run("setSuggesting", { on: isSuggesting }));
        expectOk(editor.run("insertContent", { blocks: [code, paragraph("after")] }));
        return editor.doc;
      };
      expect(render(resolveAll(paste(true), true))).toBe(render(paste(false)));
      expect(resolveAll(paste(true), false)).toEqual(doc);
    });

    it.each<[string, Block[]]>([["a heading and a list", [{ id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "H" }] }, list]], ["a list and code", [list, code]]])("in a line whose type someone else suggested changing, %s goes in, and their change stays theirs", (_, blocks) => {
      const suggestion: BlockSuggestion = { kind: "set", suggestion: "theirs", author: agent, previous: { blockType: "code_block" } };
      const editor = createEditor({ doc: { blocks: [{ id: "b", type: "paragraph", content: [{ text: "keep me" }], suggestion }] }, actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId: "b", offset: 0 }, head: { blockId: "b", offset: 7 } } });
      expectOk(editor.run("setSuggesting", { on: true }));
      expectOk(editor.run("insertContent", { blocks }));
      expect(findBlock(editor.doc, "b")!.suggestion).toEqual(suggestion);
      expect(render(resolveAll(editor.doc, false))).toBe("<pre>keep me</pre>");
    });
  });

  it("replaces an empty line that someone else suggested joining the next line to", () => {
    const suggestion: BlockSuggestion = { kind: "join", suggestion: "theirs", author: agent };
    const doc: Doc = { blocks: [{ id: "a", type: "paragraph", content: [] }, { id: "b", type: "paragraph", content: [], suggestion }] };
    const editor = createEditor({ doc, actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 0 } } });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertContent", { blocks: [list] }));
    expect(render(resolveAll(editor.doc, true))).toBe("<ul><li><p>item</p></li></ul>");
    expect(render(resolveAll(editor.doc, false))).toBe("<p></p><p></p>");
  });

  it("pastes over the text of someone else's suggested new line, which stays as an empty line", () => {
    const suggestion: BlockSuggestion = { kind: "insert", suggestion: "theirs", author: agent };
    const doc: Doc = { blocks: [{ id: "a", type: "paragraph", content: [{ text: "new" }], suggestion }, paragraph("end")] };
    const editor = createEditor({ doc, actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 3 } } });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertContent", { blocks: [list] }));
    expect(render(resolveAll(editor.doc, true))).toBe("<p></p><ul><li><p>item</p></li></ul><p>end</p>");
    expect(render(resolveAll(editor.doc, false))).toBe("<p>end</p>");
  });

  it.each<[string, Block[]]>([
    ["a list", [list]],
    ["a quote and a list", [{ id: "q", type: "blockquote", children: [paragraph("Q")] }, list]],
    ["a rule and a list", [{ id: "r", type: "horizontal_rule" }, list]],
    ["a list and a line", [list, paragraph("P")]],
  ])("%s pasted into an item just made with Enter gives the direct paste, or the original", (_, blocks) => {
    const text = "<ul><li><p>milk|</p></li><li><p>bread</p></li></ul>";
    const paste = (editor: Editor) => {
      expectOk(editor.run("splitBlock"));
      expectOk(editor.run("insertContent", { blocks }));
      return editor.doc;
    };
    const suggested = paste(editorOn(text, user));
    const { doc, selection } = parse(text);
    expect(render(resolveAll(suggested, true))).toBe(render(paste(createEditor({ doc, selection, actor: user, now: () => 0 }))));
    expect(render(resolveAll(suggested, false))).toBe(render(doc));
  });

  it("takes a list in what is left of an item suggested to join the one before", () => {
    const editor = editorOn("<ul><li><p>ab[cd</p></li><li><p>ef]gh</p></li></ul>", user);
    expectOk(editor.run("deleteSelection"));
    const left = [...textBlocks(editor.doc)].at(-1)!;
    const at = { blockId: left.id, offset: contentText(left.content!).length - 1 };
    expectOk(editor.apply({ ops: [], actor: user, selectionAfter: { kind: "text", anchor: at, head: at } }));
    expectOk(editor.run("insertContent", { blocks: [list] }));
    expect(render(resolveAll(editor.doc, true))).toBe("<ul><li><p>abg</p></li><li><p>item</p></li><li><p>h</p></li></ul>");
    expect(render(resolveAll(editor.doc, false))).toBe("<ul><li><p>abcd</p></li><li><p>efgh</p></li></ul>");
  });

  it("pasted in a line whose start someone else struck and split off, keeps that text in every order of rejecting theirs and accepting the paste (#1184)", () => {
    const theirs = editorOn("<p>keep| me</p>", agent);
    expectOk(theirs.run("splitBlock"));
    const { id } = theirs.doc.blocks[0]!;
    const at = (offset: number) => ({ blockId: id, offset });
    expectOk(theirs.apply({ ops: [], actor: agent, selectionAfter: { kind: "text", anchor: at(0), head: at(4) } }));
    expectOk(theirs.run("deleteSelection"));
    const rejected = suggestionIds(theirs.doc);
    const editor = createEditor({ doc: theirs.doc, selection: { kind: "text", anchor: at(4), head: at(4) }, actor: user, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertContent", { blocks: [list] }));
    const [a, b, c, ...more] = suggestionIds(editor.doc);
    expect(more).toEqual([]);
    for (const order of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
      const review = createEditor({ doc: editor.doc, actor: reviewer });
      for (const suggestion of order) expectOk(review.run(rejected.includes(suggestion!) ? "rejectSuggestion" : "acceptSuggestion", { suggestion }));
      expect(render(review.doc)).toBe("<p>keep me</p><ul><li><p>item</p></li></ul>");
    }
  });

  it("doesn't move text with a comment into text suggested to join code, where the comment would be lost (#713)", () => {
    const suggestion: BlockSuggestion = { kind: "join", suggestion: "s", author: user };
    const doc: Doc = { blocks: [{ id: "code", type: "code_block", content: [{ text: "x" }] }, { id: "b", type: "paragraph", content: [{ text: "ab" }], suggestion }, { id: "c", type: "paragraph", content: [{ text: "cde", marks: [{ type: "comment", attrs: { thread: "t1" } }] }] }] };
    const editor = createEditor({ doc, actor: user, now: () => 0, selection: { kind: "text", anchor: { blockId: "c", offset: 0 }, head: { blockId: "c", offset: 3 } } });
    expectOk(editor.run("setSuggesting", { on: true }));
    const move = (isCopy: boolean) => editor.run("moveContent", { anchor: { blockId: "c", offset: 0 }, head: { blockId: "c", offset: 3 }, to: { blockId: "b", offset: 1 }, isCopy });
    const moved = move(false);
    expect(moved.ok ? null : moved.error.code).toBe("schema_violation");
    expect(editor.doc).toEqual(doc);
    expectOk(move(true));
  });

  it("keeps who suggested the text after the caret when it moves to an item of its own (#699)", () => {
    const first = editorOn("<ul><li><p>ab|</p></li></ul>", agent);
    expectOk(first.run("insertText", { text: "new" }));
    const [theirs] = suggestionIds(first.doc);
    const { id } = first.doc.blocks[0]!.children![0]!.children![0]!;
    const point = { blockId: id, offset: 1 };
    const editor = createEditor({ doc: first.doc, selection: { kind: "text", anchor: point, head: point }, actor: user, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertContent", { blocks: [list] }));
    const review = createEditor({ doc: editor.doc, actor: reviewer });
    expectOk(review.run("rejectSuggestions", { suggestions: [theirs!] }));
    expect(render(resolveAll(review.doc, true))).toBe("<ul><li><p>a</p></li><li><p>item</p></li><li><p>b</p></li></ul>");
  });

  it("keeps text someone else struck after the caret in the actor's own new block (#713)", () => {
    const first = editorOn("<p>a|</p>");
    expectOk(first.run("splitBlock"));
    expectOk(first.run("insertText", { text: "new" }));
    const { id } = findText(first.doc, "new");
    const range = (from: number, to: number) => ({ kind: "text" as const, anchor: { blockId: id, offset: from }, head: { blockId: id, offset: to } });
    const second = createEditor({ doc: first.doc, selection: range(1, 3), actor: agent, now: () => 0 });
    expectOk(second.run("setSuggesting", { on: true }));
    expectOk(second.run("deleteSelection"));
    const struck = findSuggestions(second.doc).filter((found) => found.deletions.length > 0).map((found) => found.id);
    const editor = createEditor({ doc: second.doc, selection: range(1, 1), actor: user, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertContent", { blocks: [list] }));
    expect(findSuggestions(editor.doc).filter((found) => found.deletions.length > 0).map((found) => found.id)).toEqual(struck);
    const review = createEditor({ doc: editor.doc, actor: reviewer });
    expectOk(review.run("rejectSuggestions", { suggestions: struck }));
    expect(render(resolveAll(review.doc, true))).toBe("<p>a</p><p>new</p><ul><li><p>item</p></li></ul>");
  });
});

describe("suggested removal of whole blocks (#543)", () => {
  const three = "<p>ab</p><h2>cd</h2><p>ef</p>";

  /** Runs `command` over the selected blocks, suggested and directly, and checks accept all, reject all and one undo. */
  function overBlocks(doc: Doc, blockIds: string[], command: string, args?: Record<string, unknown>): Editor {
    const suggested = createEditor({ doc, actor: user, now: () => 0 });
    expectOk(suggested.run("setSuggesting", { on: true }));
    const direct = createEditor({ doc, actor: user, now: () => 0 });
    const original = suggested.doc;
    for (const editor of [suggested, direct]) {
      selectBlocks(editor, blockIds);
      expectOk(editor.run(command, args));
    }
    expect(validateDoc(suggested.doc, suggested.schema).ok).toBe(true);
    expect(render(resolveAll(suggested.doc, true))).toBe(render(direct.doc));
    expect(resolveAll(suggested.doc, false)).toEqual(original);
    const suggestedDoc = suggested.doc;
    expectOk(suggested.run("undo"));
    expect(suggested.doc).toEqual(original);
    expectOk(suggested.run("redo"));
    expect(suggested.doc).toEqual(suggestedDoc);
    return suggested;
  }

  it("deleting a selected block marks it and keeps it, with the caret in the text still there", () => {
    const editor = overBlocks(parse(three).doc, ["b2"], "deleteBackward");
    expect(outline(editor.doc)).toEqual(["ab", "cd", "ef"]);
    expect(findBlockSuggestions(editor.doc)).toEqual([{ kind: "remove", suggestion: expect.any(String), author: user, blockId: "b2", contentHash: expect.stringMatching(/^[0-9a-f]{14}$/) }]);
    expect(findSuggestions(editor.doc)).toEqual([]);
    const forward = overBlocks(parse(three).doc, ["b2"], "deleteForward");
    expect(removedIds(forward.doc)).toEqual(["b2"]);
  });

  it("leaves the caret beside the removed blocks, never inside one", () => {
    const editor = editorOn(three);
    selectBlocks(editor, ["b2"]);
    expectOk(editor.run("deleteBackward"));
    expect(editor.selection).toEqual(caretAt("b3", 0));
    selectBlocks(editor, ["b3"]);
    expectOk(editor.run("deleteBackward"));
    expect(editor.selection).toEqual(caretAt("b1", 2));
  });

  it("removing every block suggests an empty line to type in, as a direct edit leaves one", () => {
    const editor = overBlocks(parse("<p>ab</p><p>cd</p>").doc, ["b1", "b2"], "deleteSelection");
    expect(kinds(editor.doc).sort()).toEqual(["insert", "remove", "remove"]);
    expect(new Set(findBlockSuggestions(editor.doc).map((found) => found.suggestion)).size).toBe(1);
  });

  it("typing over selected blocks suggests the new text in their place, under one id", () => {
    const editor = overBlocks(parse(three).doc, ["b1", "b2"], "insertText", { text: "new" });
    expect(outline(editor.doc)).toEqual(["new", "ab", "cd", "ef"]);
    expect(new Set(suggestionIds(editor.doc)).size).toBe(1);
  });

  it("a container goes with all it holds, and a table too; its rows and cells can't be removed on their own", () => {
    overBlocks(parse("<p>a</p><ul><li><p>i</p></li><li><p>j</p></li></ul>").doc, ["b2"], "deleteSelection");
    const doc = docWith(anchoredTable([["x", "y"], ["z", "w"]]));
    expect(removedIds(overBlocks(doc, ["t"], "deleteSelection").doc)).toEqual(["t"]);
    const editor = createEditor({ doc, selection: caretAt("px", 0), actor: user, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    const before = editor.doc;
    const refusals: [string, Record<string, unknown>?][] = [["deleteRow"], ["deleteColumn"], ["insertRowAfter"], ["insertColumnAfter"], ["mergeCells", { cellIds: doc.blocks.flatMap((block) => (block.id === "t" ? rowsOf(block).flatMap((row) => row.children!.map((cell) => cell.id)) : [])) }]];
    for (const [command, args] of refusals) {
      expect(editor.run(command, args), command).toMatchObject({ ok: false, error: { code: "suggestion_unsupported", message: expect.stringContaining("the structure of a table") } });
    }
    expect(editor.doc).toBe(before);
    expectOk(editor.run("deleteTable"));
    expect(removedIds(editor.doc)).toEqual(["t"]);
    expect(resolveAll(editor.doc, false)).toEqual(before);
  });

  it("a pasted or inserted table is one suggested new block: accepting keeps all of it, rejecting takes all of it", () => {
    const pasted = anchoredTable([["x", "y"], ["z", "w"]]);
    const inserts: [string, (editor: Editor) => unknown][] = [
      ["insertContent", (editor) => expectOk(editor.run("insertContent", { blocks: [{ id: "s", type: "paragraph", content: [{ text: "S" }] }, pasted, { id: "e", type: "paragraph", content: [{ text: "E" }] }] }))],
      ["insertTable", (editor) => expectOk(editor.run("insertTable", { rows: 2, columns: 2 }))],
    ];
    for (const [name, insert] of inserts) {
      const editor = editorOn("<p>a|b</p>");
      const original = editor.doc;
      insert(editor);
      const table = editor.doc.blocks.find((block) => block.type === "table")!;
      expect(table.suggestion?.kind, name).toBe("insert");
      expect(tableGrid(table).ok, name).toBe(true);
      // Changes the author makes in it belong to it, its structure too.
      const cellText = table.children!.find((child) => child.type === "table_row")!.children![0]!.children![0]!.id;
      expectOk(editor.apply({ ops: [], actor: user, selectionAfter: { kind: "text", anchor: { blockId: cellText, offset: 0 }, head: { blockId: cellText, offset: 0 } } }));
      expectOk(editor.run("insertText", { text: "new " }));
      for (const command of ["insertRowAfter", "insertColumnAfter", "toggleHeaderRow", "deleteColumn"]) expectOk(editor.run(command));
      expect(findBlockSuggestions(editor.doc).filter((found) => found.blockId !== table.id && found.blockId.startsWith(table.id)), name).toEqual([]);
      expect(resolveAll(editor.doc, false), name).toEqual(original);
      const accepted = resolveAll(editor.doc, true);
      const { suggestion: _gone, ...kept } = editor.doc.blocks.find((block) => block.id === table.id)!;
      expect(accepted.blocks.find((block) => block.id === table.id), name).toEqual(kept);
      expect(suggestionIds(accepted), name).toEqual([]);
      // Someone else can suggest text in it, but no rows or columns.
      const other = createEditor({ doc: editor.doc, selection: caretAt(cellText, 0), actor: { kind: "user", id: "other" }, now: () => 0 });
      expectOk(other.run("setSuggesting", { on: true }));
      expect(codeOf(other.run("insertRowAfter")), name).toBe("suggestion_unsupported");
      expectOk(other.run("insertText", { text: "o" }));
      expect(resolveAll(other.doc, false), name).toEqual(original);
    }
  });

  it("merging cells is refused in terms of the table, with text in them and without, and works in the author's own new table", () => {
    const filled = docWith(anchoredTable([["x", "y"]]));
    const empty = JSON.parse(JSON.stringify(filled).replaceAll(/\{"text":"[xy]"\}/g, "")) as Doc;
    for (const doc of [filled, empty]) {
      const editor = createEditor({ doc, actor: user });
      expectOk(editor.run("setSuggesting", { on: true }));
      const refused = editor.run("mergeCells", { cellIds: ["x", "y"] });
      expect(refused.ok ? "" : refused.error.message).toContain("changing the structure of a table");
      expect(editor.doc).toEqual(doc);
      expectOk(editor.run("insertTable", { rows: 1, columns: 2 }));
      const table = editor.doc.blocks.find((block) => block.suggestion?.kind === "insert")!;
      expectOk(editor.run("mergeCells", { cellIds: table.children!.flatMap((row) => row.children ?? []).map((cell) => cell.id) }));
    }
  });

  it("removing all of a cell's blocks leaves it a suggested empty line", () => {
    const table = anchoredTable([["x", "y"]]);
    const doc = docWith(table);
    const editor = overBlocks(doc, ["px"], "deleteSelection");
    expect(kinds(editor.doc).sort()).toEqual(["insert", "remove"]);
    const caret = editor.selection;
    expect(caret?.kind).toBe("text");
  });

  it("a removed block's own suggested type change goes with it, and its own new blocks go for real", () => {
    const editor = editorOn("<p>a|b</p><p>cd</p>");
    const original = editor.doc;
    expectOk(editor.run("setBlockType", { type: "heading", attrs: { level: 1 } }));
    expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "n", type: "paragraph", content: [{ text: "new" }] } }], actor: user }));
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "b1" }, { type: "remove_block", blockId: "n" }], actor: user }));
    expect(findBlockSuggestions(editor.doc).map(({ kind, blockId }) => ({ kind, blockId }))).toEqual([{ kind: "remove", blockId: "b1" }]);
    expect(editor.doc.blocks[0]!.type).toBe("paragraph");
    expect(resolveAll(editor.doc, false)).toEqual(original);
  });

  it("removing the actor's own suggested split takes the split back and strikes its text", () => {
    const editor = editorOn("<p>ab|cd</p><p>ef</p>");
    const original = editor.doc;
    expectOk(editor.run("splitBlock"));
    expectOk(editor.run("insertText", { text: "X" }));
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: editor.doc.blocks[1]!.id }], actor: user }));
    expect(outline(editor.doc)).toEqual(["ab{-1:cd}", "ef"]);
    expect(findBlockSuggestions(editor.doc)).toEqual([]);
    expect(resolveAll(editor.doc, false)).toEqual(original);
    expect(outline(resolveAll(editor.doc, true))).toEqual(["ab", "ef"]);
  });

  it("Backspace joins past a removed block, also when that was the first half of the actor's own split", () => {
    const editor = editorOn("<p>ab</p><p>cd|ef</p>");
    const original = editor.doc;
    expectOk(editor.run("splitBlock"));
    const half = editor.doc.blocks[2]!.id;
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "b2" }], actor: user, selectionAfter: caretAt(half, 0) }));
    expectOk(editor.run("deleteBackward"));
    expect(editor.selection).toEqual(caretAt("b1", 2));
    expect(outline(resolveAll(editor.doc, true))).toEqual(["abef"]);
    expect(resolveAll(editor.doc, false)).toEqual(original);
  });

  it("nothing new goes into a removed block; more deleting or a type change there does nothing", () => {
    const editor = editorOn("<p>ab</p><bq><p>cd</p></bq><p>ef</p>");
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "b2" }], actor: user }));
    const removed = editor.doc;
    for (const op of [
      { type: "insert_inline", blockId: "b3", offset: 0, inlines: [{ text: "x" }] },
      { type: "split_block", blockId: "b3", offset: 1, newBlockId: "n1" },
      { type: "insert_block", parentId: "b2", index: 0, block: { id: "n1", type: "paragraph", content: [] } },
      { type: "merge_block", blockId: "b4", intoBlockId: "b3" },
    ] as const) {
      expect(codeOf(editor.apply({ ops: [op], actor: user })), op.type).toBe("suggestion_unsupported");
    }
    for (const op of [
      { type: "remove_block", blockId: "b2" },
      { type: "remove_block", blockId: "b3" },
      { type: "remove_inline", blockId: "b3", offset: 0, length: 1 },
      { type: "set_block", blockId: "b3", blockType: "heading", attrs: { level: 1 } },
    ] as const) {
      expectOk(editor.apply({ ops: [op], actor: user }));
      expect(editor.doc, op.type).toEqual(removed);
    }
  });

  it("a range that starts or ends in removed blocks deletes the text still there", () => {
    const editor = editorOn("<p>ab</p><p>cd</p><p>ef</p><p>gh</p>");
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "b1" }, { type: "remove_block", blockId: "b4" }], actor: user, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset: 1 }, head: { blockId: "b4", offset: 1 } } }));
    expectOk(editor.run("deleteSelection"));
    expect(removedIds(editor.doc)).toEqual(["b1", "b4"]);
    expect(outline(resolveAll(editor.doc, true))).toEqual([""]);
    expect(outline(resolveAll(editor.doc, false))).toEqual(["ab", "cd", "ef", "gh"]);
  });

  it("refuses to remove a block with someone else's pending change, or one another author suggested joining into", () => {
    const joined = editorOn("<p>ab</p><p>|cd</p>", agent);
    expectOk(joined.run("deleteBackward"));
    const retyped = editorOn("<p>a|b</p><p>cd</p>", agent);
    expectOk(retyped.run("setBlockType", { type: "heading", attrs: { level: 1 } }));
    for (const doc of [joined.doc, retyped.doc]) {
      const editor = createEditor({ doc, actor: user, now: () => 0 });
      expectOk(editor.run("setSuggesting", { on: true }));
      expect(codeOf(editor.apply({ ops: [{ type: "remove_block", blockId: "b1" }], actor: user }))).toBe("suggestion_unsupported");
      expect(editor.doc).toEqual(doc);
    }
  });

  it("refuses to remove a container that holds someone else's pending change, at any depth (#722)", () => {
    const text = "<bq><p>|ab</p><ul><li><p>cd</p></li><li><p>ef</p><ul><li><p>gh</p></li></ul></li></ul></bq><p>ij</p>";
    const suggest = (by: Actor, op: Operation) => {
      const editor = editorOn(text, by);
      const blockId = findText(editor.doc, "gh").id;
      expectOk(editor.apply({ ops: [{ ...op, blockId } as Operation], actor: by }));
      return { doc: editor.doc, blockId };
    };
    const retype: Operation = { type: "set_block", blockId: "", blockType: "heading", attrs: { level: 1 } };
    const removal = (doc: Doc) => {
      const editor = createEditor({ doc, actor: user, now: () => 0 });
      expectOk(editor.run("setSuggesting", { on: true }));
      return { editor, result: editor.apply({ ops: [{ type: "remove_block", blockId: doc.blocks[0]!.id }], actor: user }) };
    };

    const theirs = suggest(agent, retype);
    const refused = removal(theirs.doc);
    expect(codeOf(refused.result)).toBe("suggestion_unsupported");
    expect(refused.result.ok ? null : refused.result.error.details).toMatchObject({ blockId: theirs.blockId });
    expect(refused.editor.doc).toEqual(theirs.doc);

    // The actor's own change goes with it, and so does what someone else suggested removing: that goes either way.
    expectOk(removal(suggest(user, retype).doc).result);
    const alsoRemoved = removal(suggest(agent, { type: "remove_block", blockId: "" }).doc);
    expectOk(alsoRemoved.result);
    expect(outline(resolveAll(alsoRemoved.editor.doc, true))).toEqual(["ij"]);
  });

  it("with everything before it in its quote or item suggested for removal, Backspace moves it out as in a direct edit, never joining text outside (#722)", () => {
    for (const text of ["<p>ab</p><bq><p>cd</p><p>|ef</p></bq>", "<p>ab</p><ul><li><p>cd</p><p>|ef</p></li></ul>", "<p>ab</p><bq><bq><p>cd</p></bq><p>|ef</p></bq>"]) {
      const steps = (isSuggesting: boolean) => {
        const editor = editorOn(text, user, isSuggesting);
        const cd = findText(editor.doc, "cd").id;
        const holder = findPlace(editor.doc, cd)!.parentId!;
        expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: findBlock(editor.doc, holder)!.children!.length === 1 ? holder : cd }], actor: user }));
        expectOk(editor.run("deleteBackward"));
        return editor.doc;
      };
      const suggested = steps(true);
      expect(kinds(suggested).sort(), text).toEqual(["move", "remove", "remove"]);
      expect(render(resolveAll(suggested, true)), text).toBe(render(steps(false)));
      expect(resolveAll(suggested, false), text).toEqual(editorOn(text, user, false).doc);
    }
  });

  it("at the top, with only removed blocks before it, Backspace turns a heading into text as in a direct edit (#722)", () => {
    const steps = (isSuggesting: boolean) => {
      const editor = editorOn("<p>ab</p><h2>|cd</h2><p>ef</p>", user, isSuggesting);
      expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "b1" }], actor: user }));
      expectOk(editor.run("deleteBackward"));
      return editor.doc;
    };
    const suggested = steps(true);
    expect(render(resolveAll(suggested, true))).toBe(render(steps(false)));
    expect(resolveAll(suggested, false)).toEqual(editorOn("<p>ab</p><h2>|cd</h2><p>ef</p>").doc);
  });

  it("text joined for real into or out of a removed block is never lost with it, nor kept with it", () => {
    const suggesting = editorOn("<p>ab</p><p>cd</p><p>ef</p>");
    expectOk(suggesting.apply({ ops: [{ type: "remove_block", blockId: "b2" }], actor: user }));
    // Into it: the block's own text is struck instead.
    const into = createEditor({ doc: suggesting.doc, selection: caretAt("b3", 0), actor: agent, now: () => 0 });
    expectOk(into.run("deleteBackward"));
    expect(outline(into.doc)).toEqual(["ab", "{-1:cd}ef"]);
    expect(outline(resolveAll(into.doc, true))).toEqual(["ab", "ef"]);
    expect(outline(resolveAll(into.doc, false))).toEqual(["ab", "cdef"]);
    // Out of it: the text goes on being suggested for removal.
    const out = createEditor({ doc: suggesting.doc, selection: caretAt("b2", 0), actor: agent, now: () => 0 });
    expectOk(out.run("deleteBackward"));
    expect(outline(out.doc)).toEqual(["ab{-1:cd}", "ef"]);
    expect(outline(resolveAll(out.doc, true))).toEqual(["ab", "ef"]);
  });

  it("a join accepted while the block between is still suggested for removal passes over it", () => {
    const editor = editorOn("<p>ab</p><p>cd</p><p>ef</p>");
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "b2" }], actor: user, selectionAfter: caretAt("b3", 0) }));
    expectOk(editor.run("deleteBackward"));
    const join = findBlockSuggestions(editor.doc).find((found) => found.kind === "join")!.suggestion;
    const remove = findBlockSuggestions(editor.doc).find((found) => found.kind === "remove")!.suggestion;
    const joined = reviewOne(editor.doc, join, true);
    expect(outline(joined)).toEqual(["abef", "cd"]);
    expect(outline(reviewOne(joined, remove, true))).toEqual(["abef"]);
  });

  it("deleting a range over thousands of blocks, and accepting it, stays within the time budget", () => {
    const doc: Doc = { blocks: Array.from({ length: 5000 }, (_, i) => ({ id: `b${i}`, type: "paragraph", content: [{ text: "xy" }] })) };
    const run = () => {
      const editor = createEditor({ doc, selection: { kind: "text", anchor: { blockId: "b0", offset: 1 }, head: { blockId: "b4999", offset: 1 } }, actor: user, now: () => 0 });
      expectOk(editor.run("setSuggesting", { on: true }));
      expectOk(editor.run("deleteSelection"));
      return editor.doc;
    };
    run(); // warm-up
    const removal = timeFastest(run);
    expect(removal.ms).toBeLessThan(timeBudgetMs());
    const accept = () => resolveAll(removal.value, true);
    accept();
    const accepted = timeFastest(accept);
    expect(accepted.ms).toBeLessThan(timeBudgetMs());
    expect(outline(accepted.value)).toEqual(["xy"]);
  });

  it("a range over thousands of the actor's own splits is refused quickly, with its own error", () => {
    const blocks = [{ id: "b0", type: "paragraph", content: [{ text: "x" }] }, ...Array.from({ length: 3000 }, (_, i) => ({ id: `b${i + 1}`, type: "paragraph", content: [{ text: "y" }], suggestion: { kind: "split" as const, suggestion: "s1", author: user, from: `b${i}` } }))];
    const run = () => {
      const editor = createEditor({ doc: { blocks }, selection: { kind: "text", anchor: { blockId: "b0", offset: 0 }, head: { blockId: "b3000", offset: 1 } }, actor: user, now: () => 0 });
      expectOk(editor.run("setSuggesting", { on: true }));
      return codeOf(editor.run("deleteSelection"));
    };
    run(); // warm-up
    const { ms, value } = timeFastest(run);
    expect(value).toBe("suggestion_unsupported");
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("what suggestion mode makes of block edits", () => {
  it("Enter splits the block and marks the new one as a suggested split of it", () => {
    const editor = editorOn("<p>ab|cd</p>", agent);
    expectOk(editor.run("splitBlock"));
    expect(outline(editor.doc)).toEqual(["ab", "cd"]);
    const newId = editor.doc.blocks[1]!.id;
    expect(findBlockSuggestions(editor.doc)).toEqual([{ kind: "split", suggestion: expect.any(String), author: agent, from: "b1", blockId: newId }]);
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: newId, offset: 0 }, head: { blockId: newId, offset: 0 } });
  });

  it("Backspace at the start of a block marks it as a suggested join and moves the caret, not the text", () => {
    const editor = editorOn("<p>ab</p><p>|cd</p>");
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["ab", "cd"]);
    expect(findBlockSuggestions(editor.doc).map(({ kind, blockId }) => ({ kind, blockId }))).toEqual([{ kind: "join", blockId: "b2" }]);
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "b1", offset: 2 }, head: { blockId: "b1", offset: 2 } });
    // A second Backspace at the start of the same block changes nothing more.
    const again = editorOn("<p>ab</p><p>|cd</p>");
    expectOk(again.run("deleteBackward"));
    expect(again.apply({ ops: [{ type: "merge_block", blockId: "b2", intoBlockId: "b1" }], actor: user }).ok).toBe(true);
    expect(kinds(again.doc)).toEqual(["join"]);
  });

  it("a type change is made and remembers the type before; changing it back takes the suggestion back", () => {
    const editor = editorOn("<p>a|b</p>");
    expectOk(editor.run("setBlockType", { type: "heading", attrs: { level: 2 } }));
    expect(editor.doc.blocks[0]!.type).toBe("heading");
    expect(findBlockSuggestions(editor.doc)).toEqual([expect.objectContaining({ kind: "set", previous: { blockType: "paragraph" }, blockId: "b1" })]);
    expectOk(editor.run("setBlockType", { type: "heading", attrs: { level: 3 } }));
    expect(findBlockSuggestions(editor.doc)).toEqual([expect.objectContaining({ kind: "set", previous: { blockType: "paragraph" } })]);
    expectOk(editor.run("setBlockType", { type: "paragraph" }));
    expect(findBlockSuggestions(editor.doc)).toEqual([]);
    expect(editor.doc).toEqual(editorOn("<p>ab</p>", user, false).doc);
  });

  it("joining an own suggested split back takes it back, leaving the original", () => {
    const editor = editorOn("<p>ab|cd</p>");
    const original = editor.doc;
    expectOk(editor.run("splitBlock"));
    expectOk(editor.run("deleteBackward"));
    expect(editor.doc).toEqual(original);
    expect(suggestionIds(editor.doc)).toEqual([]);
  });

  it("text in an own suggested new block is new with it, and removing it is real", () => {
    const editor = editorOn("<p>|ab</p>");
    expectOk(editor.run("splitBlock"));
    expect(kinds(editor.doc)).toEqual(["insert"]);
    const inserted = findBlockSuggestions(editor.doc)[0]!.blockId;
    expectOk(editor.apply({ ops: [{ type: "insert_inline", blockId: inserted, offset: 0, inlines: [{ text: "xyz" }] }], actor: user }));
    expectOk(editor.apply({ ops: [{ type: "remove_inline", blockId: inserted, offset: 1, length: 1 }], actor: user }));
    expect(outline(editor.doc)).toEqual(["xz", "ab"]);
    expect(findSuggestions(editor.doc)).toEqual([]);
    // Enter inside it makes more of the same inserted suggestion.
    expectOk(editor.apply({ ops: [{ type: "split_block", blockId: inserted, offset: 1, newBlockId: "n9" }], actor: user }));
    const found = findBlockSuggestions(editor.doc);
    expect(found.map((item) => item.kind)).toEqual(["insert", "insert"]);
    expect(found[0]!.suggestion).toBe(found[1]!.suggestion);
  });

  it("all block suggestions of one command share one id", () => {
    const editor = editorOn("<p>[a</p><p>b]</p>");
    expectOk(editor.run("setBlockType", { type: "heading", attrs: { level: 1 } }));
    expect(new Set(findBlockSuggestions(editor.doc).map((found) => found.suggestion)).size).toBe(1);
    expect(findBlockSuggestions(editor.doc)).toHaveLength(2);
  });

  it("refuses to change a block that has someone else's pending change", () => {
    const editor = editorOn("<p>ab|cd</p>", agent);
    expectOk(editor.run("splitBlock"));
    const newId = editor.doc.blocks[1]!.id;
    const other = createEditor({ doc: editor.doc, selection: { kind: "text", anchor: { blockId: newId, offset: 0 }, head: { blockId: newId, offset: 0 } }, actor: user });
    expectOk(other.run("setSuggesting", { on: true }));
    const before = other.doc;
    expect(codeOf(other.run("deleteBackward"))).toBe("suggestion_unsupported");
    expect(codeOf(other.run("setBlockType", { type: "heading", attrs: { level: 1 } }))).toBe("suggestion_unsupported");
    expect(other.doc).toBe(before);
  });

  it("refuses an inserted block that brings block suggestions of its own", () => {
    const editor = editorOn("<p>a</p>");
    const forged: BlockSuggestion = { kind: "insert", suggestion: "s1", author: agent };
    const result = editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "n1", type: "paragraph", content: [], suggestion: forged } }], actor: user });
    expect(codeOf(result)).toBe("suggestion_unsupported");
  });

  it("refuses joining blocks that are not next to each other", () => {
    const editor = editorOn("<p>a</p><p>b</p><p>c</p>");
    expect(codeOf(editor.apply({ ops: [{ type: "merge_block", blockId: "b3", intoBlockId: "b1" }], actor: user }))).toBe("suggestion_unsupported");
  });
});

describe("accepting and rejecting block suggestions", () => {
  it("resolves one suggestion and leaves the others", () => {
    const editor = editorOn("<p>ab|cd</p><p>ef</p>");
    expectOk(editor.run("splitBlock"));
    const split = findBlockSuggestions(editor.doc)[0]!.suggestion;
    const last = editor.doc.blocks[2]!.id;
    expectOk(editor.apply({ ops: [{ type: "set_block", blockId: last, blockType: "heading", attrs: { level: 1 } }], actor: user }));
    const review = createEditor({ doc: editor.doc, actor: reviewer });
    expectOk(review.run("rejectSuggestion", { suggestion: split }));
    expect(outline(review.doc)).toEqual(["abcd", "ef"]);
    expect(kinds(review.doc)).toEqual(["set"]);
    expect(review.doc.blocks[1]!.type).toBe("heading");
  });

  it("text and block parts of one suggestion id resolve together; unknown ids fail", () => {
    const editor = editorOn("<p>ab|</p>");
    expectOk(editor.run("splitBlock"));
    const review = createEditor({ doc: editor.doc, actor: reviewer });
    expect(codeOf(review.run("acceptSuggestion", { suggestion: "nope" }))).toBe("suggestion_not_found");
    expectOk(review.run("acceptSuggestion", { suggestion: findBlockSuggestions(editor.doc)[0]!.suggestion }));
    expect(findBlockSuggestions(review.doc)).toEqual([]);
    expect(outline(review.doc)).toEqual(["ab", ""]);
  });

  it("accept and reject are one undo step each", () => {
    const editor = editorOn("<p>ab</p><p>|cd</p>");
    expectOk(editor.run("deleteBackward"));
    const suggested = editor.doc;
    const review = createEditor({ doc: suggested, actor: reviewer });
    expectOk(review.run("acceptSuggestions", { suggestions: suggestionIds(suggested) }));
    expect(outline(review.doc)).toEqual(["abcd"]);
    expectOk(review.run("undo"));
    expect(review.doc).toEqual(suggested);
  });

  it("undo takes back a suggested Enter, and redo puts it back with its marker", () => {
    const editor = editorOn("<p>ab|cd</p>");
    const original = editor.doc;
    expectOk(editor.run("splitBlock"));
    const suggested = editor.doc;
    expectOk(editor.run("undo"));
    expect(editor.doc).toEqual(original);
    expectOk(editor.run("redo"));
    expect(editor.doc).toEqual(suggested);
  });

  it("splitting a block again, before an earlier split of it, still rejects back to the original order", () => {
    const editor = editorOn("<p>abcd</p>");
    const original = editor.doc;
    expectOk(editor.apply({ ops: [{ type: "split_block", blockId: "b1", offset: 3, newBlockId: "n1" }], actor: user }));
    expectOk(editor.apply({ ops: [{ type: "split_block", blockId: "b1", offset: 1, newBlockId: "n2" }], actor: user }));
    expect(outline(editor.doc)).toEqual(["a", "bc", "d"]);
    expect(findBlockSuggestions(editor.doc).map(({ blockId, from }) => ({ blockId, from }))).toEqual([{ blockId: "n2", from: "b1" }, { blockId: "n1", from: "n2" }]);
    expect(resolveAll(editor.doc, false)).toEqual(original);
  });

  it("a split whose origin is gone only loses its marker on reject", () => {
    const editor = editorOn("<p>ab|cd</p><p>ef</p>");
    expectOk(editor.run("splitBlock"));
    expectOk(editor.run("setSuggesting", { on: false }));
    expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "b1" }], actor: user }));
    const rejected = resolveAll(editor.doc, false);
    expect(outline(rejected)).toEqual(["cd", "ef"]);
    expect(findBlockSuggestions(rejected)).toEqual([]);
  });

  it("an accepted join drops formatting the block it joins doesn't allow, as a direct join does", () => {
    const editor = editorOn("<pre>ab</pre><p>|c<b>d</b></p>");
    expectOk(editor.run("deleteBackward"));
    const accepted = resolveAll(editor.doc, true);
    expect(render(accepted)).toBe("<pre>abcd</pre>");
  });
});

const caretAt = (blockId: string, offset: number) => ({ kind: "text" as const, anchor: { blockId, offset }, head: { blockId, offset } });

/** `<p>ab</p>` with a heading "new" suggested before it by the agent. */
function withSuggestedLine(): Doc {
  const editor = editorOn("<p>|ab</p>", agent);
  expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "heading", attrs: { level: 1 }, content: [{ text: "new" }] } }], actor: agent }));
  expect(kinds(editor.doc)).toEqual(["insert"]);
  return editor.doc;
}

function reviewOne(doc: Doc, suggestion: string, accept: boolean): Doc {
  const review = createEditor({ doc, actor: reviewer });
  expectOk(review.run(accept ? "acceptSuggestion" : "rejectSuggestion", { suggestion }));
  expect(validateDoc(review.doc, review.schema).ok).toBe(true);
  return review.doc;
}

describe("resolving block suggestions one at a time", () => {
  it("a merge made by a reject re-points the splits made off the merged block", () => {
    const editor = editorOn("<p>abcd</p>");
    const original = editor.doc;
    expectOk(editor.apply({ ops: [{ type: "split_block", blockId: "b1", offset: 3, newBlockId: "n1" }], actor: user }));
    expectOk(editor.apply({ ops: [{ type: "split_block", blockId: "b1", offset: 1, newBlockId: "n2" }], actor: user }));
    const byBlock = new Map(findBlockSuggestions(editor.doc).map((found) => [found.blockId, found.suggestion]));
    const afterFirst = reviewOne(editor.doc, byBlock.get("n2")!, false);
    expect(findBlockSuggestions(afterFirst).map(({ blockId, from }) => ({ blockId, from }))).toEqual([{ blockId: "n1", from: "b1" }]);
    expect(reviewOne(afterFirst, byBlock.get("n1")!, false)).toEqual(original);
  });

  it("a merge made by an accepted join re-points the splits made off the joined block", () => {
    const editor = editorOn("<p>ab</p><p>|cd</p>");
    expectOk(editor.run("deleteBackward"));
    const join = findBlockSuggestions(editor.doc)[0]!.suggestion;
    expectOk(editor.apply({ ops: [{ type: "split_block", blockId: "b2", offset: 1, newBlockId: "n1" }], actor: user }));
    const split = findBlockSuggestions(editor.doc).find((found) => found.kind === "split")!.suggestion;
    const joined = reviewOne(editor.doc, join, true);
    expect(outline(joined)).toEqual(["abc", "d"]);
    expect(render(reviewOne(joined, split, false))).toBe("<p>abcd</p>");
  });

  it("a direct join re-points the splits made off the joined block", () => {
    const editor = editorOn("<p>ab</p><p>c|d</p>");
    expectOk(editor.run("splitBlock"));
    const direct = createEditor({ doc: editor.doc, selection: caretAt("b2", 0), actor: user, now: () => 0 });
    expectOk(direct.run("deleteBackward"));
    expect(outline(direct.doc)).toEqual(["abc", "d"]);
    expect(findBlockSuggestions(direct.doc).map(({ from }) => from)).toEqual(["b1"]);
    expect(render(resolveAll(direct.doc, false))).toBe("<p>abcd</p>");
  });

  it("a type change rejected after formatting its old type can't hold drops that formatting", () => {
    const editor = editorOn("<pre>a|b</pre>");
    expectOk(editor.run("setBlockType", { type: "paragraph" }));
    expectOk(editor.apply({ ops: [{ type: "add_mark", blockId: "b1", from: 0, to: 2, mark: { type: "bold" } }], actor: user }));
    expect(render(resolveAll(editor.doc, false))).toBe("<pre>ab</pre>");
  });
});

describe("text joined into a suggested new block is never removed with it", () => {
  for (const [name, before] of [
    ["the first item", "<tl><ti checked=true><p>|ab</p></ti></tl>"],
    ["an item between others", "<tl><ti><p>ef</p></ti><ti checked=true><p>|ab</p></ti><ti checked=true><p>gh</p></ti></tl>"],
    ["a nested item", "<tl><ti><p>ef</p><tl><ti checked=true><p>|ab</p></ti></tl></ti></tl>"],
    ["an item with a nested list", "<tl><ti><p>ef</p></ti><ti checked=true><p>|ab</p><tl><ti><p>cd</p></ti></tl></ti></tl>"],
  ] as const) {
    for (const isSuggesting of [true, false]) {
      it(`Backspace after Enter at the start of ${name}, ticked, gives the list and the tick back (${isSuggesting ? "suggesting" : "directly"}) (#850)`, () => {
        const editor = editorOn(before);
        expectOk(editor.run("setSuggesting", { on: isSuggesting }));
        const original = editor.doc;
        expectOk(editor.run("splitBlock"));
        expect(render(resolveAll(editor.doc, false))).toBe(render(isSuggesting ? original : editor.doc));
        const empty = editor.doc;
        expectOk(editor.run("deleteBackward"));
        expect(render(editor.doc)).toBe(render(original));
        expect(editor.selection).toMatchObject({ head: { offset: 0 } });
        // Delete in the empty item above does the same.
        const line = [...textBlocks(empty)].find((block) => contentLength(block.content!) === 0)!.id;
        const above = createEditor({ doc: empty, selection: caretAt(line, 0), actor: user, now: () => 0 });
        expectOk(above.run("setSuggesting", { on: isSuggesting }));
        expectOk(above.run("deleteForward"));
        expect(render(above.doc)).toBe(render(original));
      });
    }
  }

  it("Enter at the start of an item someone else suggested to tick still splits it, and rejecting all gives it back (#850)", () => {
    const editor = editorOn("<tl><ti><p>|ab</p></ti></tl>");
    const original = editor.doc;
    expectOk(editor.run("toggleChecked"));
    const other = createEditor({ doc: editor.doc, selection: editor.selection, actor: { kind: "user", id: "other" }, now: () => 0 });
    expectOk(other.run("setSuggesting", { on: true }));
    expectOk(other.run("splitBlock"));
    expect(render(resolveAll(other.doc, true))).toBe("<tl><ti checked=true><p></p></ti><ti><p>ab</p></ti></tl>");
    expect(resolveAll(other.doc, false)).toEqual(original);
  });

  it("Backspace after the actor's own suggested empty line takes the line back", () => {
    const editor = editorOn("<p>|ab</p>");
    const original = editor.doc;
    expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [] } }], actor: user }));
    expect(kinds(editor.doc)).toEqual(["insert"]);
    const again = createEditor({ doc: editor.doc, selection: caretAt("b1", 0), actor: user, now: () => 0 });
    expectOk(again.run("setSuggesting", { on: true }));
    expectOk(again.run("deleteBackward"));
    expect(again.doc).toEqual(original);
    expect(again.selection).toEqual(caretAt("b1", 0));
  });

  it("an accepted join into someone else's suggested line keeps the joined text when the line is rejected", () => {
    const doc = withSuggestedLine();
    const insert = findBlockSuggestions(doc)[0]!.suggestion;
    const editor = createEditor({ doc, selection: caretAt("b1", 0), actor: user, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("deleteBackward"));
    const join = findBlockSuggestions(editor.doc).find((found) => found.kind === "join")!.suggestion;
    const joined = reviewOne(editor.doc, join, true);
    expect(render(reviewOne(joined, insert, false))).toBe("<p>ab</p>");
    expect(render(reviewOne(joined, insert, true))).toBe("<h1>newab</h1>");
  });

  it("a direct Backspace into a suggested line keeps the joined text when the line is rejected", () => {
    const doc = withSuggestedLine();
    const editor = createEditor({ doc, selection: caretAt("b1", 0), actor: user, now: () => 0 });
    expectOk(editor.run("deleteBackward"));
    // The line's own text is now marked as the suggested insertion; the joined text isn't.
    expect(outline(editor.doc)).toEqual(["{+1:new}ab"]);
    expect(render(resolveAll(editor.doc, false))).toBe("<p>ab</p>");
    expect(render(resolveAll(editor.doc, true))).toBe("<h1>newab</h1>");
  });

  it("a join into a block inside a suggested new container is refused, directly and as a suggestion", () => {
    const editor = editorOn("<p>|ab</p>", agent);
    const quote = { id: "q", type: "blockquote", children: [{ id: "q1", type: "paragraph", content: [{ text: "q" }] }] };
    expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: quote }], actor: agent }));
    const direct = createEditor({ doc: editor.doc, selection: caretAt("b1", 0), actor: user, now: () => 0 });
    expect(codeOf(direct.run("deleteBackward"))).toBe("command_not_applicable");
    const suggesting = createEditor({ doc: editor.doc, selection: caretAt("b1", 0), actor: user, now: () => 0 });
    expectOk(suggesting.run("setSuggesting", { on: true }));
    expect(codeOf(suggesting.run("deleteBackward"))).toBe("suggestion_unsupported");
  });

  it("Enter inside someone else's suggested new line is part of that new line: rejecting it removes all of it", () => {
    const doc = withSuggestedLine();
    const insert = findBlockSuggestions(doc)[0]!.suggestion;
    const editor = createEditor({ doc, selection: caretAt("x", 2), actor: user, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("splitBlock"));
    expect(outline(editor.doc)).toEqual(["ne", "w", "ab"]);
    expect(findBlockSuggestions(editor.doc).map(({ kind, suggestion }) => ({ kind, suggestion }))).toEqual([
      { kind: "insert", suggestion: insert },
      { kind: "insert", suggestion: insert },
    ]);
    expect(render(reviewOne(editor.doc, insert, false))).toBe("<p>ab</p>");
    const accepted = reviewOne(editor.doc, insert, true);
    expect(outline(accepted)).toEqual(["ne", "w", "ab"]);
    expect(findBlockSuggestions(accepted)).toEqual([]);
  });

  it("deleting a range that starts inside a suggested new container moves nothing original, so it goes ahead", () => {
    const editor = editorOn("<p>|ab</p>", agent);
    const quote = { id: "q", type: "blockquote", children: [{ id: "q1", type: "paragraph", content: [{ text: "q" }] }] };
    expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: quote }], actor: agent }));
    const range = { kind: "text" as const, anchor: { blockId: "q1", offset: 0 }, head: { blockId: "b1", offset: 2 } };
    for (const [command, args] of [["deleteSelection", undefined], ["insertText", { text: "z" }]] as const) {
      const direct = createEditor({ doc: editor.doc, selection: range, actor: user, now: () => 0 });
      expectOk(direct.run(command, args));
      // What is typed directly is no part of the suggested quote, so it stays when that is rejected.
      expect(kinds(direct.doc)).toEqual(["insert"]);
      expect(validateDoc(direct.doc, direct.schema).ok).toBe(true);
      expect([...textBlocks(resolveAll(direct.doc, false))].map((block) => contentText(block.content!)).join("")).toBe(command === "insertText" ? "z" : "");
    }
  });

  it("in suggestion mode, an op can't set or clear a block suggestion itself", () => {
    const editor = editorOn("<p>ab|cd</p>", agent);
    expectOk(editor.run("splitBlock"));
    const split = editor.doc.blocks[1]!.id;
    const other = createEditor({ doc: editor.doc, actor: user, now: () => 0 });
    expectOk(other.run("setSuggesting", { on: true }));
    expect(codeOf(other.apply({ ops: [{ type: "set_block", blockId: split, suggestion: null }], actor: user }))).toBe("suggestion_unsupported");
    const forged: BlockSuggestion = { kind: "set", suggestion: "s1", author: agent, previous: { blockType: "heading", attrs: { level: 1 } } };
    expect(codeOf(other.apply({ ops: [{ type: "set_block", blockId: "b1", suggestion: forged }], actor: user }))).toBe("suggestion_unsupported");
    expect(other.doc).toEqual(editor.doc);
  });
});

describe("the block suggestion field", () => {
  const author = { kind: "user", id: "u" };
  it("isBlockSuggestion accepts the five kinds with exactly their fields", () => {
    expect(isBlockSuggestion({ kind: "insert", suggestion: "s", author })).toBe(true);
    expect(isBlockSuggestion({ kind: "join", suggestion: "s", author })).toBe(true);
    expect(isBlockSuggestion({ kind: "remove", suggestion: "s", author })).toBe(true);
    expect(isBlockSuggestion({ kind: "insert", suggestion: "s", author, holdsKept: true })).toBe(true);
    expect(isBlockSuggestion({ kind: "split", suggestion: "s", author, from: "b1" })).toBe(true);
    expect(isBlockSuggestion({ kind: "set", suggestion: "s", author, previous: { blockType: "heading", attrs: { level: 1 } } })).toBe(true);
    for (const bad of [
      null,
      "insert",
      { kind: "insert", suggestion: "bad id", author },
      { kind: "insert", suggestion: "s", author: { kind: "robot", id: "x" } },
      { kind: "insert", suggestion: "s", author, extra: undefined },
      { kind: "insert", suggestion: "s", author, extra: new Date(0) },
      { kind: "insert", suggestion: "s", author, extra: Array.from({ length: 10_001 }, () => 0) },
      { kind: "split", suggestion: "s", author },
      { kind: "split", suggestion: "s", author, from: "$root" },
      { kind: "join", suggestion: "s", author, from: "b1" },
      { kind: "move", suggestion: "s", author },
      { kind: "insert", suggestion: "s", author, holdsKept: false },
      { kind: "move", suggestion: "s", author, from: "b1", holdsKept: true },
      { kind: "remove", suggestion: "s", author, from: "b1" },
      { kind: "remove", suggestion: "s", author, previous: { blockType: "p" } },
      { kind: "set", suggestion: "s", author },
      { kind: "set", suggestion: "s", author, previous: { blockType: "" } },
      { kind: "set", suggestion: "s", author, previous: { blockType: "p", attrs: [] } },
      { kind: "set", suggestion: "s", author, previous: { blockType: "p", other: 1 } },
      { kind: "insert", suggestion: "s", author, previous: { blockType: "p" } },
      { kind: "insert", suggestion: "s", author, ["__proto__"]: { kind: "x" } },
    ]) {
      expect(isBlockSuggestion(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("a document or operation with an invalid suggestion is a schema violation", () => {
    const doc = { blocks: [{ id: "b1", type: "paragraph", content: [], suggestion: { kind: "join", suggestion: "s" } }] } as unknown as Doc;
    expect(validateDoc(doc, defaultSchema).ok).toBe(false);
    expect(() => createState({ doc })).toThrow();
    const state = createState({ doc: { blocks: [{ id: "b1", type: "paragraph", content: [] }] } });
    const editor = createEditor({ doc: state.doc, actor: user });
    expect(codeOf(editor.apply({ ops: [{ type: "set_block", blockId: "b1", suggestion: { kind: "split" } as unknown as BlockSuggestion }], actor: user }))).toBe("schema_violation");
    expect(codeOf(editor.apply({ ops: [{ type: "set_block", blockId: "b1", suggestion: "join" as unknown as BlockSuggestion }], actor: user }))).toBe("invalid_operation");
  });

  it("is kept by load, carried by a merge's undo, and covered by the block hash", () => {
    const suggestion: BlockSuggestion = { kind: "join", suggestion: "s1", author: user };
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [{ text: "a" }] }, { id: "b2", type: "paragraph", content: [{ text: "b" }], suggestion }] };
    const state = createState({ doc });
    expect(state.doc.blocks[1]!.suggestion).toEqual(suggestion);
    const { suggestion: _gone, ...plain } = doc.blocks[1]!;
    expect(blockHash(doc.blocks[1]!)).not.toBe(blockHash(plain));
    const merged = applyOperation(state.doc, { type: "merge_block", blockId: "b2", intoBlockId: "b1" }, state.schema);
    if (!merged.ok) throw new Error(merged.error.message);
    const inverse = invertOperation(merged.value.operation);
    if (!inverse.ok) throw new Error(inverse.error.message);
    let restored = merged.value.doc;
    for (const op of inverse.value) {
      const step = applyOperation(restored, op, state.schema);
      if (!step.ok) throw new Error(step.error.message);
      restored = step.value.doc;
    }
    expect(restored).toEqual(state.doc);
  });

  it("set_block leaves it alone unless it names it, and its inverse puts it back", () => {
    const suggestion: BlockSuggestion = { kind: "insert", suggestion: "s1", author: user };
    const state = createState({ doc: { blocks: [{ id: "b1", type: "paragraph", content: [], suggestion }] } });
    const retyped = applyOperation(state.doc, { type: "set_block", blockId: "b1", blockType: "heading", attrs: { level: 1 } }, state.schema);
    if (!retyped.ok) throw new Error(retyped.error.message);
    expect(retyped.value.doc.blocks[0]!.suggestion).toEqual(suggestion);
    const cleared = applyOperation(state.doc, { type: "set_block", blockId: "b1", suggestion: null }, state.schema);
    if (!cleared.ok) throw new Error(cleared.error.message);
    expect(cleared.value.doc.blocks[0]!.suggestion).toBeUndefined();
    const inverse = invertOperation(cleared.value.operation);
    if (!inverse.ok) throw new Error(inverse.error.message);
    const back = applyOperation(cleared.value.doc, inverse.value[0]!, state.schema);
    if (!back.ok) throw new Error(back.error.message);
    expect(back.value.doc).toEqual(state.doc);
  });

  it("split_block never copies it to the new block", () => {
    const suggestion: BlockSuggestion = { kind: "join", suggestion: "s1", author: user };
    const state = createState({ doc: { blocks: [{ id: "b0", type: "paragraph", content: [] }, { id: "b1", type: "paragraph", content: [{ text: "ab" }], suggestion }] } });
    const split = applyOperation(state.doc, { type: "split_block", blockId: "b1", offset: 1, newBlockId: "n1" }, state.schema);
    if (!split.ok) throw new Error(split.error.message);
    expect(split.value.doc.blocks.map((block) => block.suggestion)).toEqual([undefined, suggestion, undefined]);
  });
});

describe("a suggestion kind from a newer client (#722)", () => {
  const newer = { kind: "glow", suggestion: "s-new", author: agent, where: { parent: null, after: "b1" } } as unknown as BlockSuggestion;
  const docWithIt = (suggestion: unknown = newer): Doc => ({
    blocks: [
      { id: "b1", type: "paragraph", content: [{ text: "ab" }] },
      { id: "b2", type: "paragraph", content: [{ text: "cd" }], suggestion: suggestion as BlockSuggestion },
      { id: "b3", type: "paragraph", content: [{ text: "ef" }], suggestion: { kind: "remove", suggestion: "s1", author: agent } },
    ],
  });
  const suggestionOn = (doc: Doc, id: string) => doc.blocks.find((block) => block.id === id)?.suggestion;

  it("loads, counts as none, and is listed as unknown content", () => {
    const editor = createEditor({ doc: docWithIt(), actor: user });
    expect(editor.doc).toEqual(docWithIt());
    expect(findBlockSuggestions(editor.doc).map((found) => found.blockId)).toEqual(["b3"]);
    expect(findUnknownContent(editor.doc, editor.schema)).toEqual([{ kind: "suggestion", name: "glow", blockId: "b2" }]);
    const read = readDoc(editor.doc);
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.blocks.map((block) => block.suggestion?.kind)).toEqual([undefined, undefined, "remove"]);
  });

  it("is still there after typing, a type change, a split, accept all, reject all and undo", () => {
    for (const review of ["acceptSuggestions", "rejectSuggestions"]) {
      const editor = createEditor({ doc: docWithIt(), actor: user, now: () => 0, selection: caretAt("b2", 1) });
      expectOk(editor.run("insertText", { text: "X" }));
      expectOk(editor.run("setBlockType", { type: "heading", attrs: { level: 1 } }));
      expectOk(editor.run("splitBlock"));
      expectOk(editor.run(review, { suggestions: ["s1"] }));
      expect(suggestionOn(editor.doc, "b2")).toEqual(newer);
      expect(codeOf(editor.run(review, { suggestions: ["s-new"] }))).toBe("suggestion_not_found");
      while (editor.can("undo")) expectOk(editor.run("undo"));
      expect(editor.doc).toEqual(docWithIt());
    }
  });

  it("is not replaced by a new suggestion: a change, a join or a removal of its block, or of a quote around it, is refused with what to do", () => {
    const inQuote: Doc = { blocks: [docWithIt().blocks[0]!, { id: "q", type: "blockquote", children: [docWithIt().blocks[1]!] }] };
    const cases: readonly [Doc, Operation][] = [
      [docWithIt(), { type: "set_block", blockId: "b2", blockType: "heading", attrs: { level: 1 } }],
      [docWithIt(), { type: "merge_block", blockId: "b2", intoBlockId: "b1" }],
      [docWithIt(), { type: "remove_block", blockId: "b2" }],
      [inQuote, { type: "remove_block", blockId: "q" }],
    ];
    for (const [doc, op] of cases) {
      const editor = createEditor({ doc, actor: user });
      expectOk(editor.run("setSuggesting", { on: true }));
      const result = editor.apply({ ops: [op], actor: user });
      expect(result.ok ? null : result.error, op.type).toMatchObject({ code: "suggestion_unsupported", message: expect.stringContaining("a suggestion this version can't read"), details: { blockId: "b2" } });
      expect(editor.doc).toEqual(doc);
    }
  });

  it("doesn't stop typing on its block while suggesting, nor any direct edit, which keeps it", () => {
    const suggesting = createEditor({ doc: docWithIt(), actor: user, selection: caretAt("b2", 1) });
    expectOk(suggesting.run("setSuggesting", { on: true }));
    expectOk(suggesting.run("insertText", { text: "X" }));
    expectOk(suggesting.run("splitBlock"));
    expect(suggestionOn(suggesting.doc, "b2")).toEqual(newer);
    const direct = createEditor({ doc: docWithIt(), actor: user });
    expectOk(direct.apply({ ops: [{ type: "set_block", blockId: "b2", blockType: "heading", attrs: { level: 1 } }], actor: user }));
    expect(suggestionOn(direct.doc, "b2")).toEqual(newer);
    expectOk(direct.apply({ ops: [{ type: "remove_block", blockId: "b2" }], actor: user }));
    expect(suggestionOn(direct.doc, "b2")).toBeUndefined();
  });

  it("a local edit can't add one the document doesn't have; a remote one can", () => {
    const plain: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [{ text: "ab" }] }] };
    const block: Block = { id: "n1", type: "paragraph", content: [], suggestion: newer };
    for (const op of [{ type: "set_block", blockId: "b1", suggestion: newer }, { type: "insert_block", parentId: null, index: 0, block }] as const) {
      const editor = createEditor({ doc: plain, actor: user });
      expect(codeOf(editor.apply({ ops: [op], actor: user })), op.type).toBe("schema_violation");
      const applied = applyOperation(editor.doc, op, editor.schema);
      expect(applied.ok).toBe(true);
    }
  });

  it("must still be an object with a kind, within the limits on size and nesting", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100; i++) deep = [deep];
    for (const bad of [{ kind: "" }, { kind: 7 }, { suggestion: "s1" }, { kind: "k".repeat(300) }, { kind: "glow", deep }, { kind: "glow", wide: Array.from({ length: 10_001 }, () => 0) }, { kind: "glow", at: new Date(0) }]) {
      expect(isUnknownBlockSuggestion(bad)).toBe(false);
      const result = validateDoc(docWithIt(bad), defaultSchema);
      expect(result.ok, Object.keys(bad).join()).toBe(false);
    }
    // A known kind with a field it doesn't take is not a newer kind.
    expect(isUnknownBlockSuggestion({ kind: "remove", suggestion: "s1", author: agent, extra: 1 })).toBe(false);
  });
});

describe("a block changed since it was suggested for removal (#722)", () => {
  /** The document with these blocks suggested for removal by `agent`. */
  function marked(doc: Doc, ...ids: string[]): Doc {
    const editor = createEditor({ doc, actor: agent, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.apply({ ops: ids.map((blockId) => ({ type: "remove_block", blockId })), actor: agent }));
    return editor.doc;
  }
  /** The document after a direct edit by someone else. */
  function edited(doc: Doc, ...ops: Operation[]): Doc {
    const editor = createEditor({ doc, actor: user, now: () => 0 });
    expectOk(editor.apply({ ops, actor: user }));
    return editor.doc;
  }
  const changed = (doc: Doc, id: string) => hasChangedSinceMarked(findBlock(doc, id)!, defaultSchema);
  const nested: Doc = {
    blocks: [
      { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "t", type: "paragraph", content: [{ text: "deep text" }] }] }] },
      { id: "e", type: "paragraph", content: [] },
      { id: "z", type: "paragraph", content: [{ text: "end" }] },
    ],
  };

  it("counts text, formatting, a type and blocks, at any depth, and not once they are back", () => {
    const doc = marked(nested, "l");
    expect(changed(doc, "l")).toBe(false);
    for (const op of [
      { type: "insert_inline", blockId: "t", offset: 4, inlines: [{ text: "er" }] },
      { type: "remove_inline", blockId: "t", offset: 0, length: 1 },
      { type: "add_mark", blockId: "t", from: 0, to: 4, mark: { type: "bold" } },
      { type: "set_block", blockId: "t", blockType: "heading", attrs: { level: 1 } },
      { type: "split_block", blockId: "t", offset: 4, newBlockId: "u" },
      { type: "insert_block", parentId: "i", index: 1, block: { id: "n", type: "paragraph", content: [] } },
      { type: "move_block", blockId: "z", parentId: "i", index: 0 },
    ] satisfies Operation[]) {
      const editor = createEditor({ doc, actor: user, now: () => 0 });
      expectOk(editor.apply({ ops: [op], actor: user }));
      expect(changed(editor.doc, "l"), op.type).toBe(true);
      expectOk(editor.run("undo"));
      expect(changed(editor.doc, "l"), `${op.type} undone`).toBe(false);
    }
    expect(changed(edited(doc, { type: "insert_inline", blockId: "z", offset: 0, inlines: [{ text: "x" }] }), "l")).toBe(false);
  });

  it("does not count a comment or another suggestion on it", () => {
    const doc = marked(nested, "l");
    const mark = (type: string, attrs: Record<string, string | { kind: string; id: string }>): Operation => ({ type: "add_mark", blockId: "t", from: 2, to: 5, mark: { type, attrs } });
    expect(changed(edited(doc, mark("comment", { thread: "th1" })), "l")).toBe(false);
    expect(changed(edited(doc, mark("deletion", { suggestion: "s9", author: { kind: "user", id: "u9" } })), "l")).toBe(false);
    expect(changed(edited(doc, { type: "set_block", blockId: "t", suggestion: { kind: "remove", suggestion: "s9", author: reviewer } }), "l")).toBe(false);
  });

  it("compares with the block as the whole edit left it", () => {
    const editor = createEditor({ doc: nested, actor: agent, now: () => 0 });
    expectOk(editor.run("setSuggesting", { on: true }));
    // Removing a block whose type or place is a pending change of the same author takes that change back first.
    expectOk(editor.apply({ ops: [{ type: "set_block", blockId: "t", blockType: "heading", attrs: { level: 1 } }, { type: "remove_block", blockId: "t" }], actor: agent }));
    expect(findBlock(editor.doc, "t")).toMatchObject({ type: "paragraph", suggestion: { kind: "remove" } });
    expect(changed(editor.doc, "t")).toBe(false);
    // A quote around the list, a line moved out of the list into it, and the quote removed: the line is back in the list, which is marked before it.
    const doc: Doc = { blocks: [{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "t", type: "paragraph", content: [{ text: "a" }] }, { id: "u", type: "paragraph", content: [{ text: "b" }] }] }] }, { id: "z", type: "paragraph", content: [{ text: "end" }] }] };
    const wrapping = createEditor({ doc, actor: agent, now: () => 0 });
    expectOk(wrapping.run("setSuggesting", { on: true }));
    const ops: Operation[] = [{ type: "insert_block", parentId: null, index: 0, block: { id: "q", type: "blockquote", children: [{ id: "n", type: "paragraph", content: [] }] } }, { type: "move_block", blockId: "l", parentId: "q", index: 1 }, { type: "move_block", blockId: "u", parentId: "q", index: 2 }];
    expectOk(wrapping.apply({ ops, actor: agent }));
    expectOk(wrapping.apply({ ops: [{ type: "remove_block", blockId: "q" }], actor: agent }));
    expect(findPlace(wrapping.doc, "u")).toEqual({ parentId: "i", index: 1 });
    expect(removedIds(wrapping.doc)).toContain("l");
    expect(removedIds(wrapping.doc).filter((id) => changed(wrapping.doc, id))).toEqual([]);
  });

  it("text the author takes back into a line they suggested removing goes with it, unless someone wrote there", () => {
    const suggest = (doc: Doc, ...ops: Operation[]): Doc => {
      const editor = createEditor({ doc, actor: agent, now: () => 0 });
      expectOk(editor.run("setSuggesting", { on: true }));
      expectOk(editor.apply({ ops, actor: agent }));
      return editor.doc;
    };
    // Enter at the start of "end", then both halves are suggested for removal, each in its own edit.
    const split = suggest(suggest(nested, { type: "split_block", blockId: "z", offset: 0, newBlockId: "half" }), { type: "remove_block", blockId: "z" });
    const acceptRemoval = (doc: Doc): Doc => {
      const editor = createEditor({ doc, actor: reviewer });
      expectOk(editor.run("acceptSuggestion", { suggestion: findBlock(doc, "z")!.suggestion!.suggestion }));
      return editor.doc;
    };
    const both = suggest(split, { type: "remove_block", blockId: "half" });
    expect(contentText(findBlock(both, "z")!.content!)).toBe("end");
    expect([changed(both, "z"), wasEmptyWhenMarked(findBlock(both, "z")!)]).toEqual([false, false]);
    expect(findBlock(acceptRemoval(both), "z")).toBeUndefined();
    const written = suggest(edited(split, { type: "insert_inline", blockId: "z", offset: 0, inlines: [{ text: "Bo" }] }), { type: "remove_block", blockId: "half" });
    expect(wasEmptyWhenMarked(findBlock(written, "z")!)).toBe(true);
    expect(contentText(findBlock(acceptRemoval(written), "z")!.content!)).toBe("Boend");
  });

  describe("attrs with their default value (#857)", () => {
    const link = (attrs: Attrs) => [{ type: "link", attrs: { href: "https://example.com/", ...attrs } }];
    /** A quote with default attrs on a block in it, on the block in that, on marks and on an atom; `isWritten` says whether they are written out. */
    const quote = (isWritten: boolean): Block => {
      const attrs = (written: Attrs) => (isWritten ? { attrs: written } : {});
      const title: Attrs = isWritten ? { title: null } : {};
      return {
        id: "q",
        type: "blockquote",
        children: [
          { id: "h", type: "heading", ...attrs({ level: 1 }), content: [{ text: "Title " }, { text: "linked", marks: link(title) }, { text: " lit", marks: [{ type: "highlight", ...attrs({ color: null }) }] }] },
          { id: "l", type: "ordered_list", ...attrs({ start: 1 }), children: [{ id: "i", type: "list_item", children: [{ id: "t", type: "paragraph", content: [{ type: "mention", attrs: { id: "bo", ...(isWritten ? { label: null } : {}) } }] }] }] },
        ],
      };
    };
    const end: Block = { id: "z", type: "paragraph", content: [{ text: "end" }] };
    /** The suggested blocks with `block` in place of the one of its id, as a reader that writes attrs otherwise gives them. */
    const reread = (doc: Doc, block: Block): Doc => ({ blocks: doc.blocks.map((old) => (old.id === block.id ? { ...block, suggestion: old.suggestion! } : old)) });

    it("count like none, on blocks at any depth, atoms and marks", () => {
      for (const isWritten of [true, false]) {
        const read = reread(marked({ blocks: [quote(isWritten), end] }, "q"), quote(!isWritten));
        expect(changed(read, "q"), `marked ${isWritten ? "with" : "without"} them`).toBe(false);
        // Any other value still counts.
        expect(changed(edited(read, { type: "set_block", blockId: "h", attrs: { level: 2 } }), "q")).toBe(true);
        expect(changed(edited(read, { type: "set_block", blockId: "l", attrs: { start: 3 } }), "q")).toBe(true);
      }
    });

    it("don't keep apart text that only differs in them", () => {
      const line = (...content: Inline[]): Block => ({ id: "p", type: "paragraph", content });
      const doc = marked({ blocks: [line({ text: "one ", marks: link({ title: null }) }, { text: "link", marks: link({}) }), end] }, "p");
      expect(changed(reread(doc, line({ text: "one link", marks: link({}) })), "p")).toBe(false);
    });

    it("are read from the schema given, whose own names are the only ones that count", () => {
      const poll = (attrs?: Attrs): Block => ({ id: "x", type: "poll", ...(attrs ? { attrs } : {}) });
      const schemaOf = (votes: number) => createSchema({ ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, poll: { kind: "atom", attrs: { votes: { default: { most: votes, least: 0 } } } } }, topLevel: [...defaultSchemaSpec.topLevel, "poll"] });
      const schema = schemaOf(3);
      const editor = createEditor({ schema, doc: { blocks: [poll({ votes: { least: 0, most: 3 } }), end] }, actor: agent });
      expectOk(editor.run("setSuggesting", { on: true }));
      expectOk(editor.apply({ ops: [{ type: "remove_block", blockId: "x" }], actor: agent }));
      const block = findBlock(reread(editor.doc, poll()), "x")!;
      expect(hasChangedSinceMarked(block, schema)).toBe(false);
      const three = findBlock(reread(editor.doc, poll({ votes: { most: 3, least: 0 } })), "x")!;
      // The same block read with another schema is not answered from the first one's hashes.
      expect([hasChangedSinceMarked(three, schema), hasChangedSinceMarked(three, schemaOf(4)), hasChangedSinceMarked(three, schema)]).toEqual([false, true, false]);
      for (const name of ["constructor", "__proto__", "toString"]) {
        const odd = JSON.parse(`{"${name}":null}`) as Attrs;
        expect(hasChangedSinceMarked(findBlock(reread(editor.doc, poll(odd)), "x")!, schema), name).toBe(true);
      }
    });

    it("leave a removal that was marked before they stopped counting as it was", () => {
      // Hashes made with every attr counted, by the version before #857.
      const heading: Block = { id: "a", type: "heading", attrs: { level: 1 }, content: [{ text: "ab" }] };
      const doc: Doc = { blocks: [{ ...heading, suggestion: { kind: "remove", suggestion: "s1", author: agent, contentHash: "118c5fd030fd51" } }, { ...quote(true), suggestion: { kind: "remove", suggestion: "s2", author: agent, contentHash: "1560b696d29705" } }, end] };
      expect([changed(doc, "a"), changed(doc, "q")]).toEqual([false, false]);
      expect(changed(edited(doc, { type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x" }] }), "a")).toBe(true);
      // Text its author takes back into it still goes with it.
      const split: Doc = { blocks: [doc.blocks[0]!, { id: "half", type: "heading", attrs: { level: 1 }, content: [{ text: "cd" }], suggestion: { kind: "split", suggestion: "s3", author: agent, from: "a" } }, end] };
      const taken = marked(split, "half");
      expect(findBlock(taken, "half")).toBeUndefined();
      expect(contentText(findBlock(taken, "a")!.content!)).toBe("abcd");
      expect(changed(taken, "a")).toBe(false);
    });

    it("text its author takes back into a line read without them goes with it", () => {
      const heading = (attrs?: Attrs): Block => ({ id: "h", type: "heading", ...(attrs ? { attrs } : {}), content: [{ text: "ab" }] });
      const read = reread(marked({ blocks: [heading({ level: 1 }), end] }, "h"), heading());
      const taken = marked({ blocks: [read.blocks[0]!, { id: "half", type: "heading", content: [{ text: "cd" }], suggestion: { kind: "split", suggestion: "s3", author: agent, from: "h" } }, end] }, "half");
      expect(contentText(findBlock(taken, "h")!.content!)).toBe("abcd");
      expect(changed(taken, "h")).toBe(false);
    });
  });

  it("isn't known without a hash it can read: such a value loads, is kept, and changes nothing", () => {
    for (const contentHash of [undefined, 7, null, "", "ABC", "0".repeat(100_000), { a: 1 }, ["0".repeat(14)]]) {
      const suggestion = { kind: "remove", suggestion: "s1", author: agent, ...(contentHash === undefined ? {} : { contentHash }) } as unknown as BlockSuggestion;
      const doc: Doc = { blocks: [{ id: "a", type: "paragraph", content: [{ text: "ab" }], suggestion }, { id: "z", type: "paragraph", content: [{ text: "end" }] }] };
      expect(validateDoc(doc, defaultSchema).ok).toBe(true);
      const after = edited(doc, { type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x" }] });
      expect(findBlock(after, "a")!.suggestion).toEqual(suggestion);
      expect([changed(after, "a"), wasEmptyWhenMarked(findBlock(after, "a")!)]).toEqual([false, false]);
      expect(outline(resolveAll(after, true))).toEqual(["end"]);
    }
  });

  it("accepting a suggested table on an empty line keeps what someone wrote there since, whatever they made of the line", () => {
    const editor = createEditor({ doc: nested, actor: agent, now: () => 0, selection: caretAt("e", 0) });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertTable", { rows: 1, columns: 2 }));
    expect(outline(resolveAll(editor.doc, true))).toHaveLength(4);
    const typed: Operation = { type: "insert_inline", blockId: "e", offset: 0, inlines: [{ text: "Bo's text" }] };
    for (const ops of [[typed], [typed, { type: "set_block", blockId: "e", blockType: "heading", attrs: { level: 2 } }]] satisfies Operation[][]) {
      const doc = edited(editor.doc, ...ops);
      expect(wasEmptyWhenMarked(findBlock(doc, "e")!)).toBe(true);
      const accepted = resolveAll(doc, true);
      expect(suggestionIds(accepted)).toEqual([]);
      expect(contentText(findBlock(accepted, "e")!.content!)).toBe("Bo's text");
      expect(accepted.blocks.filter((block) => block.type === "table")).toHaveLength(1);
      const rejected = resolveAll(doc, false);
      expect(contentText(findBlock(rejected, "e")!.content!)).toBe("Bo's text");
      expect(rejected.blocks.some((block) => block.type === "table")).toBe(false);
    }
    // A block that held text is still removed, with what was added to it.
    expect(findBlock(resolveAll(edited(marked(nested, "z"), { type: "insert_inline", blockId: "z", offset: 0, inlines: [{ text: "x" }] }), true), "z")).toBeUndefined();
  });

  it("text someone wrote on an empty line that is suggested for removal isn't struck when it is joined to the block before", () => {
    const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
    const editor = createEditor({ doc: { blocks: [line("a", "one"), line("e", ""), line("z", "end")] }, actor: agent, now: () => 0, selection: caretAt("e", 0) });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("insertTable", { rows: 1, columns: 1 }));
    const writer = createEditor({ doc: editor.doc, actor: user, now: () => 0, selection: caretAt("e", 0) });
    expectOk(writer.run("insertText", { text: "two" }));
    const typed = writer.doc;
    expectOk(writer.apply({ ops: [], actor: user, selectionAfter: caretAt("e", 0) }));
    expectOk(writer.run("joinBackward"));
    for (const accept of [true, false]) expect(outline(resolveAll(writer.doc, accept))).toEqual(["onetwo", ...(accept ? [""] : []), "end"]);
    // The other way round: the line takes in the text after it.
    const below = createEditor({ doc: { blocks: [typed.blocks[1]!, line("y", "three")] }, actor: user, now: () => 0, selection: caretAt("y", 0) });
    expectOk(below.run("joinBackward"));
    expect(outline(below.doc)).toEqual(["twothree"]);
  });

  it("text whose join to a suggested new line was accepted stays when the suggested quote around that line is rejected", () => {
    const line = (id: string, text: string, suggestion: BlockSuggestion): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [], suggestion });
    const doc: Doc = { blocks: [
      { id: "q", type: "blockquote", children: [line("n", "", { kind: "insert", suggestion: "line", author: agent })], suggestion: { kind: "insert", suggestion: "quote", author: agent } },
      line("a", "text", { kind: "join", suggestion: "join", author: agent }),
    ] };
    const editor = createEditor({ doc, actor: reviewer, now: () => 0 });
    expectOk(editor.run("acceptSuggestion", { suggestion: "join" }));
    expectOk(editor.run("rejectSuggestion", { suggestion: "quote" }));
    expect(editor.doc.blocks).toEqual([{ id: "n", type: "paragraph", content: [{ text: "text" }] }]);
  });

  it("a suggested Enter is rejected on its own in a container suggested for removal, whose other blocks are still suggested to go", () => {
    const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
    const removal = (suggestion: string): BlockSuggestion => ({ kind: "remove", suggestion, author: agent });
    const half: Block = { ...line("h", "cd"), suggestion: { kind: "split", suggestion: "enter", author: user, from: "l" } };
    const inner: Block = { id: "i", type: "blockquote", children: [line("l", "ab"), line("n", "next")] };
    const doc: Doc = { blocks: [{ id: "q", type: "blockquote", children: [line("p", "first"), inner, line("s", "last")], suggestion: removal("gone") }, half, line("z", "end")] };
    const editor = createEditor({ doc, actor: reviewer, now: () => 0 });
    expectOk(editor.run("rejectSuggestion", { suggestion: "enter" }));
    expect(outline(editor.doc)).toEqual(["first", "{-1:ab}cd", "next", "last", "end"]);
    expect(findBlockSuggestions(editor.doc).map(({ blockId, kind, suggestion }) => [blockId, kind, suggestion])).toEqual([["p", "remove", "gone"], ["n", "remove", "gone"], ["s", "remove", "gone"]]);
    expect(outline(resolveAll(editor.doc, true))).toEqual(["cd", "end"]);
    expect(outline(resolveAll(editor.doc, false))).toEqual(["first", "abcd", "next", "last", "end"]);
    expectOk(editor.run("undo"));
    expect(editor.doc).toEqual(doc);
  });

  it("accepting a removed range keeps what someone typed since in an empty line it went over, and the end of the range joins that line", () => {
    const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
    const before: Doc = { blocks: [line("a", "aaaa"), line("e", ""), line("z", "zzzz")] };
    const editor = createEditor({ doc: before, actor: agent, now: () => 0, selection: { kind: "text", anchor: { blockId: "a", offset: 2 }, head: { blockId: "z", offset: 2 } } });
    expectOk(editor.run("setSuggesting", { on: true }));
    expectOk(editor.run("deleteSelection"));
    expect(outline(resolveAll(editor.doc, true))).toEqual(["aazz"]);
    const typed = edited(editor.doc, { type: "insert_inline", blockId: "e", offset: 0, inlines: [{ text: "BO" }] });
    expect(outline(resolveAll(typed, true))).toEqual(["aa", "BOzz"]);
    expect(outline(resolveAll(typed, false))).toEqual(["aaaa", "BO", "zzzz"]);
  });

  it("reads a large or deeply nested block within the time budget, and after an edit only what changed", () => {
    const wide: Block = { id: "w", type: "blockquote", children: Array.from({ length: 5_000 }, (_, i) => ({ id: `w${i}`, type: "paragraph", content: Array.from({ length: 10 }, (_, j) => ({ text: `word ${j}`, ...(j % 2 ? { marks: [{ type: "bold" }] } : {}) })) })) };
    let deep: Block = { id: "d", type: "paragraph", content: [{ text: "deep" }] };
    for (let i = 0; i < 90; i++) deep = { id: `d${i}`, type: "blockquote", children: [deep] };
    const doc: Doc = { blocks: [wide, deep, { id: "z", type: "paragraph", content: [{ text: "end" }] }] };
    marked(doc, "w", deep.id);
    const { ms, value: result } = timeFastest(() => marked(doc, "w", deep.id));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect([changed(result, "w"), changed(result, deep.id)]).toEqual([false, false]);
    const editor = createEditor({ doc: result, actor: user, now: () => 0, selection: caretAt("w2500", 0) });
    const each = timeFastest(() => {
      expectOk(editor.run("insertText", { text: "x" }));
      expect(changed(editor.doc, "w")).toBe(true);
    });
    expect(each.ms).toBeLessThan(timeBudgetMs() / 5);
  });
});

describe("a field from a newer client on a kind this version knows (#722)", () => {
  it("loads, is kept through edits and undo, and doesn't stop accept or reject", () => {
    const suggestion = { kind: "set", suggestion: "s1", author: agent, previous: { blockType: "paragraph" }, glow: { at: [1, 2] } } as unknown as BlockSuggestion;
    const doc: Doc = { blocks: [{ id: "a", type: "heading", attrs: { level: 1 }, content: [{ text: "ab" }], suggestion }] };
    const editor = createEditor({ doc, actor: user, now: () => 0, selection: caretAt("a", 1) });
    expect(editor.doc).toEqual(doc);
    expectOk(editor.run("insertText", { text: "X" }));
    expect(findBlock(editor.doc, "a")!.suggestion).toEqual(suggestion);
    expectOk(editor.run("undo"));
    expect(editor.doc).toEqual(doc);
    expect(resolveAll(doc, false).blocks[0]).toEqual({ id: "a", type: "paragraph", content: [{ text: "ab" }] });
    expect(resolveAll(doc, true).blocks[0]!.suggestion).toBeUndefined();
  });
});

describe("untrusted input", () => {
  it("a paste drops block suggestions from the pasted blocks", () => {
    const editor = editorOn("<p>a|b</p>", user, false);
    const suggestion: BlockSuggestion = { kind: "insert", suggestion: "s1", author: agent };
    const blocks = [
      { id: "x1", type: "paragraph", content: [{ text: "one" }], suggestion },
      { id: "x2", type: "blockquote", children: [{ id: "x3", type: "paragraph", content: [{ text: "two" }], suggestion }], suggestion },
    ];
    expectOk(editor.run("insertContent", { blocks }));
    expect(findBlockSuggestions(editor.doc)).toEqual([]);
  });

  it("rejecting thousands of suggested splits at once stays within the time budget", () => {
    const blocks = [{ id: "b0", type: "paragraph", content: [{ text: "x" }] }, ...Array.from({ length: 2000 }, (_, i) => ({ id: `b${i + 1}`, type: "paragraph", content: [{ text: "y" }], suggestion: { kind: "split" as const, suggestion: "s1", author: agent, from: `b${i}` } }))];
    const doc = createState({ doc: { blocks } }).doc;
    const review = () => {
      const editor = createEditor({ doc, actor: reviewer });
      expectOk(editor.run("rejectSuggestion", { suggestion: "s1" }));
      return editor;
    };
    review(); // warm-up
    const { ms, value } = timeFastest(review);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value.doc.blocks).toHaveLength(1);
  });

  it("finds and validates many block suggestions in linear time", () => {
    const blocks = Array.from({ length: 20_000 }, (_, i) => ({ id: `b${i}`, type: "paragraph", content: [], suggestion: { kind: "insert" as const, suggestion: `s${i % 7}`, author: agent } }));
    const run = () => {
      const state = createState({ doc: { blocks } });
      return findBlockSuggestions(state.doc).length;
    };
    run();
    const { ms, value } = timeFastest(run);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value).toBe(20_000);
  });

  // Each new line used to read the whole document to find the splits made off the line before (#764).
  it.each([
    ["all off one block", () => 0],
    ["each two off the first of the two before", (i: number) => Math.max(0, i - 2 - (i % 2) + 1)],
    ["off each other in a nested tree", (i: number) => i & (i - 1)],
  ])("rejects 5,000 lines split %s, by two people in turn, within the time budget (#1043)", (_name, originOf) => {
    const blocks = Array.from({ length: 5001 }, (_, i): Block => ({
      id: `b${i}`,
      type: "paragraph",
      content: [{ text: `${i} ` }],
      ...(i === 0 ? {} : { suggestion: { kind: "split", suggestion: i % 2 ? "s1" : "s2", author: user, from: `b${originOf(i)}` } }),
    }));
    const reject = () => {
      const editor = createEditor({ doc: { blocks }, actor: user });
      expectOk(editor.run("rejectSuggestions", { suggestions: ["s1", "s2"] }));
      return editor;
    };
    reject(); // warm-up
    const { ms, value: editor } = timeFastest(reject);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect([...textBlocks(editor.doc)].map((block) => contentText(block.content!))).toEqual([blocks.map((_, i) => `${i} `).join("")]);
  });

  it("inserts 8,000 lines in a document of 20,000 paragraphs within the time budget, and takes them back", () => {
    const others = Array.from({ length: 20_000 }, (_, i) => ({ id: `o${i}`, type: "paragraph", content: [{ text: "x" }] }));
    const { doc } = createState({ doc: { blocks: [{ id: "b0", type: "paragraph", content: [{ text: "ab" }] }, ...others] } });
    const lines = Array.from({ length: 8000 }, (_, i) => `line ${i}`);
    const insert = () => {
      const editor = createEditor({ doc, selection: caretAt("b0", 1), actor: user });
      expectOk(editor.run("setSuggesting", { on: true }));
      expectOk(editor.run("insertText", { text: lines.join("\n") }));
      return editor;
    };
    insert(); // warm-up
    const { ms, value: editor } = timeFastest(insert);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(editor.doc.blocks).toHaveLength(20_001 + 7999);
    expect(contentText(editor.doc.blocks[7999]!.content!)).toBe("line 7999b");
    const suggestions = [...new Set([...findSuggestions(editor.doc).map((found) => found.id), ...findBlockSuggestions(editor.doc).map((found) => found.suggestion)])];
    const reviewing = createEditor({ doc: editor.doc, actor: reviewer });
    expectOk(reviewing.run("rejectSuggestions", { suggestions }));
    expect(reviewing.doc).toEqual(doc);
  });
});
