import { describe, expect, it } from "vitest";
import { createEditor, findBlockSuggestions, findSuggestions, validateDoc } from "../src/index.ts";
import type { Actor, Doc, Editor, EditorChange, Inline, Mark, Operation, Selection } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { parse, render } from "./doc-text.ts";
import { deletion, insertion, outline } from "./suggest-doc.ts";
import { anchoredTable, docWith } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };
const agent: Actor = { kind: "agent", id: "writer", model: "m1", runId: "run-7" };
const t = (text: string, ...marks: Mark[]): Inline => (marks.length ? { text, marks } : { text });

/** An editor on `text` (the doc-text form) with suggestion mode on. */
function suggesting(text: string, actor: Actor = user): Editor {
  const { doc, selection } = parse(text);
  const editor = createEditor({ doc, ...(selection ? { selection } : {}), actor, now: () => 0 });
  expectOk(editor.run("setSuggesting", { on: true }));
  return editor;
}

function editorOn(doc: Doc, selection: Selection, actor: Actor = user): Editor {
  const editor = createEditor({ doc, selection, actor, now: () => 0 });
  expectOk(editor.run("setSuggesting", { on: true }));
  return editor;
}

function expectOk(result: { ok: boolean; error?: { code: string; message: string } }): void {
  if (!result.ok) throw new Error(`${result.error?.code}: ${result.error?.message}`);
}

function codeOf(result: { ok: boolean; error?: { code: string } }): string {
  return result.ok ? "ok" : result.error!.code;
}

const caretAt = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

describe("suggestion mode switch", () => {
  it("is read and toggled through commands, and listeners hear the switch", () => {
    const { doc, selection } = parse("<p>a|</p>");
    const editor = createEditor({ doc, selection: selection!, actor: user });
    const changes: EditorChange[] = [];
    editor.subscribe((change) => changes.push(change));
    expect(editor.isActive("suggesting")).toBe(false);
    expect(editor.can("setSuggesting", { on: true })).toBe(true);
    expectOk(editor.run("setSuggesting", { on: true }));
    expect(editor.isActive("suggesting")).toBe(true);
    expect(changes.map((change) => change.docChanged)).toEqual([false]);
    expectOk(editor.run("setSuggesting", { on: true }));
    expect(changes).toHaveLength(1);
    expectOk(editor.run("setSuggesting", { on: false }));
    expect(editor.isActive("suggesting")).toBe(false);
    expectOk(editor.run("insertText", { text: "b" }));
    expect(outline(editor.doc)).toEqual(["ab"]);
  });

  it("refuses arguments that are not a boolean", () => {
    const editor = createEditor({ actor: user });
    expect(codeOf(editor.run("setSuggesting", { on: "yes" }))).toBe("invalid_arguments");
    expect(codeOf(editor.run("setSuggesting"))).toBe("invalid_arguments");
    expect(editor.can("setSuggesting", {})).toBe(false);
    expect(editor.isActive("suggesting")).toBe(false);
  });
});

describe("typing in suggestion mode", () => {
  it("inserts with an insertion mark by the editor's actor", () => {
    const editor = suggesting("<p>ab|</p>", agent);
    expectOk(editor.run("insertText", { text: "c" }));
    expect(outline(editor.doc)).toEqual(["ab{+1:c}"]);
    const [suggestion] = findSuggestions(editor.doc);
    expect(suggestion!.author).toEqual(agent);
    expect(suggestion!.insertions).toEqual([{ blockId: "b1", from: 2, to: 3 }]);
    expect(suggestion!.deletions).toEqual([]);
    expect(editor.selection).toEqual(caretAt("b1", 3));
  });

  it("joins consecutive typing into one suggestion", () => {
    const editor = suggesting("<p>ab|</p>");
    for (const text of ["c", "d", "ef"]) expectOk(editor.run("insertText", { text }));
    expect(outline(editor.doc)).toEqual(["ab{+1:cdef}"]);
    expect(findSuggestions(editor.doc)).toHaveLength(1);
  });

  it("starts a new suggestion after another edit changed the document in between", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertText", { text: "c" }));
    const peer = editor.applyRemote({ ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "X" }] }], actor: agent });
    expect(peer.ok).toBe(true);
    expectOk(editor.run("insertText", { text: "d" }));
    expect(outline(editor.doc)).toEqual(["Xab{+1:c}{+2:d}"]);
  });

  it("starts a new suggestion when the caret is not where the last typing ended", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertText", { text: "c" }));
    expect(editor.apply({ ops: [], actor: user, selectionAfter: caretAt("b1", 0) }).ok).toBe(true);
    expectOk(editor.run("insertText", { text: "Z" }));
    expect(editor.apply({ ops: [], actor: user, selectionAfter: caretAt("b1", 4) }).ok).toBe(true);
    expectOk(editor.run("insertText", { text: "d" }));
    expect(outline(editor.doc)).toEqual(["{+1:Z}ab{+2:c}{+3:d}"]);
  });

  it("keeps a run alive across a selection change that does not move the caret away", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertText", { text: "c" }));
    expect(editor.apply({ ops: [], actor: user, selectionAfter: editor.selection }).ok).toBe(true);
    expectOk(editor.run("insertText", { text: "d" }));
    expect(outline(editor.doc)).toEqual(["ab{+1:cd}"]);
  });

  it("joins text typed between two pieces of its own pending insertion", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertText", { text: "cd" }));
    expect(editor.apply({ ops: [], actor: user, selectionAfter: caretAt("b1", 3) }).ok).toBe(true);
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["ab{+1:cXd}"]);
  });

  it("types inside another actor's insertion as its own suggestion", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("a"), t("bc", insertion("s9", agent))] }] };
    const editor = editorOn(doc, caretAt("b1", 2));
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["a{+1:b}{+2:X}{+1:c}"]);
    const found = findSuggestions(editor.doc);
    expect(found.map((s) => s.author?.id)).toEqual(["writer", "u1"]);
  });

  it("keeps its text when the other actor's suggestion around it is rejected (#495)", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("a"), t("bc", insertion("s9", agent))] }] };
    const editor = editorOn(doc, caretAt("b1", 2));
    expectOk(editor.run("insertText", { text: "X" }));
    expectOk(editor.run("rejectSuggestion", { suggestion: "s9" }));
    expect(outline(editor.doc)).toEqual(["a{+1:X}"]);
    expect(findSuggestions(editor.doc).map((s) => s.author?.id)).toEqual(["u1"]);
  });

  it("joins its own pending insertion when typed inside it later, so rejecting it takes that text too", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("a"), t("bc", insertion("s1", user))] }] };
    const editor = editorOn(doc, caretAt("b1", 2));
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["a{+1:bXc}"]);
    expectOk(editor.run("rejectSuggestion", { suggestion: "s1" }));
    expect(outline(editor.doc)).toEqual(["a"]);
  });

  it("does not take suggestion marks from the text beside it", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("ab", deletion("s9", agent))] }] };
    const editor = editorOn(doc, caretAt("b1", 1));
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["{-1:a}{+2:X}{-1:b}"]);
  });

  it("marks inserted atoms and hard breaks", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertAtom", { type: "mention", attrs: { id: "x" } }));
    expectOk(editor.run("insertHardBreak"));
    expect(outline(editor.doc)).toEqual(["ab{+1:<mention>}{+1:<hard_break>}"]);
  });

  it("suggests typed text in a code block", () => {
    const editor = suggesting("<pre>ab|</pre>");
    expectOk(editor.run("insertText", { text: "c" }));
    expect(outline(editor.doc)).toEqual(["ab{+1:c}"]);
  });

  it("keeps typed text's other marks next to the insertion mark", () => {
    const editor = suggesting("<p><b>ab|</b></p>");
    expectOk(editor.run("insertText", { text: "c" }));
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "ab", marks: [{ type: "bold" }] }, { text: "c", marks: [{ type: "bold" }, expect.objectContaining({ type: "insertion" })] }]);
  });

  it("refuses an inserted block whose text brings insertion or deletion marks, at any depth (#681)", () => {
    const editor = suggesting("<p>a|</p>");
    const before = editor.doc;
    const paragraph = (marks: Mark[]) => ({ id: "n1", type: "paragraph", content: [t("x", ...marks)] });
    const blocks = [
      paragraph([insertion("s8", agent)]),
      paragraph([deletion("s9", agent)]),
      paragraph([insertion("s8", user)]),
      { id: "q", type: "blockquote", children: [paragraph([{ type: "bold" }, deletion("s9", user)])] },
    ];
    for (const block of blocks) {
      const result = editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block }], actor: user });
      expect(codeOf(result), JSON.stringify(block)).toBe("suggestion_unsupported");
      expect(editor.doc).toBe(before);
    }
    expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: paragraph([{ type: "bold" }]) }], actor: user }));
    expect(findBlockSuggestions(editor.doc).map((found) => found.kind)).toEqual(["insert"]);
  });

  it("does not let inserted content bring suggestion marks of its own", () => {
    const editor = suggesting("<p>a|</p>");
    const forged = editor.apply({ ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "x", marks: [deletion("s9", agent), insertion("s8", agent)] }] }], actor: user });
    expect(forged.ok).toBe(true);
    expect(outline(editor.doc)).toEqual(["a{+1:x}"]);
    expect(findSuggestions(editor.doc)[0]!.author).toEqual(user);
  });
});

describe("deleting in suggestion mode", () => {
  it("Backspace marks the character before the caret as deleted", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["a{-1:b}"]);
    expect(editor.selection).toEqual(caretAt("b1", 1));
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["{-1:a}{-2:b}"]);
    expect(editor.selection).toEqual(caretAt("b1", 0));
  });

  it("Delete marks the character after the caret and moves past it", () => {
    const editor = suggesting("<p>|ab</p>");
    expectOk(editor.run("deleteForward"));
    expect(outline(editor.doc)).toEqual(["{-1:a}b"]);
    expect(editor.selection).toEqual(caretAt("b1", 1));
    expectOk(editor.run("deleteForward"));
    expect(outline(editor.doc)).toEqual(["{-1:a}{-2:b}"]);
  });

  it("Backspace over text that is already struck goes on to the text before it", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("a"), t("bc", deletion("s9", agent)), t("d")] }] };
    const editor = editorOn(doc, caretAt("b1", 3));
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["{-1:a}{-2:bc}d"]);
    expect(editor.selection).toEqual(caretAt("b1", 0));
  });

  it("Delete over text that is already struck goes on to the text after it", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("a"), t("bc", deletion("s9", agent)), t("d")] }] };
    const editor = editorOn(doc, caretAt("b1", 1));
    expectOk(editor.run("deleteForward"));
    expect(outline(editor.doc)).toEqual(["a{-1:bc}{-2:d}"]);
    expect(editor.selection).toEqual(caretAt("b1", 4));
  });

  it("removes text of its own pending insertion for real", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertText", { text: "xyz" }));
    expect(editor.apply({ ops: [], actor: user, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset: 3 }, head: { blockId: "b1", offset: 4 } } }).ok).toBe(true);
    expectOk(editor.run("deleteSelection"));
    expect(outline(editor.doc)).toEqual(["ab{+1:xz}"]);
  });

  it("takes back its own typing with Backspace and carries on typing in the same suggestion", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertText", { text: "cd" }));
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["ab{+1:c}"]);
    expectOk(editor.run("insertText", { text: "e" }));
    expect(outline(editor.doc)).toEqual(["ab{+1:ce}"]);
    expectOk(editor.run("deleteBackward"));
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["ab"]);
    expect(findSuggestions(editor.doc)).toEqual([]);
  });

  it("a range over its own insertion and original text removes the first and marks the second", () => {
    const editor = suggesting("<p>a|bc</p>");
    expectOk(editor.run("insertText", { text: "X" }));
    const removed = editor.apply({ ops: [{ type: "remove_inline", blockId: "b1", offset: 0, length: 4 }], actor: user });
    expect(removed.ok).toBe(true);
    expect(outline(editor.doc)).toEqual(["{-1:abc}"]);
  });

  it("marks only what is not struck yet, with one id for the whole range", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("a"), t("bc", deletion("s9", agent)), t("d")] }] };
    const editor = editorOn(doc, { kind: "text", anchor: { blockId: "b1", offset: 0 }, head: { blockId: "b1", offset: 4 } });
    expectOk(editor.run("deleteSelection"));
    expect(outline(editor.doc)).toEqual(["{-1:a}{-2:bc}{-1:d}"]);
    expect(findSuggestions(editor.doc).map((s) => s.id).length).toBe(2);
  });

  it("marks atoms of the original document as deleted", () => {
    const editor = suggesting("<p>a<mention id=\"x\">|b</p>");
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["a{-1:<mention>}b"]);
  });
});

describe("ranges holding an inline atom the schema doesn't know", () => {
  const unknown: Inline = { type: "from_the_future", attrs: { n: 1 } };
  const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("ab"), unknown, t("cd")] }] };
  const range: Selection = { kind: "text", anchor: { blockId: "b1", offset: 0 }, head: { blockId: "b1", offset: 5 } };

  it("a suggested deletion strikes the text around it and leaves the atom as it was", () => {
    const editor = editorOn(doc, range);
    expectOk(editor.run("deleteSelection"));
    expect(outline(editor.doc)).toEqual(["{-1:ab}<from_the_future>{-1:cd}"]);
    expect(editor.doc.blocks[0]!.content!.filter((inline) => !("text" in inline))).toEqual([unknown]);
    expect(findSuggestions(editor.doc)).toHaveLength(1);
  });

  it("a replacement keeps the atom once, and rejecting restores the document", () => {
    const editor = editorOn(doc, range);
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["{-1:ab}<from_the_future>{-1:cd}{+1:X}"]);
    const id = findSuggestions(editor.doc)[0]!.id;
    expectOk(editor.run("rejectSuggestion", { suggestion: id }));
    expect(editor.doc).toEqual(createEditor({ doc }).doc);
  });
});

describe("replacing a selection", () => {
  it("is a replacement: both marks under one suggestion id", () => {
    const editor = suggesting("<p>a[bc]d</p>");
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["a{-1:bc}{+1:X}d"]);
    const found = findSuggestions(editor.doc);
    expect(found).toHaveLength(1);
    expect(found[0]!.insertions).toEqual([{ blockId: "b1", from: 3, to: 4 }]);
    expect(found[0]!.deletions).toEqual([{ blockId: "b1", from: 1, to: 3 }]);
    expectOk(editor.run("insertText", { text: "Y" }));
    expect(outline(editor.doc)).toEqual(["a{-1:bc}{+1:XY}d"]);
  });

  it("accepting gives the new text and rejecting gives the old", () => {
    const editor = suggesting("<p>a[bc]d</p>");
    expectOk(editor.run("insertText", { text: "X" }));
    const id = findSuggestions(editor.doc)[0]!.id;
    const accepted = createEditor({ doc: editor.doc, actor: user });
    expectOk(accepted.run("acceptSuggestion", { suggestion: id }));
    expect(outline(accepted.doc)).toEqual(["aXd"]);
    const rejected = createEditor({ doc: editor.doc, actor: user });
    expectOk(rejected.run("rejectSuggestion", { suggestion: id }));
    expect(outline(rejected.doc)).toEqual(["abcd"]);
  });

  it("is also what applying a remove then an insert does within one transaction", () => {
    const editor = suggesting("<p>abcd</p>");
    const result = editor.apply({
      ops: [
        { type: "remove_inline", blockId: "b1", offset: 1, length: 2 },
        { type: "insert_inline", blockId: "b1", offset: 3, inlines: [{ text: "X" }] },
      ],
      actor: user,
    });
    expect(result.ok).toBe(true);
    expect(outline(editor.doc)).toEqual(["a{-1:bc}{+1:X}d"]);
  });
});

describe("deleting a range across blocks (#446)", () => {
  const range = (fromBlock: string, from: number, toBlock: string, to: number): Selection => ({ kind: "text", anchor: { blockId: fromBlock, offset: from }, head: { blockId: toBlock, offset: to } });

  it("joining two blocks: the struck text, the join and the replacement typed over it are one suggestion, typed after the struck text", () => {
    const editor = suggesting("<p>a[b</p><p>c]d</p>");
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["a{-1:b}{+1:X}", "{-1:c}d"]);
    const ids = findSuggestions(editor.doc).map((found) => found.id);
    expect(ids).toHaveLength(1);
    expect(findBlockSuggestions(editor.doc).map((found) => [found.kind, found.suggestion])).toEqual([["join", ids[0]]]);
    expect(editor.selection).toEqual(caretAt("b1", 3));
  });

  it("joining two blocks: accepting gives the direct edit, rejecting the original, and one undo takes it all back (#681)", () => {
    const editor = suggesting("<p>a[b</p><p>c]d</p>");
    const original = editor.doc;
    const originalSelection = editor.selection;
    expectOk(editor.run("insertText", { text: "X" }));
    const id = findSuggestions(editor.doc)[0]!.id;
    const accepted = createEditor({ doc: editor.doc, actor: agent });
    expectOk(accepted.run("acceptSuggestion", { suggestion: id }));
    expect(outline(accepted.doc)).toEqual(["aXd"]);
    expect(findBlockSuggestions(accepted.doc)).toEqual([]);
    const rejected = createEditor({ doc: editor.doc, actor: agent });
    expectOk(rejected.run("rejectSuggestion", { suggestion: id }));
    expect(rejected.doc).toEqual(original);
    expectOk(editor.run("undo"));
    expect(editor.doc).toEqual(original);
    expect(editor.selection).toEqual(originalSelection);
  });

  it("ending in the actor's own suggested split: the join is made for real, and the replacement goes right after the struck text (#681)", () => {
    const editor = suggesting("<p>hello| world</p>");
    const original = editor.doc;
    expectOk(editor.run("splitBlock"));
    const split = editor.doc.blocks[1]!.id;
    expectOk(editor.apply({ ops: [], actor: user, selectionAfter: range("b1", 3, split, 2) }));
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["hel{-1:lo w}{+1:X}orld"]);
    expect(editor.selection).toEqual(caretAt("b1", 8));
    expect(findBlockSuggestions(editor.doc)).toEqual([]);
    const id = findSuggestions(editor.doc)[0]!.id;
    const rejected = createEditor({ doc: editor.doc, actor: agent });
    expectOk(rejected.run("rejectSuggestion", { suggestion: id }));
    expect(rejected.doc).toEqual(original);
    const accepted = createEditor({ doc: editor.doc, actor: agent });
    expectOk(accepted.run("acceptSuggestion", { suggestion: id }));
    expect(outline(accepted.doc)).toEqual(["helXorld"]);
  });

  it("ending in the actor's own suggested split, over text the actor typed there: that text goes, and the caret counts only what stays struck (#681)", () => {
    const editor = suggesting("<p>hello| world</p>");
    expectOk(editor.run("splitBlock"));
    expectOk(editor.run("insertText", { text: "new" }));
    const split = editor.doc.blocks[1]!.id;
    expect(outline(editor.doc)).toEqual(["hello", "{+1:new} world"]);
    expectOk(editor.apply({ ops: [], actor: user, selectionAfter: range("b1", 3, split, 5) }));
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["hel{-1:lo w}{+1:X}orld"]);
    expect(editor.selection).toEqual(caretAt("b1", 8));
  });

  it("across a block the schema doesn't know: one deletion id, and the caret after the struck text in the first block", () => {
    const doc: Doc = {
      blocks: [
        { id: "b1", type: "paragraph", content: [t("ab")] },
        { id: "u", type: "callout_v9", children: [{ id: "up", type: "paragraph", content: [t("in")] }] },
        { id: "b2", type: "paragraph", content: [t("cd")] },
      ],
    };
    const deleted = editorOn(doc, range("b1", 1, "b2", 1));
    expectOk(deleted.run("deleteSelection"));
    expect(outline(deleted.doc)).toEqual(["a{-1:b}", "in", "{-1:c}d"]);
    expect(deleted.selection).toEqual(caretAt("b1", 2));
    // Typed over the range, the replacement is part of the same suggestion.
    const editor = editorOn(doc, range("b1", 1, "b2", 1));
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["a{-1:b}{+1:X}", "in", "{-1:c}d"]);
    const id = findSuggestions(editor.doc)[0]!.id;
    expect(findSuggestions(editor.doc)).toHaveLength(1);
    const rejected = createEditor({ doc: editor.doc, actor: agent });
    expectOk(rejected.run("rejectSuggestion", { suggestion: id }));
    expect(rejected.doc).toEqual(createEditor({ doc }).doc);
  });

  it("across table cells: one deletion id for every cell, and a replacement after the struck text", () => {
    const doc = docWith(anchoredTable([["ab", "cd", "ef"]]));
    const editor = editorOn(doc, range("pab", 1, "pef", 1));
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["above", "a{-1:b}{+1:X}", "{-1:cd}", "{-1:e}f", "below"]);
    expect(findSuggestions(editor.doc)).toHaveLength(1);
    expect(editor.selection).toEqual(caretAt("pab", 3));
    const accepted = createEditor({ doc: editor.doc, actor: agent });
    expectOk(accepted.run("acceptSuggestion", { suggestion: findSuggestions(editor.doc)[0]!.id }));
    expect(outline(accepted.doc)).toEqual(["above", "aX", "", "f", "below"]);
  });
});

describe("edits suggestion mode does not turn into suggestions", () => {
  it("refuses structure edits it can't suggest yet with suggestion_unsupported and changes nothing", () => {
    const attempts: [string, string, Record<string, unknown>?][] = [
      ["<ul><li><p>a</p></li><li><p>|b</p></li></ul>", "indent"],
      ["<ul><li><p>a[</p></li><li><p>b</p></li><li><p>c]</p></li></ul>", "indent"],
      ["<ul><li><p>a</p><ul><li><p>b[</p></li><li><p>c]</p></li></ul></li></ul>", "outdent"],
      ["<ul><li><p>a</p></li><li><p>b|</p></li><li><p>c</p></li></ul>", "outdent"],
      ["<p>a<b>b|</b></p>", "setBlockType", { type: "code_block" }],
    ];
    for (const [text, command, args] of attempts) {
      const editor = suggesting(text);
      const before = editor.doc;
      const result = editor.run(command, args);
      expect(codeOf(result), `${command} on ${text}`).toBe("suggestion_unsupported");
      expect(editor.doc, `${command} on ${text}`).toBe(before);
    }
  });

  it("refuses moving list items applied directly, and says what to do", () => {
    const editor = suggesting("<ul><li><p>a</p></li><li><p>b</p></li></ul>");
    const [first, second] = editor.doc.blocks[0]!.children!;
    expect([first!.type, second!.type]).toEqual(["list_item", "list_item"]);
    const result = editor.apply({ ops: [{ type: "move_block", blockId: second!.id, parentId: editor.doc.blocks[0]!.id, index: 0 }], actor: user });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("suggestion_unsupported");
      expect(result.error.fix).toContain("setSuggesting");
    }
    expect(outline(editor.doc)).toEqual(["a", "b"]);
  });

  it("suggests a paste of several blocks: text into the block, and inserted blocks", () => {
    const editor = suggesting("<p>a|</p>");
    const several = editor.apply({
      ops: [
        { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "x" }] },
        { type: "insert_block", parentId: null, index: 1, block: { id: "n1", type: "paragraph", content: [{ text: "y" }] } },
      ],
      actor: user,
    });
    expect(several.ok).toBe(true);
    // Text in a suggested new block is new with it: it has no mark of its own.
    expect(outline(editor.doc)).toEqual(["a{+1:x}", "y"]);
    expect(findBlockSuggestions(editor.doc).map(({ blockId, kind }) => ({ blockId, kind }))).toEqual([{ blockId: "n1", kind: "insert" }]);
  });

  it("insertContent: one block's text becomes a suggestion, several blocks split the text they land in", () => {
    const editor = suggesting("<p>a|b</p>");
    const block = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });
    expectOk(editor.run("insertContent", { blocks: [block("x1", "ZZ")] }));
    expect(outline(editor.doc)).toEqual(["a{+1:ZZ}b"]);
    expectOk(editor.run("insertContent", { blocks: [block("x2", "one"), block("x3", "two")] }));
    // The text after the caret is split off, as by Enter, so nothing of it is struck and copied.
    expect(outline(editor.doc)).toEqual(["a{+1:ZZone}", "{+2:two}b"]);
    expect(findBlockSuggestions(editor.doc).map((found) => found.kind)).toEqual(["split"]);
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  });

  describe("a paste of several blocks before text that carries suggestions (#681)", () => {
    const paragraph = (text: string) => ({ id: "x", type: "paragraph", content: [{ text }] });
    const list = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("item")] }] };
    const rule = { id: "r", type: "horizontal_rule" };
    const heading = { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "H" }] };
    const code = { id: "c", type: "code_block", content: [{ text: "C" }] };
    const pastes: [string, unknown[], string, string][] = [
      ["a list", [list], "", ""],
      ["a rule", [rule], "", ""],
      ["text and a rule", [paragraph("P"), rule], "P", ""],
      ["two paragraphs", [paragraph("P"), paragraph("Q")], "P", "Q"],
      ["text and a heading", [paragraph("P"), heading], "P", "H"],
    ];
    const tails: [string, Inline[], string][] = [
      ["the actor's own insertion", [t("ab"), t(" one two", insertion("s1", user))], " two"],
      ["another author's insertion", [t("ab one"), t(" two", insertion("s1", agent))], " two"],
      ["another author's deletion", [t("ab one"), t(" t"), t("wo", deletion("s1", agent))], " t"],
    ];
    const allIds = (doc: Doc) => [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];
    const resolved = (doc: Doc, command: "acceptSuggestions" | "rejectSuggestions"): Doc => {
      const review = createEditor({ doc, actor: { kind: "user", id: "reviewer" } });
      const ids = allIds(doc);
      if (ids.length > 0) expectOk(review.run(command, { suggestions: ids }));
      expect(validateDoc(review.doc, review.schema).ok).toBe(true);
      return review.doc;
    };

    for (const [tailName, content, kept] of tails) {
      const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content }] };
      for (const [pasteName, blocks, head, joined] of pastes) {
        it(`${pasteName}, before ${tailName}: accept all, reject all, one undo`, () => {
          const editor = editorOn(doc, caretAt("b1", 6));
          const before = editor.doc;
          const marked = findSuggestions(before)[0]!;
          expect(editor.can("insertContent", { blocks })).toBe(true);
          expectOk(editor.run("insertContent", { blocks }));
          expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
          // The moved text is still the same author's suggestion.
          expect(findSuggestions(editor.doc).find((found) => found.id === "s1")?.author).toEqual(marked.author);
          // The caret is after the pasted text, before the text that was after it.
          const last = editor.doc.blocks[editor.doc.blocks.length - 1]!;
          expect(editor.selection).toEqual(caretAt(last.id, joined.length));
          // Accepting all gives the same paste made directly into the text with its suggestions accepted.
          const direct = createEditor({ doc: resolved(before, "acceptSuggestions"), selection: caretAt("b1", 6), actor: user, now: () => 0 });
          expectOk(direct.run("insertContent", { blocks }));
          const accepted = resolved(editor.doc, "acceptSuggestions");
          expect(render(accepted)).toBe(render(direct.doc));
          expect(outline(accepted)[0]).toBe(`ab one${head}`);
          expect(outline(accepted).at(-1)).toBe(joined + kept);
          expect(resolved(editor.doc, "rejectSuggestions")).toEqual(resolved(before, "rejectSuggestions"));
          expectOk(editor.run("undo"));
          expect(editor.doc).toEqual(before);
          expect(editor.selection).toEqual(caretAt("b1", 6));
        });

        it(`${pasteName}, before ${tailName}, with suggestion mode off: the text keeps its marks`, () => {
          const editor = createEditor({ doc, selection: caretAt("b1", 6), actor: user, now: () => 0 });
          const marks = findSuggestions(editor.doc)[0]!;
          expectOk(editor.run("insertContent", { blocks }));
          expect(findBlockSuggestions(editor.doc)).toEqual([]);
          const found = findSuggestions(editor.doc);
          expect(found.map(({ id, author }) => ({ id, author }))).toEqual([{ id: marks.id, author: marks.author }]);
          expectOk(editor.run("undo"));
          expect(editor.doc).toEqual(createEditor({ doc }).doc);
        });
      }
    }

    it("before nothing but struck text: the struck text stays where it is, and no empty block is added", () => {
      const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("ab"), t("cd", deletion("s1", agent))] }] };
      const editor = editorOn(doc, caretAt("b1", 2));
      expectOk(editor.run("insertContent", { blocks: [list] }));
      expect(outline(editor.doc)).toEqual(["ab{-1:cd}", "item"]);
      expect(outline(resolved(editor.doc, "acceptSuggestions"))).toEqual(["ab", "item"]);
      expect(resolved(editor.doc, "rejectSuggestions")).toEqual({ blocks: [{ id: "b1", type: "paragraph", content: [t("abcd")] }] });
    });

    it("where the text can't be split off (a list item, or a last block that can't hold its formatting) it is copied, without text already struck", () => {
      const content = [t("ab"), t("x", { type: "bold" }), t("cd", deletion("s1", agent))];
      const inItem: Doc = { blocks: [{ id: "u", type: "bullet_list", children: [{ id: "li", type: "list_item", children: [{ id: "b1", type: "paragraph", content }] }] }] };
      const cases: [Doc, unknown[], string[]][] = [
        [inItem, [list], ["ab", "item", "x"]],
        [{ blocks: [{ id: "b1", type: "paragraph", content }] }, [paragraph("P"), code], ["abP", "Cx"]],
      ];
      for (const [doc, blocks, expected] of cases) {
        const editor = editorOn(doc, caretAt("b1", 2));
        expectOk(editor.run("insertContent", { blocks }));
        expect(outline(resolved(editor.doc, "acceptSuggestions"))).toEqual(expected);
        expect(resolved(editor.doc, "rejectSuggestions")).toEqual(resolved(createEditor({ doc }).doc, "rejectSuggestions"));
      }
    });
  });

  it("can() says what would be refused", () => {
    const editor = suggesting("<ul><li><p>a</p></li><li><p>|b</p></li></ul>");
    expect(editor.can("insertText", { text: "x" })).toBe(true);
    expect(editor.can("toggleContainer", { type: "blockquote" })).toBe(true);
    expect(editor.can("indent")).toBe(false);
    expectOk(editor.run("setSuggesting", { on: false }));
    expect(editor.can("indent")).toBe(true);
  });

  it("never rewrites a remote transaction", () => {
    const editor = suggesting("<p>abc</p>");
    const result = editor.applyRemote({ ops: [{ type: "remove_inline", blockId: "b1", offset: 0, length: 1 }, { type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "Z" }] }], actor: user });
    expect(result.ok).toBe(true);
    expect(outline(editor.doc)).toEqual(["Zbc"]);
  });

  it("never rewrites another actor's transaction applied to this editor", () => {
    const editor = suggesting("<p>abc</p>");
    expect(editor.apply({ ops: [{ type: "remove_inline", blockId: "b1", offset: 0, length: 1 }], actor: agent }).ok).toBe(true);
    expect(outline(editor.doc)).toEqual(["bc"]);
  });

  it("leaves undo and redo alone: undo takes the suggestion back, redo brings it back", () => {
    const editor = suggesting("<p>abc|</p>");
    expectOk(editor.run("deleteBackward"));
    expect(outline(editor.doc)).toEqual(["ab{-1:c}"]);
    expectOk(editor.run("undo"));
    expect(outline(editor.doc)).toEqual(["abc"]);
    expectOk(editor.run("redo"));
    expect(outline(editor.doc)).toEqual(["ab{-1:c}"]);
    const typing = suggesting("<p>ab|</p>");
    expectOk(typing.run("insertText", { text: "c" }));
    expectOk(typing.run("undo"));
    expect(outline(typing.doc)).toEqual(["ab"]);
    expectOk(typing.run("redo"));
    expect(outline(typing.doc)).toEqual(["ab{+1:c}"]);
  });

  it("does not carry a typing run through undo and redo", () => {
    const editor = suggesting("<p>ab|</p>");
    expectOk(editor.run("insertText", { text: "c" }));
    expectOk(editor.run("undo"));
    expectOk(editor.run("redo"));
    expectOk(editor.run("insertText", { text: "d" }));
    expect(outline(editor.doc)).toEqual(["ab{+1:c}{+2:d}"]);
  });

  it("accepts and rejects suggestions for real while the mode is on", () => {
    const editor = suggesting("<p>a[bc]d</p>");
    expectOk(editor.run("insertText", { text: "X" }));
    const id = findSuggestions(editor.doc)[0]!.id;
    expectOk(editor.run("acceptSuggestion", { suggestion: id }));
    expect(outline(editor.doc)).toEqual(["aXd"]);
  });

  it("leaves formatting as a direct edit", () => {
    const editor = suggesting("<p>a[bc]d</p>");
    expectOk(editor.run("toggleMark", { type: "bold" }));
    expect(render(editor.doc)).toBe("<p>a<b>bc</b>d</p>");
    expect(findSuggestions(editor.doc)).toEqual([]);
  });

  it("refuses a raw add_mark or remove_mark of a review mark; other marks stay direct and the review commands still work (#561)", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [t("ab"), t("cd", deletion("s9", agent))] }] };
    const editor = editorOn(doc, caretAt("b1", 0));
    const before = editor.doc;
    const refused = [
      { type: "add_mark", blockId: "b1", from: 0, to: 2, mark: insertion("s1", agent) },
      { type: "add_mark", blockId: "b1", from: 0, to: 2, mark: deletion("s1", user) },
      { type: "remove_mark", blockId: "b1", from: 2, to: 4, markType: "deletion" },
      { type: "remove_mark", blockId: "b1", from: 0, to: 4, markType: "insertion", attrs: { suggestion: "s9" } },
    ] as const;
    for (const op of refused) {
      const result = editor.apply({ ops: [op], actor: user });
      expect(codeOf(result), `${op.type} ${"mark" in op ? op.mark.type : op.markType}`).toBe("suggestion_unsupported");
      expect(editor.doc).toBe(before);
    }
    expectOk(editor.apply({ ops: [{ type: "add_mark", blockId: "b1", from: 0, to: 2, mark: { type: "bold" } }], actor: user }));
    expectOk(editor.run("rejectSuggestion", { suggestion: "s9" }));
    expect(outline(editor.doc)).toEqual(["abcd"]);
    expect(render(editor.doc)).toBe("<p><b>ab</b>cd</p>");
  });

  it("lets the ops passed as before a review command only swap the suggested text it resolves (#446)", () => {
    const editor = suggesting("<p>a[bc]d</p>");
    expectOk(editor.run("insertText", { text: "X" }));
    expect(outline(editor.doc)).toEqual(["a{-1:bc}{+1:X}d"]);
    const id = findSuggestions(editor.doc)[0]!.id;
    const before = editor.doc;
    // The review command stays direct, so these would be direct edits made in suggestion mode.
    const refused: Operation[][] = [
      [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "Z" }] }],
      [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [t("Z", insertion("s-other", user))] }],
      [{ type: "insert_inline", blockId: "b1", offset: 4, inlines: [t("Z", insertion(id, user), deletion("s-other", user))] }],
      [{ type: "remove_inline", blockId: "b1", offset: 0, length: 1 }],
      [{ type: "remove_inline", blockId: "b1", offset: 3, length: 2 }],
      [{ type: "remove_block", blockId: "b1" }],
    ];
    for (const ops of refused) {
      for (const command of ["acceptSuggestion", "rejectSuggestion"]) {
        expect(codeOf(editor.run(command, { suggestion: id }, { before: { ops } })), `${command} after ${JSON.stringify(ops)}`).toBe("suggestion_unsupported");
        expect(editor.doc).toBe(before);
      }
    }
    // Another wording for the suggested text, then accept: what the suggestion card does.
    const swap: Operation[] = [
      { type: "remove_inline", blockId: "b1", offset: 3, length: 1 },
      { type: "insert_inline", blockId: "b1", offset: 3, inlines: [t("Y", insertion(id, user))] },
    ];
    expectOk(editor.run("acceptSuggestion", { suggestion: id }, { before: { ops: swap } }));
    expect(outline(editor.doc)).toEqual(["aYd"]);
  });

  it("puts a divider in the actor's own new empty list item inside that item: moving the item out of its list can't be suggested (#309, #653)", () => {
    const item = (id: string, content: Inline[]) => ({ id, type: "list_item", children: [{ id: `p${id}`, type: "paragraph", content }] });
    const doc: Doc = { blocks: [{ id: "l", type: "bullet_list", children: [item("i1", [t("a")]), item("i3", [t("c")])] }] };
    const editor = editorOn(doc, caretAt("pi1", 1));
    expectOk(editor.apply({ ops: [{ type: "insert_block", parentId: "l", index: 1, block: item("i2", []) }], actor: user, selectionAfter: caretAt("pi2", 0) }));
    expectOk(editor.run("insertAtom", { type: "horizontal_rule" }));
    expect(editor.doc.blocks).toHaveLength(1);
    const items = editor.doc.blocks[0]!.children!;
    expect(items.map((found) => found.id)).toEqual(["i1", "i2", "i3"]);
    expect(items[1]!.children!.map((found) => found.type)).toEqual(["horizontal_rule", "paragraph"]);
    expect(findBlockSuggestions(editor.doc).map((found) => [found.kind, found.blockId])).toEqual([["insert", "i2"]]);
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  });

  it("is valid against the schema after every kind of edit", () => {
    const editor = suggesting("<p>a[bc]d|</p>");
    const steps: [string, Record<string, unknown>?][] = [["insertText", { text: "X" }], ["deleteBackward"], ["deleteBackward"], ["insertAtom", { type: "mention", attrs: { id: "m" } }]];
    for (const [command, args] of steps) {
      expectOk(editor.run(command, args));
      expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
    }
  });
});

describe("worst-case input", () => {
  // 999 stretches: plain text, then struck text, in turn. Each plain one is its own deletion edit.
  const stretches = (): Inline[] => Array.from({ length: 999 }, (_, i) => (i % 2 === 0 ? t("a") : t("b", deletion(`s${i}`, agent))));
  const wholeStretches: Selection = { kind: "text", anchor: { blockId: "b1", offset: 0 }, head: { blockId: "b1", offset: 999 } };

  it("suggests removing 999 separate stretches within the time budget (#446)", () => {
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: stretches() }] };
    const remove = () => {
      const editor = editorOn(doc, wholeStretches);
      return { editor, result: editor.run("deleteSelection") };
    };
    remove(); // warm-up
    const { ms, value } = timeFastest(remove);
    expect(ms).toBeLessThan(timeBudgetMs());
    expectOk(value.result);
    // The 499 struck stretches keep their own suggestions; the 500 plain ones are one new deletion.
    expect(findSuggestions(value.editor.doc)).toHaveLength(500);
  });

  it("suggests removing a paragraph of 1,666 replaced words within the time budget, and undo brings it back (#792)", () => {
    // Someone else's replacements: the new words and the spaces are struck, the old words are struck already.
    const words: Inline[] = [];
    for (let i = 0; i < 1666; i++) words.push(t("ab", insertion(`s${i}`, agent)), t("cd", deletion(`s${i}`, agent)), t(" "));
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: words }] };
    const remove = () => {
      const editor = editorOn(doc, { kind: "text", anchor: { blockId: "b1", offset: 0 }, head: { blockId: "b1", offset: 1666 * 5 } });
      return { editor, result: editor.run("deleteSelection") };
    };
    remove(); // warm-up
    const { ms, value } = timeFastest(remove);
    expect(ms).toBeLessThan(timeBudgetMs());
    expectOk(value.result);
    const { content } = value.editor.doc.blocks[0]!;
    expect(content!.map((inline) => ("text" in inline ? inline.text : "")).join("")).toBe("abcd ".repeat(1666));
    expect(content!.every((inline) => inline.marks?.some((mark) => mark.type === "deletion"))).toBe(true);
    expectOk(value.editor.run("undo"));
    expect(value.editor.doc).toEqual(doc);
  });

  it("refuses the same stretches in a block with 100,000 other inlines quickly, with its own error (#446)", () => {
    const others = Array.from({ length: 100_000 }, (_, i) => t("x", { type: i % 2 === 0 ? "bold" : "italic" }));
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content: [...stretches(), ...others] }] };
    const editor = editorOn(doc, wholeStretches);
    const before = editor.doc;
    editor.run("deleteSelection"); // warm-up
    const { ms, value: result } = timeFastest(() => editor.run("deleteSelection"));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(codeOf(result)).toBe("suggestion_unsupported");
    expect(editor.doc).toBe(before);
  });

  it("refuses a range of thousands of separate suggestions quickly, with its own error", () => {
    const content = Array.from({ length: 6000 }, (_, i) => t("ab"[i % 2]!, ...(i % 2 === 0 ? [deletion(`s${i}`, agent)] : [])));
    const doc: Doc = { blocks: [{ id: "b1", type: "paragraph", content }] };
    const editor = editorOn(doc, { kind: "text", anchor: { blockId: "b1", offset: 0 }, head: { blockId: "b1", offset: 6000 } });
    editor.run("deleteSelection"); // warm-up
    const { ms, value: result } = timeFastest(() => editor.run("deleteSelection"));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(codeOf(result)).toBe("suggestion_unsupported");
  });
});
