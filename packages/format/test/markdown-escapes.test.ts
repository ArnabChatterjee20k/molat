// The Markdown writer escapes what would read as Markdown and nothing else, and a second save changes nothing (#95).
import { readdirSync, readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { Block, Doc, Inline, Mark } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromMarkdown, toMarkdown } from "../src/index.ts";
import { block, doc, p, t, unwrap, withoutIds } from "./docs.ts";
import { schema } from "./schema.ts";

const link: Mark = { type: "link", attrs: { href: "r/c" } };
const heading = (text: string): Block => ({ id: "h1", type: "heading", attrs: { level: 2 }, content: [t(text)] });
const written = (...content: Inline[]): string => toMarkdown(doc(p(...content))).trimEnd();
const reads = (d: Doc, options: { ids: boolean; suggestions?: "markup" }): Doc => unwrap(fromMarkdown(toMarkdown(d, options), schema, { keepReviewMarks: true }));

describe("text that needs no escape is written as typed", () => {
  test.each([
    "Hello! It works (really) - yes: 100%.",
    "See [1] and [Smith, 2020] for more.",
    "[1] Smith, On Notes",
    "It takes ~5 minutes.",
    "Prices exclude VAT*",
    "3 * 4 = 12, and 3 * 5 = 15",
    "Run yes | head, or a || b",
    "| not a table",
    "-5 degrees, --force and -v",
    "+1 from me",
    ":-) hi",
    "=> next",
    "3.14 is close, 2.5.1 is a version",
    "C:\\Users\\ann\\notes",
    "snake_case and my_file.py",
    "a < b && b > c, R&D, 50 & up",
    "#hashtag and C#",
    "f(x) = {a, b}",
    "a [b] c",
    "[!NOTE] in a sentence",
    "It's a `quote",
  ])("%s", (text) => {
    expect(written(t(text))).toBe(text);
    const d = doc(p(t(text)));
    expect(reads(d, { ids: true })).toEqual(d);
  });

  test("next to a mark, and in a heading and a table cell", () => {
    expect(written(t("Done!"), t(" yes", "bold"))).toBe("Done!<strong> yes</strong>");
    expect(toMarkdown(doc(heading("- [ ] 1. Plan!")))).toBe("## - [ ] 1. Plan!\n");
  });
});

describe("text that would read as Markdown is escaped", () => {
  test.each([
    ["*a* and _b_ and ~~c~~", "\\*a\\* and \\_b\\_ and \\~\\~c\\~\\~"],
    ["[a](b) and [a][b]", "[a\\](b) and [a\\][b]"],
    ["[a]: b", "[a\\]: b"],
    ["[ ] task", "\\[ ] task"],
    ["[!NOTE]", "\\[!NOTE]"],
    ["- a", "\\- a"],
    ["1. a", "1\\. a"],
    ["1)", "1\\)"],
    ["# a", "\\# a"],
    ["> a", "\\> a"],
    ["---", "\\---"],
    ["| --- |", "\\| --- |"],
    ["* a", "\\* a"],
    ["a \\* b \\", "a \\\\* b \\\\"],
    ["<b> &amp;", "\\<b> &amp;amp;"],
  ])("%s", (text, markdown) => {
    expect(written(t(text))).toBe(markdown);
    const d = doc(p(t(text)));
    expect(reads(d, { ids: true })).toEqual(d);
  });

  test("a paragraph that starts like a link definition is kept, wherever its `]:` comes from", () => {
    const code: Mark = { type: "code" };
    const contents: Inline[][] = [
      [t("[key: string "), t("]: number", code)],
      [t("[open, "), t("]:", code), { type: "hard_break" }, t("second line")],
      [t("[open"), { type: "hard_break" }, t("a "), t("]: b", code)],
      [t("[a "), { type: "mention", attrs: { id: "]: u", label: "Ann" } }, t(" b")],
      [t("[a "), t("b", { type: "highlight", attrs: { color: "]: c" } }), t(" d")],
      [t("a]: b", link, code)],
      [t("a", link), t(" and "), t("]: b", code)],
    ];
    for (const content of contents) {
      const d = doc(p(...content), p(t("end")));
      expect(reads(d, { ids: true })).toEqual(d);
      expect(withoutIds(reads(d, { ids: false }))).toEqual(withoutIds(d));
    }
    expect(written(...contents[0]!)).toBe("\\[key: string `]: number`");
    expect(written(...contents[6]!)).toBe("[a](r/c) and `]: b`");
  });

  test("what only the text after it makes Markdown", () => {
    expect(written(t("Look!"), t("here", link))).toBe("Look\\![here](r/c)");
    expect(written(t("a [b]", link), t("(c)"))).toBe("[a \\[b\\]](r/c)(c)");
    expect(written(t("[a]"), t("(b)", "bold"))).toBe("[a\\]**(b)**");
    expect(written(t("Rate*"), t("x", "bold"))).toBe("Rate\\***x**");
  });

  test("a heading's last `#` is escaped with ids too, so it stays when the comment is taken out", () => {
    const markdown = toMarkdown(doc(heading("Learn C #")), { ids: true });
    expect(markdown).toMatch(/^## Learn C \\# <!-- b:\S+ -->\n$/);
    expect(unwrap(fromMarkdown(markdown.replace(/ <!--.*-->/, ""), schema)).blocks[0]!.content).toEqual([t("Learn C #")]);
  });
});

describe("this repo's own Markdown", () => {
  const root = new URL("../../../", import.meta.url);
  const folders = ["", "docs/", "docs/backend/", "packages/format/", "packages/engine/", "packages/view/", "packages/elements/", "packages/sync/"];
  const files = folders.flatMap((folder) => {
    try {
      return readdirSync(new URL(folder, root)).filter((name) => name.endsWith(".md")).map((name) => `${folder}${name}`);
    } catch {
      return [];
    }
  });
  const opened = files.map((file) => unwrap(fromMarkdown(readFileSync(new URL(file, root), "utf8"), schema)));

  test("a second save changes nothing", () => {
    expect(files.length).toBeGreaterThan(5);
    for (const d of opened) for (const ids of [true, false]) expect(toMarkdown(reads(d, { ids }), { ids })).toBe(toMarkdown(d, { ids }));
  });

  test("no backslash can be left out", () => {
    const needless: string[] = [];
    let count = 0;
    for (const b of opened.flatMap((d) => d.blocks)) {
      if (b.type === "code_block") continue;
      const markdown = toMarkdown({ blocks: [b] });
      const meaning = JSON.stringify(withoutIds(unwrap(fromMarkdown(markdown, schema))));
      for (const { index } of markdown.matchAll(/\\(?=[!-/:-@[-`{-~])/g)) {
        count++;
        const without = unwrap(fromMarkdown(markdown.slice(0, index) + markdown.slice(index + 1), schema));
        if (JSON.stringify(withoutIds(without)) === meaning) needless.push(markdown.slice(Math.max(0, index - 20), index + 20));
      }
    }
    expect(count).toBeGreaterThan(0);
    expect(needless).toEqual([]);
  });
});

test("a link title with a `\\` before `<!--` hides no suggestion after it (#532)", () => {
  const insertion: Mark = { type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "ann" } } };
  for (const title of ["\\<!-- t", "\\\\<b", "\\` t", "<!-- t"]) {
    const d = doc(p(t("x", { type: "link", attrs: { href: "r/c", title } }), t(" and "), t("new", insertion)));
    expect(reads(d, { ids: true, suggestions: "markup" })).toEqual(d);
  }
});

test("200 KB of spaced `#` as code in a table cell is written within the time budget", () => {
  const cell = (content: Inline[]): Block => block("table_cell", [p(...content)], { column: "col" });
  const table = block("table", [{ id: "col", type: "table_column" }, block("table_row", [cell([t("h")])], { header: true }), block("table_row", [cell([t(" #".repeat(100_000), "code")])])]);
  toMarkdown(doc(table));
  expect(timeFastest(() => toMarkdown(doc(table))).ms).toBeLessThan(timeBudgetMs());
});

test("code with 200,000 runs of backticks is written, as a code block and in the fallback syntax", () => {
  const text = "`a".repeat(200_000);
  for (const attrs of [undefined, { other: 1 }]) {
    const d: Doc = { blocks: [{ id: "c1", type: "code_block", ...(attrs ? { attrs } : {}), content: [{ text: `${text}\n` }] }] };
    expect(toMarkdown(d)).toContain(`\`\`\`\n${text}\n`);
  }
});

// Characters and short texts that make or end Markdown, in runs that meet each other.
const pieces = ["*", "_", "~", "`", "[", "]", "(", ")", "!", "|", ":", "-", "+", "=", "#", ">", "<", "\\", "{", "}", "&", " ", " ", "a", "b1", "1.", "2)", "[ ]", "[x]", "---", "===", "```", "~~~", "](u)", "[a]:", "http://a.b", "&amp;", "{++", "++}", "<b>", "/", '"', "\t", "é", "😀", "."];
const marks: Mark[] = [
  ...["bold", "italic", "strike", "code", "underline"].map((type) => ({ type })),
  link,
  { type: "link", attrs: { href: "r`*_c", title: "\\<!-- `t" } },
  { type: "highlight", attrs: { color: "`*" } },
  { type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "u" } } },
];
const inlineArb: fc.Arbitrary<Inline> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ text: fc.array(fc.constantFrom(...pieces), { minLength: 1, maxLength: 5 }).map((texts) => texts.join("")), mark: fc.option(fc.constantFrom(...marks), { freq: 1 }) }).map(({ text, mark }) => (mark ? { text, marks: [mark] } : { text })) },
  { weight: 1, arbitrary: fc.constant<Inline>({ type: "hard_break" }) },
  { weight: 1, arbitrary: fc.constantFrom(...pieces).map((label): Inline => ({ type: "mention", attrs: { id: "u", label: `${label}a` } })) },
);
/** A start of a paragraph that is a link definition when a later part of it holds the `]:`. */
const definitionArb = fc.tuple(fc.constantFrom<Inline[]>([{ text: "[" }], [{ text: "[a " }], [{ text: "[a" }, { type: "hard_break" }], []), fc.constantFrom<Inline>(
  { text: "]: b", marks: [{ type: "code" }] },
  { text: "a]:", marks: [link, { type: "code" }] },
  { type: "mention", attrs: { id: "]: u", label: "a" } },
  { text: "b", marks: [{ type: "highlight", attrs: { color: "]: c" } }] },
)).map(([start, end]) => [...start, end]);
/** Neighbouring runs with the same marks as one, as every document has them. */
const piecesArb = fc.array(inlineArb, { minLength: 1, maxLength: 4 });
const contentArb = fc.oneof({ weight: 4, arbitrary: piecesArb }, { weight: 1, arbitrary: definitionArb }, { weight: 1, arbitrary: fc.tuple(definitionArb, piecesArb).map(([start, rest]) => [...start, ...rest]) }).map((inlines) =>
  inlines.reduce<Inline[]>((content, inline) => {
    const last = content[content.length - 1];
    if (last && "text" in last && "text" in inline && JSON.stringify(last.marks) === JSON.stringify(inline.marks)) content[content.length - 1] = { ...last, text: `${last.text}${inline.text}` } as Inline;
    else content.push(inline);
    return content;
  }, []),
);
const docArb: fc.Arbitrary<Doc> = fc.tuple(contentArb, contentArb, fc.constantFrom("paragraphs", "heading", "list", "quote", "table")).map(([first, second, shape]) => {
  const cell = (content: Inline[]): Block => ({ id: `c${content === first ? 1 : 2}`, type: "table_cell", attrs: { column: "col" }, children: [{ id: `p${content === first ? 1 : 2}`, type: "paragraph", content }] });
  const paragraphs: Block[] = [{ id: "p1", type: "paragraph", content: first }, { id: "p2", type: "paragraph", content: second }];
  switch (shape) {
    case "heading":
      return { blocks: [{ id: "h1", type: "heading", attrs: { level: 2 }, content: first }, paragraphs[1]!] };
    case "list":
      return { blocks: [{ id: "l1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: paragraphs }] }] };
    case "quote":
      return { blocks: [{ id: "q1", type: "blockquote", children: paragraphs }] };
    case "table":
      return { blocks: [{ id: "t1", type: "table", children: [{ id: "col", type: "table_column" }, { id: "r1", type: "table_row", attrs: { header: true }, children: [cell(first)] }, { id: "r2", type: "table_row", children: [cell(second)] }] }] };
    default:
      return { blocks: paragraphs };
  }
});

test("any text reads back the same, and writing it again gives the same Markdown", () => {
  fc.assert(
    fc.property(docArb, (d) => {
      const withIds = { ids: true, suggestions: "markup" } as const;
      expect(reads(d, withIds)).toEqual(d);
      for (const options of [withIds, { ids: false, suggestions: "markup" } as const]) {
        const markdown = toMarkdown(d, options);
        expect(toMarkdown(reads(d, options), options)).toBe(markdown);
      }
    }),
    { numRuns: propertyRuns() * 3 },
  );
});
