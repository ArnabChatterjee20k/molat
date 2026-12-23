// Pending suggestions on blocks in Molat Markdown and HTML (SPEC.md §9): written with "markup", read back only with
// `keepReviewMarks` and only when valid.
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { createEditor, defaultSchema, defaultSchemaSpec as schema, findBlockSuggestions, hasChangedSinceMarked, withoutFormerPlaces } from "@molat/engine";
import type { Block, BlockSuggestion, Doc } from "@molat/engine";
import { handmadeSuggestedDocs } from "../../../test-support/handmade-suggestions.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const author = { kind: "user", id: "ann" } as const;
const suggestion = (kind: BlockSuggestion["kind"], more: Partial<BlockSuggestion> = {}): BlockSuggestion => ({ kind, suggestion: "s1", author, ...more });
const p = (id: string, more: Partial<Block> = {}): Block => ({ id, type: "paragraph", content: [{ text: id }], ...more });
const keep = { keepReviewMarks: true } as const;

const formats = [
  ["Markdown", (doc: Doc) => toMarkdown(doc, { ids: true }), fromMarkdown],
  ["Markdown without ids", (doc: Doc) => toMarkdown(doc, { suggestions: "markup" }), fromMarkdown],
  ["HTML", (doc: Doc) => toHTML(doc, { suggestions: "markup" }), fromHTML],
] as const;


// Every place a block's comment can stand, with a suggestion on each block, containers included.
const cell = (id: string, column: string, more: Partial<Block> = {}): Block => ({ id, type: "table_cell", attrs: { column }, children: [p(`${id}p`, { suggestion: suggestion("split", { from: "a" }) })], ...more });
const places: Doc = {
  blocks: [
    { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "Title #" }], suggestion: suggestion("set", { previous: { blockType: "paragraph" } }) },
    p("empty", { content: [], suggestion: suggestion("insert") }),
    { id: "code", type: "code_block", content: [{ text: "let a;\n" }], suggestion: suggestion("insert") },
    { id: "ts", type: "code_block", attrs: { language: "ts" }, content: [{ text: "```" }], suggestion: suggestion("remove", { contentHash: "b1-00000000000000" }) },
    { id: "rule", type: "horizontal_rule", suggestion: suggestion("insert") },
    { id: "img", type: "image", attrs: { src: "https://example.com/a.png" }, suggestion: suggestion("remove") },
    { id: "l", type: "bullet_list", suggestion: suggestion("insert", { holdsKept: true }), children: [{ id: "i", type: "list_item", suggestion: suggestion("insert", { suggestion: "s2" }), children: [p("ip", { suggestion: suggestion("move", { from: "spot", previous: { blockType: "heading", attrs: { level: 3 } } }) })] }] },
    { id: "tasks", type: "task_list", children: [{ id: "task", type: "task_item", attrs: { checked: true }, suggestion: suggestion("insert"), children: [p("taskp")] }] },
    {
      id: "t",
      type: "table",
      suggestion: suggestion("insert"),
      children: [
        { id: "c1", type: "table_column" },
        { id: "c2", type: "table_column" },
        { id: "r1", type: "table_row", attrs: { header: true }, suggestion: suggestion("insert"), children: [cell("x1", "c1", { suggestion: suggestion("insert") }), cell("x2", "c2")] },
        { id: "r2", type: "table_row", children: [cell("y1", "c1"), cell("y2", "c2", { children: [p("y2p", { content: [], suggestion: suggestion("insert") })] })] },
      ],
    },
    { id: "note", type: "note", attrs: { tone: "calm" }, extra: { k: 1 }, content: [{ text: "Noted" }], suggestion: suggestion("insert") },
    { id: "card", type: "card", suggestion: suggestion("insert") },
    { id: "q", type: "blockquote", suggestion: suggestion("remove"), children: [p("spot", { content: [], suggestion: suggestion("remove", { moved: "ip" }) }), p("a")] },
  ],
};

/** Everything that means something where a comment can stand. */
const awkward = "a--b --> <!-- \"q\" \\ \\\" | ` ``` &amp; &#62; {>>x<<} \n é \u2028 😀";

/** The document as a reader gives it: a heading of level 1, the default, has no attrs. */
const withoutDefaults = (doc: Doc): Doc => ({ blocks: doc.blocks.map(({ attrs, ...block }) => ({ ...block, ...(attrs && !(block.type === "heading" && attrs.level === 1) ? { attrs } : {}) })) });

describe.each([formats[0], formats[2]])("%s with markup", (_name, write, read) => {
  test.each(suggestedEdits)("reads back exactly: %s", (_edit, suggested) => {
    expect(unwrap(read(write(suggested), schema, keep))).toEqual(withoutDefaults(suggested));
  });

  test("reads back exactly wherever the block stands", () => {
    expect(unwrap(read(write(places), schema, keep))).toEqual(places);
  });

  test("reads back exactly with any text in it, and with what a newer version adds", () => {
    const people = [{ kind: "agent", id: awkward, model: awkward, runId: awkward } as const, author];
    for (const by of people) {
      const odd = [
        suggestion("set", { author: by, previous: { blockType: awkward, attrs: { title: awkward, deep: [{ x: [awkward, 1, null] }] } } }),
        { kind: "highlight", note: awkward } as unknown as BlockSuggestion,
        { ...suggestion("insert", { author: by }), later: { note: awkward } } as BlockSuggestion,
      ];
      for (const one of odd) {
        const [table] = places.blocks.filter(({ id }) => id === "t");
        const doc: Doc = { blocks: [p("a", { suggestion: one }), { id: "f", type: "code_block", content: [{ text: "x" }], suggestion: one }, { id: "n", type: "note", content: [], suggestion: one }, { ...table!, suggestion: one }] };
        expect(unwrap(read(write(doc), schema, keep))).toEqual(doc);
      }
    }
  });

  test("reads back exactly for any suggestion on any block", () => {
    fc.assert(
      fc.property(handmadeSuggestedDocs(), (doc) => {
        expect(unwrap(read(write(doc), schema, keep))).toEqual(doc);
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe.each(formats)("%s with markup, after blocks were suggested for removal", (_name, write, read) => {
  test("doesn't say they changed, though it leaves out attrs with their default value (#857)", () => {
    const link = { type: "link", attrs: { href: "https://example.com/", title: null } };
    const heading: Block = { id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "See " }, { text: "this", marks: [link] }] };
    const list: Block = { id: "l", type: "ordered_list", attrs: { start: 1 }, children: [{ id: "i", type: "list_item", children: [{ id: "code", type: "code_block", attrs: { language: null }, content: [{ text: "x" }] }] }] };
    const editor = createEditor({ doc: { blocks: [heading, { id: "q", type: "blockquote", children: [{ ...heading, id: "qh" }] }, list, p("z")] }, actor: author });
    editor.run("setSuggesting", { on: true });
    expect(editor.apply({ ops: ["h", "q", "l"].map((blockId) => ({ type: "remove_block", blockId })), actor: author }).ok).toBe(true);
    const reread = unwrap(read(write(editor.doc), schema, keep));
    expect(reread.blocks[0]!.attrs).toBeUndefined();
    expect(reread.blocks.map((block) => [block.type, block.suggestion?.kind, hasChangedSinceMarked(block, defaultSchema)])).toEqual([["heading", "remove", false], ["blockquote", "remove", false], ["ordered_list", "remove", false], ["paragraph", undefined, false]]);
  });
});

/** The document without suggestions on blocks and without the empty blocks that keep a former place. */
const asItStands = (doc: Doc): Doc => ({
  blocks: withoutFormerPlaces(doc).blocks.map(function plain({ suggestion: _dropped, ...block }): Block {
    return block.children ? { ...block, children: block.children.map(plain) } : block;
  }),
});

describe.each(formats)("%s with markup, read by default", (_name, write, read) => {
  test("has no suggestion on any block, and every block but those that keep a former place", () => {
    const names = (doc: Doc) => JSON.parse(JSON.stringify(doc.blocks, (key, value: unknown) => (key === "id" || key === "column" ? undefined : value))) as unknown;
    expect(findBlockSuggestions(unwrap(read(write(places), schema)))).toEqual([]);
    expect(names(unwrap(read(write(places), schema)))).toEqual(names(asItStands(places)));
  });
});

test("Markdown without ids names only the blocks a suggestion needs, and still reads back what is suggested", () => {
  const doc: Doc = { blocks: [p("one"), p("two"), p("three", { suggestion: suggestion("split", { from: "two" }) })] };
  const markdown = toMarkdown(doc, { suggestions: "markup" });
  expect(markdown).toBe('one\n\ntwo <!-- b:two -->\n\nthree <!-- b:three suggestion:{"kind":"split","suggestion":"s1","author":{"kind":"user","id":"ann"},"from":"two"} -->\n');
  expect(unwrap(fromMarkdown(markdown, schema, keep)).blocks.slice(1)).toEqual(doc.blocks.slice(1));
});

test("a list's comment says which of the blocks it names each suggestion is on", () => {
  const doc: Doc = { blocks: [{ id: "l", type: "bullet_list", suggestion: { kind: "insert", suggestion: "s1", author }, children: [{ id: "i", type: "list_item", children: [p("a")] }] }] };
  expect(toMarkdown(doc, { ids: true })).toBe('- a <!-- b:l/i/a suggestion^2:{"kind":"insert","suggestion":"s1","author":{"kind":"user","id":"ann"}} -->\n');
});

test("nothing is written for them without markup", () => {
  const newer = { blocks: [p("a", { suggestion: { kind: "highlight" } as unknown as BlockSuggestion }), p("b", { suggestion: suggestion("insert") })] };
  for (const suggestions of ["original", "accepted"] as const) {
    for (const text of [toMarkdown(newer, { suggestions }), toMarkdown(newer, { ids: true, suggestions }), toHTML(newer, { suggestions })]) expect(text).not.toContain("suggestion");
  }
});

describe("suggestions that aren't valid are dropped, and their blocks stay", () => {
  const good = suggestion("insert");
  const bad: readonly unknown[] = [
    { ...good, author: { kind: "root", id: "u" } },
    { ...good, author: { ...author, admin: true } },
    { ...good, suggestion: "has space" },
    { ...good, from: "x" },
    { kind: "split", suggestion: "s1", author },
    { kind: "set", suggestion: "s1", author, previous: { blockType: "image", attrs: { src: "javascript:alert(1)" } } },
    [],
    {},
  ];
  test.each(bad.map((value) => [JSON.stringify(value)]))("%s", (json) => {
    const markdown = `text <!-- b:a suggestion:${json} -->\n`;
    const html = `<p data-block-id="a" data-block-suggestion='${json}'>text</p>`;
    for (const doc of [unwrap(fromMarkdown(markdown.replace(":[]", ":{}"), schema, keep)), unwrap(fromHTML(html, schema, keep))]) expect(doc).toEqual({ blocks: [p("a", { content: [{ text: "text" }] })] });
  });

  test("the JSON may hold names that mean something to a plain object", () => {
    const json = '{"kind":"insert","suggestion":"s1","author":{"kind":"user","id":"u"},"__proto__":{"x":1}}';
    expect(unwrap(fromMarkdown(`a <!-- b:a suggestion:${json} -->\n`, schema, keep)).blocks[0]!.suggestion).toBeUndefined();
  });
});

describe("hostile comments read within the time budget", () => {
  const size = 200_000;
  const one = `suggestion:${JSON.stringify(suggestion("insert"))}`;
  const inputs: readonly (readonly [string, string])[] = [
    ["many levels in one comment", `a <!-- b:a ${Array.from({ length: 999 }, (_, i) => one.replace(":", `^${i + 1}:`)).join(" ")} -->\n`],
    ["one level many times", `a <!-- b:a ${`${one} `.repeat(size / one.length)}-->\n`],
    ["a comment on every line", `a <!-- b:a ${one} -->\n\n`.repeat(size / 110)],
    ["many comments in one paragraph", `a <!-- b:a ${one} --> `.repeat(size / 110)],
    ["JSON that doesn't close", `a <!-- b:a suggestion:{${'"a":{'.repeat(size / 5)} -->\n`],
    ["deep JSON", `a <!-- b:a suggestion:{"kind":"insert","x":${"[".repeat(size / 2)}${"]".repeat(size / 2)}} -->\n`],
    ["spaces", `a <!-- b:a ${" ".repeat(size)}x -->\n`],
    ["spaces before the ids", `a <!--${" ".repeat(size)}x -->\n`],
    ["a long path", `a <!-- b:${"a / ".repeat(size / 4)}! -->\n`],
    ["fallback openers", `<!-- block:note b:a ${one} -->\n\n`.repeat(size / 120)],
    ["former places around many blocks", `${"> ".repeat(90)}a <!-- b:a ${Array.from({ length: 90 }, (_, i) => `suggestion^${i + 1}:${JSON.stringify(suggestion("remove", { moved: "x" }))}`).join(" ")} -->\n${`${"> ".repeat(90)}\n${"> ".repeat(90)}b\n`.repeat(size / 400)}`],
    ["quotes in quotes", `${"> ".repeat(90)}a <!-- b:a ${one.replace(":", "^99:")} -->\n\n`.repeat(size / 600)],
  ];
  test.each(inputs.flatMap(([name, text]) => [[name, text, true] as const, [`${name}, dropped`, text, false] as const]))("%s", (_name, text, keepReviewMarks) => {
    const read = () => fromMarkdown(text, schema, { keepReviewMarks, maxLength: 1_000_000, maxWork: 10_000_000 });
    const result = read();
    if (!result.ok) expect(["too_large", "too_deep"]).toContain(result.error.code);
    expect(timeFastest(read).ms).toBeLessThan(timeBudgetMs());
  });

  test("HTML", () => {
    const deep = `{"kind":"insert","x":${"[".repeat(size / 2)}${"]".repeat(size / 2)}}`;
    const html = `<p data-block-suggestion='${deep}'>a</p>${`<p data-block-id="a" data-block-suggestion='${JSON.stringify(suggestion("insert"))}'>a</p>`.repeat(size / 120)}`;
    const read = () => fromHTML(html, schema, { ...keep, maxLength: 1_000_000 });
    expect(unwrap(read()).blocks[0]!.suggestion).toBeUndefined();
    expect(timeFastest(read).ms).toBeLessThan(timeBudgetMs());
  });
});
