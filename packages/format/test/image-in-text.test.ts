// An image in the middle of a text: it becomes a block at its place, and no words join (#1314).
import { defaultSchemaSpec, type Block } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMarkdownStreamReader, fromHTML, fromMarkdown, toMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const picture = "![a](https://e.com/a.png)";
const tag = `<img src="https://e.com/a.png">`;

/** Blocks as short text: an image as `[image]`, a line break as `/`, a text block that isn't a paragraph with its type. */
function shown(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block): string[] => {
    if (block.type === "image") return ["[image]"];
    const text = (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "/")).join("");
    const own = block.content ? [block.type === "paragraph" ? text : `${block.type}: ${text}`] : [];
    return [...own, ...shown(block.children ?? [])];
  });
}
const read = (markdown: string): readonly Block[] => unwrap(fromMarkdown(markdown, defaultSchemaSpec)).blocks;

/** `markdown` read as a streamed answer that arrives in pieces of `size` characters. */
function readStreamed(markdown: string, size: number): Block[] {
  const reader = createMarkdownStreamReader(defaultSchemaSpec);
  const blocks: Block[] = [];
  for (let at = 0; at <= markdown.length; at += size) {
    const read = reader.push(markdown.slice(at, at + size));
    if (!read.ok) throw new Error(read.error.message);
    blocks.push(...read.value);
  }
  const rest = reader.finish();
  if (!rest.ok) throw new Error(rest.error.message);
  return [...blocks, ...rest.value];
}

const cases: readonly [name: string, markdown: string, expected: string[]][] = [
  ["between two words", `One ${picture} two.`, ["One", "[image]", "two."]],
  ["right against the words", `One${picture}two.`, ["One", "[image]", "two."]],
  ["as a tag", `One ${tag} two.`, ["One", "[image]", "two."]],
  ["on a line of its own", `One\n${picture}\ntwo.`, ["One", "[image]", "two."]],
  ["after a line break", `One  \n${picture} two.`, ["One", "[image]", "two."]],
  ["inside bold text", `**One ${picture} two**`, ["One", "[image]", "two"]],
  ["in a link", `One [${picture}](https://e.com) two`, ["One", "[image]", "two"]],
  ["next to code that ends in a space", `One \`x  \`${picture} two`, ["One x  ", "[image]", "two"]],
  ["two in a row", `One ${picture} ${picture} two`, ["One", "[image]", "[image]", "two"]],
  ["two apart", `One ${picture} two ${picture} three`, ["One", "[image]", "two", "[image]", "three"]],
  ["at the start", `${picture} two`, ["[image]", "two"]],
  ["at the end", `One ${picture}`, ["One", "[image]"]],
  ["in a list item", `- One ${picture} two\n- three`, ["One", "[image]", "two", "three"]],
  ["in a heading", `# One ${picture} two`, ["heading: One", "[image]", "heading: two"]],
  ["in a table cell", `|a|\n|-|\n|One ${picture} two|`, ["a", "One", "[image]", "two"]],
  ["in a table cell, before bold text", `|a|\n|-|\n|One ${picture} **two**|`, ["a", "One", "[image]", "two"]],
];

describe("an image in the middle of a text stays at its place, and no words join", () => {
  test.each(cases)("%s", (_, markdown, expected) => {
    expect(shown(read(markdown))).toEqual(expected);
    for (const size of [1, 7, 1000]) expect(shown(readStreamed(markdown, size))).toEqual(expected);
  });

  test("Markdown and HTML read the same", () => {
    expect(shown(read(`One ${picture} two.`))).toEqual(shown(unwrap(fromHTML(`<p>One ${tag} two.</p>`, defaultSchemaSpec)).blocks));
  });

  test("the text before it keeps the id", () => {
    expect(read(`One ${picture} two <!-- b:x -->`)[0]).toEqual({ id: "x", type: "paragraph", content: [{ text: "One" }] });
  });
});

test("an image in a table cell is still there after the table is written and read again", () => {
  const blocks = read(`|a|\n|-|\n|One ${picture} two|`);
  expect(shown(read(toMarkdown({ blocks })))).toEqual(["a", "One", "[image]", "two"]);
});

describe("words stay apart where something between them is left out", () => {
  test.each([
    ["an image tag without an address", `One <img alt="x"> two`, /^One +two$/],
    ["an image we refuse", `One <img src="javascript:a"> two`, /^One +two$/],
    ["an id comment", "One <!-- b:x --> two", /^One two$/],
    ["an id comment before bold text", "One <!-- b:x --> **two**", /^One two$/],
    ["an id comment right after the word", "One<!-- b:x --> two", /^One two$/],
    ["an id comment right before the word", "One <!-- b:x -->two", /^One two$/],
    ["an id comment at the end of a line", "One <!-- b:x -->\ntwo", /^One two$/],
    ["an id comment at the end", "One <!-- b:x -->", /^One$/],
  ])("%s", (_, markdown, expected) => {
    const texts = shown(read(markdown));
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(expected);
  });
});

test.each([
  ["images between words", `a ![b](c.png) `, 2_600],
  ["images with long blanks around them in bold", `**a${" ".repeat(50)}![b](c.png)${" ".repeat(50)}b** `, 1_300],
  ["line breaks before an image", "<br>", 14_000],
])("%s: about as much as is accepted reads within budget", (_, unit, count) => {
  const markdown = `x ${unit.repeat(count)} ![b](c.png) y`;
  const { ms, value } = timeFastest(() => fromMarkdown(markdown, defaultSchemaSpec));
  expect(ms).toBeLessThan(timeBudgetMs());
  expect(value.ok).toBe(true);
});
