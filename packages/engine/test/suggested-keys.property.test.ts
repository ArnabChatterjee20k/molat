// Delete, Backspace and typing one after another, the caret left where each key puts it. While
// suggesting, every key does what it does without: accepting gives the direct edit, and rejecting the original (#715).
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { createEditor, defaultSchema, findBlockSuggestions, findSuggestions, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { render } from "./doc-text.ts";

const user: Actor = { kind: "user", id: "u1" };
const reviewer: Actor = { kind: "user", id: "reviewer" };

type Key = "deleteForward" | "deleteBackward" | "insertText";

function press(doc: Doc, at: { line: number; offset: number }, keys: readonly Key[], isSuggesting: boolean): Doc {
  const line = doc.blocks[at.line % doc.blocks.length]!;
  const length = (line.content![0] as { text: string } | undefined)?.text.length ?? 0;
  const caret = { blockId: line.id, offset: at.offset % (length + 1) };
  const editor = createEditor({ doc, selection: { kind: "text", anchor: caret, head: caret }, actor: user, now: () => 0 });
  editor.run("setSuggesting", { on: isSuggesting });
  // At an edge of the document a key does nothing, in either mode.
  for (const key of keys) editor.run(key, key === "insertText" ? { text: "X" } : undefined);
  return editor.doc;
}

function resolve(doc: Doc, command: "acceptSuggestions" | "rejectSuggestions"): Doc {
  const suggestions = [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];
  if (suggestions.length === 0) return doc;
  const editor = createEditor({ doc, actor: reviewer });
  const result = editor.run(command, { suggestions });
  if (!result.ok) throw new Error(result.error.message);
  return editor.doc;
}

describe("keys pressed one after another while suggesting (property)", () => {
  it("accepting gives what the same keys do directly, and rejecting the original", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ text: fc.constantFrom("", "a", "bc", "def"), type: fc.constantFrom("paragraph", "paragraph", "heading") }), { minLength: 1, maxLength: 5 }),
        fc.record({ line: fc.nat(4), offset: fc.nat(3) }),
        fc.array(fc.constantFrom<Key>("deleteForward", "deleteForward", "deleteBackward", "deleteBackward", "insertText"), { minLength: 1, maxLength: 12 }),
        (lines, at, keys) => {
          const blocks = lines.map(({ text, type }, i): Block => ({ id: `b${i}`, type, ...(type === "heading" ? { attrs: { level: 1 } } : {}), content: text ? [{ text }] : [] }));
          const { doc } = createEditor({ doc: { blocks } });
          const suggested = press(doc, at, keys, true);
          expect(validateDoc(suggested, defaultSchema).ok).toBe(true);
          expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
          expect(render(resolve(suggested, "acceptSuggestions"))).toBe(render(press(doc, at, keys, false)));
        },
      ),
      { numRuns: propertyRuns() },
    );
  });
});
