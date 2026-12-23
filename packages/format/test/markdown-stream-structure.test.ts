// A streamed text reads as the same blocks as the whole text, whatever its lines are (#479, #805).
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { createEditor, defaultSchemaSpec, defineBlock } from "@molat/engine";
import type { Block, SchemaSpec } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { createMarkdownStreamReader, fromMarkdown, startStreamSession, type MarkdownStreamOptions } from "../src/index.ts";

/** Blocks without what each read makes anew: ids, and the column ids of cells. */
function withoutIds(blocks: readonly Block[]): unknown[] {
  return blocks.map(({ id: _id, attrs, children, ...rest }) => {
    const { column: _column, ...kept } = attrs ?? {};
    return { ...rest, attrs: kept, ...(children ? { children: withoutIds(children) } : {}) };
  });
}

/** What each piece gave, the last being what `finish` gave. Throws when one fails. */
function streamed(pieces: readonly string[], schema: SchemaSpec = defaultSchemaSpec, options: MarkdownStreamOptions = {}): Block[][] {
  const reader = createMarkdownStreamReader(schema, options);
  return [...pieces, null].map((piece) => {
    const read = piece === null ? reader.finish() : reader.push(piece);
    if (!read.ok) throw new Error(read.error.message);
    return [...read.value];
  });
}

/** The lines of a text, each with its ending: the pieces that split it into the most separate reads. */
const linesOf = (text: string): string[] => text.split(/(?<=\n)/);

function whole(text: string, schema: SchemaSpec = defaultSchemaSpec, options: Pick<MarkdownStreamOptions, "blocks"> = {}): unknown[] {
  const read = fromMarkdown(text, schema, options);
  if (!read.ok) throw new Error(read.error.message);
  // The stream has no block for a text without one.
  return withoutIds(read.value.blocks);
}

describe("a streamed text reads as the whole text does", () => {
  test.each([
    ["code between the steps of a numbered list", "1. one\n\n   ```\n   x\n   ```\n\n2. two\n\nend\n", ["ordered_list", "paragraph"]],
    ["code in a tight list", "- one\n  ```\n  x\n  ```\n- two\n\nend\n", ["bullet_list", "paragraph"]],
    ["code that starts on the marker's line", "- ```\n  x\n\n  y\n  ```\n- two\n\nend\n", ["bullet_list", "paragraph"]],
    ["a fence right after a list, with an indented fence in it", "- one\n```\nx\n    ```\n\ny\n```\n\nend\n", ["bullet_list", "code_block", "paragraph"]],
    ["unclosed code in a list, then another fence", "- one\n  ```\n  x\n\nmiddle\n\n```\ny\n```\n", ["bullet_list", "paragraph", "code_block"]],
    ["indented code with a blank line", "    a\n\n    b\n\nend\n", ["code_block", "paragraph"]],
    ["an unclosed fence at the end", "```\nx\n", ["code_block"]],
    ["lines that end in a carriage return", "one\r\rtwo\r\n\r\nend\r\n", ["paragraph", "paragraph", "paragraph"]],
  ])("%s", (_name, text, types) => {
    const blocks = streamed(linesOf(text)).flat();
    expect(blocks.map((block) => block.type)).toEqual(types);
    expect(withoutIds(blocks)).toEqual(whole(text));
  });

  test("a list with code in it is returned once the next block starts, and code after it at its closing fence", () => {
    const pieces = streamed(["1. one\n\n   ```\n   x\n   ```\n\n2. two\n\n", "```\n", "y\n```\n"]);
    expect(pieces.map((blocks) => blocks.map((block) => block.type))).toEqual([[], ["ordered_list"], ["code_block"], []]);
  });

  const line = fc.constantFrom(
    ...["a", "b *c*", "", "   ", "- a", "- b", "* c", "-", "1. a", "2. b", "1) c", "- [ ] t", "  b", "   c", "    d", "\te", "> q", "> - q", ">", "# h", "---", "==="],
    ...["```", "  ```", "    ```", "~~~", "- ```", "| a | b |", "| - | - |", "<div>", "</div>", "<pre>", "</pre>", "<!-- c", "-->", "<!-- x -->", "x\ry"],
    ...["<!-- block:callout -->", "- <!-- block:callout -->", "<!-- /block:callout -->"],
  );

  test("any mix of lines, read line by line", () => {
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 12 }), fc.constantFrom("", "\n", "\n\n"), (lines, end) => {
        // The first line keeps the text from holding no block at all.
        const text = `first\n\n${lines.join("\n")}${end}`;
        expect(withoutIds(streamed(linesOf(text)).flat())).toEqual(whole(text));
      }),
      { numRuns: propertyRuns() * 5 },
    );
  });
});

describe("a session that writes lists item by item ends with the blocks of the whole text", () => {
  const listLine = fc.constantFrom(
    ...["- a", "- b", "* c", "+", "-", "1. a", "2. b", "7) c", "- [ ] t", "- [x] u", "1. [ ] v", "", "   ", "a", "  b", "   c", "    d", "\te"],
    ...["  - n", "   1. n", "- - m", "- > q", "> q", "# h", "- # h", "---", "- ---", "- ```", "  ```", "```", "- <!-- block:callout -->", "<!-- block:callout -->", "<!-- /block:callout -->", "| a |", "| - |"],
  );
  /** An item without `checked` is not checked. */
  const withCheckBoxes = (blocks: unknown): unknown => JSON.parse(JSON.stringify(blocks), (_key, value) => (value?.type === "task_item" ? { ...value, attrs: { checked: false, ...value.attrs } } : value));
  test("any mix of list lines, in any pieces", () => {
    fc.assert(
      fc.property(fc.array(listLine, { minLength: 1, maxLength: 14 }), fc.integer({ min: 1, max: 40 }), fc.constantFrom("", "\n", "\n\n"), (lines, size, end) => {
        const text = `first\n\n${lines.join("\n")}${end}`;
        const editor = createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "before" }] }] } });
        const started = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "p" } });
        if (!started.ok) throw new Error(started.error.message);
        for (let from = 0; from < text.length; from += size) expect(started.value.push(text.slice(from, from + size)).ok).toBe(true);
        expect(started.value.finish().ok).toBe(true);
        expect(withCheckBoxes(withoutIds(editor.doc.blocks.slice(1)))).toEqual(withCheckBoxes(whole(text)));
      }),
      { numRuns: propertyRuns() * 5 },
    );
  });
});

describe("custom blocks in a streamed text", () => {
  const card = defineBlock({
    type: "card",
    spec: { kind: "atom", attrs: { url: { validate: (value) => typeof value === "string" } } },
    fromMarkdown: (line) => (line.startsWith("https://card/") ? { url: line } : null),
  });
  const schema: SchemaSpec = { ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, card: card.spec }, topLevel: [...defaultSchemaSpec.topLevel, "card"] };
  const text = "one\n\nhttps://card/1\n\nhttps://card/2\nand more\n\n- https://card/3\n\n```\nhttps://card/4\n```\n\nhttps://card/5";

  test("a line of its own becomes the block, as in fromMarkdown", () => {
    const blocks = streamed([...text], schema, { blocks: [card] }).flat();
    expect(blocks.filter((block) => block.type === "card").map((block) => block.attrs)).toEqual([{ url: "https://card/1" }, { url: "https://card/5" }]);
    expect(withoutIds(blocks)).toEqual(whole(text, schema, { blocks: [card] }));
  });

  test("without the option the line stays a paragraph", () => {
    expect(streamed([...text], schema).flat().some((block) => block.type === "card")).toBe(false);
  });
});
