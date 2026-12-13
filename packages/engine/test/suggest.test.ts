import { describe, expect, it } from "vitest";
import { createEditor, findSuggestions, validateDoc } from "../src/index.ts";
import type { Actor, Doc, Editor, EditorChange, Inline, Mark, Selection } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { parse, render } from "./doc-text.ts";
import { deletion, insertion, outline } from "./suggest-doc.ts";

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

describe("edits suggestion mode does not turn into suggestions", () => {
  it("refuses structure edits with suggestion_unsupported and changes nothing", () => {
    const attempts: [string, string, Record<string, unknown>?][] = [
      ["<p>a|b</p>", "splitBlock"],
      ["<p>a|b</p>", "insertText", { text: "x\ny" }],
      ["<p>a</p><p>|b</p>", "joinBackward"],
      ["<p>a|</p><p>b</p>", "joinForward"],
      ["<p>a|</p><p>b</p>", "deleteForward"],
      ["<p>a|b</p>", "setBlockType", { type: "heading", attrs: { level: 2 } }],
      ["<p>a|b</p>", "toggleList", { type: "bullet_list" }],
      ["<p>a[b</p><p>c]d</p>", "deleteSelection"],
      ["<p>a[b</p><p>c]d</p>", "insertText", { text: "x" }],
      ["<p>a|b</p>", "insertTable"],
    ];
    for (const [text, command, args] of attempts) {
      const editor = suggesting(text);
      const before = editor.doc;
      const result = editor.run(command, args);
      expect(codeOf(result), `${command} on ${text}`).toBe("suggestion_unsupported");
      expect(editor.doc, `${command} on ${text}`).toBe(before);
    }
  });

  it("refuses structure operations applied directly, and says what to do", () => {
    const editor = suggesting("<p>a</p><p>b</p>");
    const ops = [
      { type: "split_block", blockId: "b1", offset: 0, newBlockId: "n1" },
      { type: "merge_block", blockId: "b2", intoBlockId: "b1" },
      { type: "move_block", blockId: "b2", parentId: null, index: 0 },
      { type: "set_block", blockId: "b1", blockType: "heading", attrs: { level: 1 } },
      { type: "remove_block", blockId: "b2" },
      { type: "insert_block", parentId: null, index: 2, block: { id: "n2", type: "paragraph", content: [] } },
    ] as const;
    for (const op of ops) {
      const result = editor.apply({ ops: [op], actor: user });
      expect(result.ok, op.type).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("suggestion_unsupported");
        expect(result.error.fix).toContain("setSuggesting");
      }
    }
    expect(outline(editor.doc)).toEqual(["a", "b"]);
  });

  it("refuses a paste of several blocks and takes one block's text", () => {
    const editor = suggesting("<p>a|</p>");
    const several = editor.apply({
      ops: [
        { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "x" }] },
        { type: "insert_block", parentId: null, index: 1, block: { id: "n1", type: "paragraph", content: [{ text: "y" }] } },
      ],
      actor: user,
    });
    expect(several.ok ? "ok" : several.error.code).toBe("suggestion_unsupported");
    expect(outline(editor.doc)).toEqual(["a"]);
    const one = editor.apply({ ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "x" }] }], actor: user });
    expect(one.ok).toBe(true);
    expect(outline(editor.doc)).toEqual(["a{+1:x}"]);
  });

  it("insertContent: one block's text becomes a suggestion, several blocks are refused", () => {
    const editor = suggesting("<p>a|b</p>");
    const block = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });
    expectOk(editor.run("insertContent", { blocks: [block("x1", "ZZ")] }));
    expect(outline(editor.doc)).toEqual(["a{+1:ZZ}b"]);
    const before = editor.doc;
    expect(codeOf(editor.run("insertContent", { blocks: [block("x2", "one"), block("x3", "two")] }))).toBe("suggestion_unsupported");
    expect(editor.doc).toBe(before);
  });

  it("can() says what would be refused", () => {
    const editor = suggesting("<p>a|b</p>");
    expect(editor.can("insertText", { text: "x" })).toBe(true);
    expect(editor.can("splitBlock")).toBe(false);
    expectOk(editor.run("setSuggesting", { on: false }));
    expect(editor.can("splitBlock")).toBe(true);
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
