import { contentText, createEditor, findBlock, findSuggestions } from "@molat/engine";
import type { Actor, Editor } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { startSuggestedReplacement } from "../src/replace-stream.ts";
import { createSuggestionUndo } from "../src/undo-suggestion.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: "test-model", runId: "run-1" };

const type = (editor: Editor, text: string, actor = you) => expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }], actor }).ok).toBe(true);
const text = (editor: Editor) => contentText(findBlock(editor.doc, "p")!.content!);
const pending = (editor: Editor) => findSuggestions(editor.doc).length;

/** An editor in which the person typed "Hi! ", with the agent's suggestion after it. `meanwhile` runs while the agent writes. */
function suggested(meanwhile: (editor: Editor) => void = () => {}): Editor {
  const undo = createSuggestionUndo(createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "A long line." }] }] }, actor: you }));
  const { editor } = undo;
  type(editor, "Hi! ");
  const isFinished = undo.watch(agent);
  const started = startSuggestedReplacement(editor, { blockId: "p", from: 4, to: 16 }, agent);
  if (!started.ok) throw new Error(started.error.message);
  started.value.push("A ");
  meanwhile(editor);
  started.value.push("line.");
  isFinished();
  return editor;
}

describe("undo after the agent's suggestion", () => {
  test("takes the suggestion, then the person's typing, and redo brings both back, the suggestion still by the agent", () => {
    const editor = suggested();
    const { doc } = editor;
    expect(editor.run("undo").ok).toBe(true);
    expect([text(editor), pending(editor)]).toEqual(["Hi! A long line.", 0]);
    expect(editor.run("undo").ok).toBe(true);
    expect(text(editor)).toBe("A long line.");
    expect(editor.can("undo")).toBe(false);
    expect(editor.run("redo").ok).toBe(true);
    expect(editor.can("redo")).toBe(true);
    expect(editor.run("redo").ok).toBe(true);
    expect(editor.doc).toEqual(doc);
    expect(findSuggestions(editor.doc)[0]!.author).toEqual(agent);
  });

  test("takes what the person did since first: typing, or accepting", () => {
    for (const change of [(editor: Editor) => type(editor, "Oh. "), (editor: Editor) => void editor.run("acceptSuggestions", { suggestions: [findSuggestions(editor.doc)[0]!.id] })]) {
      const editor = suggested();
      const { doc } = editor;
      change(editor);
      expect(editor.doc).not.toEqual(doc);
      editor.run("undo");
      expect(editor.doc).toEqual(doc);
      editor.run("undo");
      expect([text(editor), pending(editor)]).toEqual(["Hi! A long line.", 0]);
    }
  });

  test("leaves the suggestion when someone typed while the agent wrote, or after it from elsewhere", () => {
    const during = suggested((editor) => type(editor, "Oh. "));
    during.run("undo");
    expect(pending(during)).toBe(1);
    expect(text(during).startsWith("Oh.")).toBe(false);

    const after = suggested();
    type(after, "Ben: ", { kind: "user", id: "ben" });
    after.run("undo");
    expect(pending(after)).toBe(1);
    expect(text(after).startsWith("Ben: ")).toBe(true);
  });
});
