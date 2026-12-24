import { contentText, createEditor, findBlock, findSuggestions } from "@molat/engine";
import type { Actor, Editor } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { startSuggestedReplacement } from "../src/replace-stream.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: "test-model", runId: "run-1" };

/** An editor in which a second passes between edits, so each is an undo step of its own. */
function newEditor(): Editor {
  let time = 0;
  return createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "A long line." }] }, { id: "q", type: "paragraph", content: [{ text: "Another line." }] }] }, actor: you, now: () => (time += 1000) });
}
const type = (editor: Editor, text: string, blockId = "p", actor = you) => expect(editor.apply({ ops: [{ type: "insert_inline", blockId, offset: 0, inlines: [{ text }] }], actor }).ok).toBe(true);
const text = (editor: Editor) => contentText(findBlock(editor.doc, "p")!.content!);
const pending = (editor: Editor) => findSuggestions(editor.doc).length;

/** The agent suggests other words for each block, all in one run. `meanwhile` runs while it writes. */
function suggest(editor: Editor, blockIds: readonly string[] = ["p"], meanwhile: () => void = () => {}): boolean {
  const since = editor.state.history.length;
  for (const blockId of blockIds) {
    const started = startSuggestedReplacement(editor, { blockId, from: 0, to: contentText(findBlock(editor.doc, blockId)!.content!).length }, agent);
    if (!started.ok) return false;
    started.value.push("Few ");
    meanwhile();
    started.value.push("words.");
    started.value.finish();
  }
  return editor.adoptSteps(agent, since);
}
const resolve = (editor: Editor, command: "acceptSuggestions" | "rejectSuggestions") => editor.run(command, { suggestions: findSuggestions(editor.doc).map(({ id }) => id) }).ok;

describe("undo after the agent's suggestion", () => {
  test("takes the suggestions of one run together, then the typing, and redo brings them back, still by the agent", () => {
    const editor = newEditor();
    type(editor, "Hi! ");
    expect(suggest(editor, ["p", "q"])).toBe(true);
    const { doc } = editor;
    expect(pending(editor)).toBe(2);
    editor.run("undo");
    expect([text(editor), pending(editor)]).toEqual(["Hi! A long line.", 0]);
    editor.run("undo");
    expect(text(editor)).toBe("A long line.");
    expect(editor.can("undo")).toBe(false);
    editor.run("redo");
    editor.run("redo");
    expect(editor.doc).toEqual(doc);
    expect(findSuggestions(editor.doc)[0]!.author).toEqual(agent);
  });

  test("leaves the suggestion when someone edited while the agent wrote", () => {
    for (const by of [you, { kind: "user", id: "ben" } as const]) {
      const editor = newEditor();
      type(editor, "Hi! ");
      expect(suggest(editor, ["p"], () => type(editor, "Oh. ", "q", by))).toBe(false);
      editor.run("undo");
      expect(pending(editor)).toBe(1);
    }
  });

  test("whatever is typed, suggested, accepted and rejected, undo and redo go through the same texts", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom("type", "suggest", "both", "accept", "reject", "undo", "undo", "redo", "redo"), { maxLength: 25 }), (steps) => {
        const editor = newEditor();
        const seen = () => JSON.stringify([editor.doc.blocks.map((block) => block.content), pending(editor)]);
        const states = [seen()];
        let at = 0;
        const go = (command: "undo" | "redo") => {
          const next = at + (command === "undo" ? -1 : 1);
          const canGo = next >= 0 && next < states.length;
          expect(editor.can(command)).toBe(canGo);
          if (!canGo) return;
          expect(editor.run(command).ok).toBe(true);
          expect(seen()).toBe(states[(at = next)]);
        };
        for (const step of steps) {
          if (step === "undo" || step === "redo") {
            go(step);
            continue;
          }
          if (pending(editor) > 0 ? step === "suggest" || step === "both" : step === "accept" || step === "reject") continue;
          if (step === "type") type(editor, "ab ");
          else if (step === "suggest" || step === "both") expect(suggest(editor, step === "both" ? ["p", "q"] : ["p"])).toBe(true);
          else expect(resolve(editor, `${step}Suggestions`)).toBe(true);
          states.splice(++at, Infinity, seen());
        }
        while (at > 0) go("undo");
        while (at < states.length - 1) go("redo");
      }),
      { numRuns: propertyRuns() },
    );
  });
});
