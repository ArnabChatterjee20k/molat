import { contentText, createEditor, findSuggestions } from "@molat/engine";
import type { Actor, Block, Editor } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import { describe, expect, test } from "vitest";
import { maxReplacementChars, startSuggestedReplacement } from "../src/replace-stream.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: "test-model", runId: "run-1" };
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const setup = (): Editor => createEditor({ doc: { blocks: [paragraph("p1", "One. We utilize a lot of tools. Three.")] }, actor: you });
const start = (editor: Editor, from: number, to: number) => {
  const started = startSuggestedReplacement(editor, { blockId: "p1", from, to }, agent);
  if (!started.ok) throw new Error(started.error.message);
  return started.value;
};

describe("a suggested replacement written in pieces", () => {
  test("the old words are struck through at once and the new words grow after them, by the agent", () => {
    const editor = setup();
    const replacement = start(editor, 5, 31);
    const [struck] = findSuggestions(editor.doc);
    expect(struck!.deletions).toEqual([{ blockId: "p1", from: 5, to: 31 }]);
    expect(struck!.insertions).toEqual([]);
    expect(replacement.push("We use ").ok).toBe(true);
    expect(replacement.push("many tools.").ok).toBe(true);
    expect(replacement.finish().ok).toBe(true);
    const [suggestion] = findSuggestions(editor.doc);
    expect(suggestion!.id).toBe(replacement.suggestion);
    expect(suggestion!.author).toEqual(agent);
    expect(suggestion!.insertions).toEqual([{ blockId: "p1", from: 31, to: 49 }]);
    expect(toMarkdown(editor.doc, { suggestions: "accepted" }).trim()).toBe("One. We use many tools. Three.");
  });

  test("the new words follow the old ones even after the person typed before them", () => {
    const editor = setup();
    const replacement = start(editor, 5, 31);
    replacement.push("We use ");
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Hi! " }] }], actor: you });
    replacement.push("tools.");
    replacement.finish();
    expect(toMarkdown(editor.doc, { suggestions: "accepted" }).trim()).toBe("Hi! One. We use tools. Three.");
  });

  test("cancel takes the suggestion out and the person's undo cannot bring it back", () => {
    const editor = setup();
    const before = editor.doc;
    const replacement = start(editor, 5, 31);
    replacement.push("We use ");
    expect(replacement.cancel().ok).toBe(true);
    expect(findSuggestions(editor.doc)).toEqual([]);
    expect(editor.doc).toEqual(before);
    editor.run("undo");
    editor.run("redo");
    expect(findSuggestions(editor.doc)).toEqual([]);
    expect(contentText(editor.doc.blocks[0]!.content!)).toBe("One. We utilize a lot of tools. Three.");
  });

  test("an answer with no text fails and leaves the block as it was", () => {
    const editor = setup();
    const before = editor.doc;
    const replacement = start(editor, 5, 31);
    replacement.push("\n");
    const finished = replacement.finish();
    expect(!finished.ok && finished.error.code).toBe("empty_answer");
    expect(editor.doc).toEqual(before);
  });

  test("a suggestion resolved while it is being written ends the writing with an error", () => {
    const editor = setup();
    const replacement = start(editor, 5, 31);
    replacement.push("We use ");
    editor.run("rejectSuggestion", { suggestion: replacement.suggestion });
    const pushed = replacement.push("more");
    expect(!pushed.ok && pushed.error.code).toBe("suggestion_gone");
  });

  test("an empty range, a range past the block and words that already carry a suggestion are refused", () => {
    const editor = setup();
    const code = (from: number, to: number) => { const started = startSuggestedReplacement(editor, { blockId: "p1", from, to }, agent); return started.ok ? "ok" : started.error.code; };
    expect(code(3, 3)).toBe("empty_range");
    expect(code(0, 500)).toBe("empty_range");
    expect(startSuggestedReplacement(editor, { blockId: "nope", from: 0, to: 1 }, agent).ok).toBe(false);
    expect(code(5, 10)).toBe("ok");
    expect(code(6, 8)).toBe("overlaps_suggestion");
  });

  test("model text is untrusted: control characters, U+FFFC and lone surrogates never reach the document", () => {
    const editor = setup();
    const replacement = start(editor, 5, 31);
    expect(replacement.push("We \u0000use\u0007 \uFFFCmany \uD800tools\uDC00.").ok).toBe(true);
    expect(replacement.finish().ok).toBe(true);
    const inserted = findSuggestions(editor.doc)[0]!.insertions[0]!;
    const text = contentText(editor.doc.blocks[0]!.content!).slice(inserted.from, inserted.to);
    expect(text).toBe("We use many tools.");
  });

  test("a surrogate pair split between two pieces is written whole", () => {
    const editor = setup();
    const replacement = start(editor, 5, 31);
    const smile = "\u{1F600}";
    replacement.push(`Hi ${smile.charAt(0)}`);
    replacement.push(`${smile.charAt(1)}!`);
    replacement.finish();
    expect(toMarkdown(editor.doc, { suggestions: "accepted" }).trim()).toBe(`One. Hi ${smile}! Three.`);
  });

  test("more new text than the cap fails, and the caller can cancel back to the original", () => {
    const editor = setup();
    const before = editor.doc;
    const cap = maxReplacementChars(26);
    expect(cap).toBe(2_000);
    const replacement = start(editor, 5, 31);
    expect(replacement.push("x".repeat(cap)).ok).toBe(true);
    const over = replacement.push("y");
    expect(!over.ok && over.error.code).toBe("too_long");
    expect(replacement.cancel().ok).toBe(true);
    expect(editor.doc).toEqual(before);
  });

  test("the cap grows with a long selection but never passes 20,000", () => {
    expect(maxReplacementChars(10)).toBe(2_000);
    expect(maxReplacementChars(3_000)).toBe(6_000);
    expect(maxReplacementChars(500_000)).toBe(20_000);
  });

  test("the person typing at the end of the block while the new words grow: the new words stay together", () => {
    const editor = setup();
    const replacement = start(editor, 5, 31);
    replacement.push("We use ");
    const end = contentText(editor.doc.blocks[0]!.content!).length;
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: end, inlines: [{ text: " TYPED" }] }], actor: you });
    replacement.push("many tools.");
    replacement.finish();
    expect(toMarkdown(editor.doc, { suggestions: "accepted" }).trim()).toBe("One. We use many tools. Three. TYPED");
  });
});
