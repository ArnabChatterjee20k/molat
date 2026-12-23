import { describe, expect, test } from "vitest";
import { createEditor, defaultSchemaSpec } from "@molat/engine";
import { createMarkdownStreamReader, fromHTML, fromMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const emptyHtml = ["", " \n", "<table></table>", "<table><tr></tr></table>", "<br>", "<p></p>", "<!-- x -->", "<style>p{}</style>", "<ul></ul>"];
const emptyMarkdown = ["", " \n\n", "<!-- x -->\n", "[a]: /b\n", "<table></table>\n"];

describe("input that holds no block reads as a document the editor can open", () => {
  test.each([
    ...emptyHtml.map((text) => ["fromHTML", text, fromHTML] as const),
    ...emptyMarkdown.map((text) => ["fromMarkdown", text, fromMarkdown] as const),
  ])("%s(%j) is one empty paragraph", (_name, text, read) => {
    const doc = unwrap(read(text, defaultSchemaSpec));
    expect(doc.blocks).toEqual([{ id: expect.any(String), type: "paragraph", content: [] }]);
    const editor = createEditor({ doc });
    expect(editor.state.doc.blocks).toHaveLength(1);
  });

  test("a streaming read adds no empty paragraph for a part that holds no block", () => {
    const reader = createMarkdownStreamReader(defaultSchemaSpec);
    const parts = ["<!-- x -->\n\n", "one\n\n", "[a]: /b\n\n", "<!-- y -->\n\n", "two\n\n"];
    const reads = [...parts.map((part) => reader.push(part)), reader.finish()];
    const blocks = reads.flatMap((read) => (read.ok ? read.value : []));
    expect(reads.every((read) => read.ok)).toBe(true);
    expect(blocks.map((block) => block.content)).toEqual([[{ text: "one" }], [{ text: "two" }]]);
  });
});
