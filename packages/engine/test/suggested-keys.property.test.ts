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

type Key = "deleteForward" | "deleteBackward" | "insertText" | "splitBlock";

function press(doc: Doc, at: { line: number; offset: number }, keys: readonly Key[], isSuggesting: boolean): Doc {
  const lines = doc.blocks.filter((block) => block.content);
  const line = lines[at.line % lines.length]!;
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

  const table: Block = { id: "table", type: "table", children: [{ id: "c1", type: "table_column" }, { id: "c2", type: "table_column" }, { id: "row", type: "table_row", children: ["one", "two"].map((text): Block => ({ id: `cell-${text}`, type: "table_cell", children: [{ id: text, type: "paragraph", content: [{ text }] }] })) }] };
  const cells = (doc: Doc) => render({ blocks: doc.blocks.filter(({ type }) => type === "table") });

  it("a table beside the lines is left alone when the same keys leave it alone directly", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("", "", "a", "bc"), { minLength: 1, maxLength: 3 }),
        fc.array(fc.constantFrom("", "", "a", "bc"), { minLength: 1, maxLength: 3 }),
        fc.record({ line: fc.nat(5), offset: fc.nat(3) }),
        fc.array(fc.constantFrom<Key>("deleteForward", "deleteForward", "deleteBackward", "deleteBackward", "insertText"), { minLength: 1, maxLength: 10 }),
        (before, after, at, keys) => {
          const line = (id: string) => (text: string, i: number): Block => ({ id: `${id}${i}`, type: "paragraph", content: text ? [{ text }] : [] });
          const { doc } = createEditor({ doc: { blocks: [...before.map(line("b")), table, ...after.map(line("z"))] } });
          const suggested = press(doc, at, keys, true);
          expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
          if (cells(press(doc, at, keys, false)) === cells(doc)) expect(cells(resolve(suggested, "acceptSuggestions"))).toBe(cells(doc));
        },
      ),
      { numRuns: propertyRuns() },
    );
  });

  it.each<[string, Block[], number, Key[]]>([
    ["Delete after joining an empty line stays before the table", [{ id: "a", type: "paragraph", content: [{ text: "ab" }] }, { id: "e", type: "paragraph", content: [] }, table], 2, ["deleteForward", "deleteForward", "deleteForward", "deleteForward", "insertText"]],
    ["Backspace after joining an empty line stays after the table", [table, { id: "e", type: "paragraph", content: [] }, { id: "a", type: "paragraph", content: [{ text: "ab" }] }], 0, ["deleteBackward", "deleteBackward", "deleteBackward", "deleteBackward"]],
    ["Enter after joining a list item starts a paragraph", [{ id: "a", type: "paragraph", content: [{ text: "ab" }] }, { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "t", type: "paragraph", content: [{ text: "cd" }] }] }] }], 2, ["deleteForward", "deleteForward", "splitBlock"]],
    ["Enter after joining a code block starts a paragraph", [{ id: "a", type: "paragraph", content: [{ text: "ab" }] }, { id: "t", type: "code_block", content: [{ text: "cd" }] }], 2, ["deleteForward", "deleteForward", "splitBlock"]],
  ])("%s", (_, blocks, offset, keys) => {
    const { doc } = createEditor({ doc: { blocks } });
    const at = { line: doc.blocks.filter((block) => block.content).findIndex(({ id }) => id === "a"), offset };
    const suggested = press(doc, at, keys, true);
    expect(render(resolve(suggested, "acceptSuggestions"))).toBe(render(press(doc, at, keys, false)));
    expect(resolve(suggested, "rejectSuggestions")).toEqual(doc);
  });
});
