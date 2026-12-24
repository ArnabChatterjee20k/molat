// A streamed answer that holds something the document can't: that goes, or becomes text, and the rest of the answer arrives.
import { createEditor, createSchema, defaultSchemaSpec, MAX_BLOCK_DEPTH, validateDoc } from "@molat/engine";
import type { Actor, Block, Editor, SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromMarkdown, startStreamSession } from "../src/index.ts";

const sizes = [1, 3, 7, 50, Number.POSITIVE_INFINITY];
const agent: Actor = { kind: "agent", id: "writer" };

interface Streaming {
  readonly size?: number;
  /** The schema the answer is read for, when it isn't the editor's own. */
  readonly schema?: SchemaSpec;
  readonly editor?: Editor;
  readonly asSuggestion?: { readonly author: Actor };
}

/** Streams `text` into an empty document in pieces of `size`; every piece must go in. Returns the editor and the answer's blocks. */
function stream(text: string, { size = Number.POSITIVE_INFINITY, schema, editor = createEditor({ doc: { blocks: [{ id: "start", type: "paragraph", content: [] }] } }), asSuggestion }: Streaming = {}): { editor: Editor; blocks: readonly Block[] } {
  const started = startStreamSession({ controller: editor, schema: schema ?? editor.schema.spec, at: { after: "start" }, ...(asSuggestion ? { asSuggestion } : {}) });
  if (!started.ok) throw new Error(started.error.message);
  const session = started.value;
  for (let from = 0; from < text.length; from += size) {
    const pushed = session.push(text.slice(from, from + size));
    if (!pushed.ok) throw new Error(pushed.error.message);
    if (size === Number.POSITIVE_INFINITY) break;
  }
  const finished = session.finish();
  if (!finished.ok) throw new Error(finished.error.message);
  const valid = validateDoc(editor.doc, editor.schema);
  if (!valid.ok) throw new Error(valid.error.message);
  return { editor, blocks: editor.doc.blocks.slice(1) };
}

/** Blocks without their ids and suggestions, and without the names in `dropped`. */
function shapeOf(blocks: readonly Block[], dropped: readonly string[] = []): unknown {
  return JSON.parse(JSON.stringify(blocks, (key, value) => (key === "id" || key === "column" || key === "suggestion" || dropped.includes(key) ? undefined : value)));
}

/** What `fromMarkdown` reads the whole text as. */
function readWhole(text: string): readonly Block[] {
  const read = fromMarkdown(text, defaultSchemaSpec);
  if (!read.ok) throw new Error(read.error.message);
  return read.value.blocks;
}

/** The text of the blocks in order, one entry for each block of text. */
function textsOf(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block) => (block.content ? [block.content.map((inline) => ("text" in inline ? inline.text : `<${inline.type}>`)).join("")] : textsOf(block.children ?? [])));
}

const chart = '![A chart](https://example.com/c.png "Sales in 2024")';

describe("an image with a title in a streamed answer", () => {
  test.each([
    ["on its own", `Before.\n\n${chart}\n\nAfter.\n`],
    ["inside a paragraph", `Before ${chart} and on.\n\nAfter.\n`],
    ["in a list", `- one\n- two\n\n  ${chart}\n- three\n\nAfter.\n`],
    ["in a table", `| A | B |\n| --- | --- |\n| ${chart} | b |\n\nAfter.\n`],
    ["in a quote", `> Before.\n>\n> ${chart}\n\nAfter.\n`],
    ["as a reference", `[c]: https://example.com/c.png "Sales in 2024"\n![A chart][c]\n\nAfter.\n`],
    ["as HTML", '<img src="https://example.com/c.png" alt="A chart" title="Sales in 2024">\n\nAfter.\n'],
  ])("%s, arrives without its title, and so does everything after it", (_name, text) => {
    const whole = shapeOf(readWhole(text), ["title"]);
    for (const size of sizes) {
      expect(shapeOf(stream(text, { size }).blocks), `pieces of ${size}`).toEqual(whole);
      expect(shapeOf(stream(text, { size, asSuggestion: { author: agent } }).blocks), `suggested, pieces of ${size}`).toEqual(whole);
    }
  });

  test("keeps it where the schema knows one", () => {
    const schema: SchemaSpec = { ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, image: { ...defaultSchemaSpec.blocks.image!, attrs: { ...defaultSchemaSpec.blocks.image!.attrs, title: { default: null } } } } };
    const editor = createEditor({ schema: createSchema(schema), doc: { blocks: [{ id: "start", type: "paragraph", content: [] }] } });
    expect(stream(`${chart}\n`, { editor }).blocks[0]!.attrs).toMatchObject({ title: "Sales in 2024" });
  });

  test("one undo takes the whole answer out", () => {
    const { editor } = stream(`Before.\n\n${chart}\n\nAfter.\n`, { size: 3 });
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc.blocks.map(({ id }) => id)).toEqual(["start"]);
  });
});

describe("other things the schema doesn't know in a streamed answer", () => {
  test.each<[string, string, string[]]>([
    ["an attr", '<!-- block:paragraph {"mood":"sad"} -->\n\nWords\n\n<!-- /block:paragraph -->', ["Words"]],
    ["a block of text", '<!-- block:poem {"text":true} text -->\n\nRoses\n\n<!-- /block:poem -->', ["Roses"]],
    ["a container", "<!-- block:sidebar -->\n\nOne\n\n- two\n\n<!-- /block:sidebar -->", ["One", "two"]],
    ["a container around a list item", "<!-- block:sidebar -->\n\n<!-- block:list_item -->\n\nOne\n\n<!-- /block:list_item -->\n\n<!-- /block:sidebar -->", ["One"]],
    ["a block with only attrs", '<!-- block:widget {"caption":"Sales by region"} -->', ["Sales by region"]],
    ["a block with nothing to say", '<!-- block:widget {"n":1} -->', []],
    ["an image without an address", '<!-- block:image {"alt":"A chart"} -->', ["A chart"]],
    ["a layout column on its own", '<!-- block:layout_column {"width":0.3} -->\n\nLeft\n\n<!-- /block:layout_column -->', ["Left"]],
    ["a mark and an atom", 'See <span data-mark="glow">this</span> and <span data-atom="emoji" data-attrs=\'{"label":"smile"}\'></span>.', ["See this and smile."]],
    ["an attr named like a built-in", '<!-- block:paragraph {"constructor":1,"__proto__":{"a":1}} -->\n\nWords\n\n<!-- /block:paragraph -->', ["Words"]],
  ])("%s: its text stays, and the rest arrives", (_name, markdown, texts) => {
    for (const size of sizes) {
      const { blocks } = stream(`Before.\n\n${markdown}\n\nAfter.\n`, { size });
      expect(textsOf(blocks), `pieces of ${size}`).toEqual(["Before.", ...texts, "After."]);
    }
  });

  test.each([85, 95, MAX_BLOCK_DEPTH])("a quote %i levels deep, more than the engine takes, keeps its text", (depth) => {
    const { blocks } = stream(`Before.\n\n${"> ".repeat(depth)}deep\n\nAfter.\n`, { size: 50 });
    expect(textsOf(blocks)).toEqual(["Before.", "deep", "After."]);
  });

  test("lists nested deeper than the engine takes keep every item's text", () => {
    const lines = Array.from({ length: 80 }, (_, i) => `${"  ".repeat(i)}- item ${i}`);
    expect(textsOf(stream(`${lines.join("\n")}\n\nAfter.\n`).blocks)).toEqual([...lines.map((_, i) => `item ${i}`), "After."]);
  });
});

describe("a document that refuses what its answer was read for", () => {
  const reading: SchemaSpec = {
    ...defaultSchemaSpec,
    blocks: { ...defaultSchemaSpec.blocks, image: { ...defaultSchemaSpec.blocks.image!, attrs: { ...defaultSchemaSpec.blocks.image!.attrs, title: { default: null } } } },
  };

  test.each<[string, string, string[]]>([
    ["between others", `One\n\n${chart}\n\nTwo\n\nThree\n`, ["One", "A chart", "Two", "Three"]],
    ["in a list's item", `- one\n- two\n\n  ${chart}\n- three\n\nAfter.\n`, ["one", "two", "A chart", "three", "After."]],
    ["in a list's first item", `- one\n\n  ${chart}\n- two\n- three\n\nAfter.\n\n- four\n`, ["one", "A chart", "two", "three", "After.", "four"]],
    ["in a table", `| A | B |\n| --- | --- |\n| ${chart} | b |\n\nAfter.\n`, ["A", "B", "A chart", "b", "After."]],
  ])("gets the block at fault as text: %s", (_name, text, texts) => {
    for (const size of sizes) {
      for (const suggestion of [{}, { asSuggestion: { author: agent } }]) {
        const { blocks } = stream(text, { size, schema: reading, ...suggestion });
        expect(textsOf(blocks).filter((each) => each !== ""), `pieces of ${size}`).toEqual(texts);
      }
    }
  });

  test("a list goes on after an item that had to be text", () => {
    const { blocks } = stream(`- one\n- two\n\n  ${chart}\n- three\n`, { size: 5, schema: reading });
    expect(blocks.map((block) => [block.type, block.children?.length])).toEqual([["bullet_list", 3]]);
  });

  test("still ends when nothing can go in", () => {
    const editor = createEditor({ doc: { blocks: [{ id: "start", type: "paragraph", content: [] }] } });
    const started = startStreamSession({ controller: editor, schema: { ...defaultSchemaSpec, defaultBlock: "line", blocks: { ...defaultSchemaSpec.blocks, line: { kind: "text" } }, topLevel: ["line"] }, at: { after: "start" } });
    if (!started.ok) throw new Error(started.error.message);
    const pushed = started.value.push("One\n\nTwo\n\n");
    expect(!pushed.ok && pushed.error.code).toBe("schema_violation");
    expect(started.value.state).toBe("failed");
    expect(editor.doc.blocks).toHaveLength(1);
  });
});

describe("a streamed answer full of what the schema doesn't know", () => {
  test.each([
    ["images with titles", `${chart}\n\n`.repeat(4_000)],
    ["unknown containers in each other", ("<!-- block:a -->\n\n".repeat(60) + "x\n\n" + "<!-- /block:a -->\n\n".repeat(60)).repeat(80)],
    ["quotes deeper than the engine takes", ("> ".repeat(95) + "x\n\n").repeat(50)],
    ["unknown marks", `${'<span data-mark="glow">x</span> '.repeat(4_000)}\n\n`],
  ])("%s: goes in within the time budget", (_name, text) => {
    const run = () => stream(text, { size: 4_096 });
    run();
    const { ms } = timeFastest(run);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
