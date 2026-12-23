// Comments and suggestions in the format package: readers drop the three review marks unless asked,
// the writers' options for them, and round trips with the opt-in.
import { defaultSchemaSpec } from "@molat/engine";
import type { Block, Doc, Inline, Mark, SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { markKey, normalizeInlines } from "../src/inline.ts";
import { maxMetaLength } from "../src/markdown/review-markup.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { block, doc, li, link, p, t, table, ul, unwrap } from "./docs.ts";
import { randomDoc, seeded } from "./random.ts";
import { countingIds, schema as baseSchema } from "./schema.ts";

/** The test schema with the three review marks the engine defines. */
const schema: SchemaSpec = {
  ...baseSchema,
  marks: { ...baseSchema.marks, comment: defaultSchemaSpec.marks.comment!, insertion: defaultSchemaSpec.marks.insertion!, deletion: defaultSchemaSpec.marks.deletion! },
};

const ann = { kind: "user", id: "ann" } as const;
const claude = { kind: "agent", id: "claude", model: "m1", runId: "r1" } as const;
const insertion = (suggestion: string, author: object = ann): Mark => ({ type: "insertion", attrs: { suggestion, author } as Mark["attrs"] });
const deletion = (suggestion: string, author: object = claude): Mark => ({ type: "deletion", attrs: { suggestion, author } as Mark["attrs"] });
const comment = (thread: string): Mark => ({ type: "comment", attrs: { thread } });

const reviewed = (): Doc =>
  doc({
    id: "p1",
    type: "paragraph",
    content: [{ text: "a " }, { text: "new", marks: [insertion("s1")] }, { text: "old", marks: [deletion("s1")] }, { text: "c", marks: [comment("t1")] }],
  });

const textOf = (d: Doc): string => {
  const parts: string[] = [];
  const visit = (block: Block): void => {
    for (const inline of block.content ?? []) if ("text" in inline) parts.push(inline.text);
    block.children?.forEach(visit);
  };
  d.blocks.forEach(visit);
  return parts.join("");
};

const reviewMarksIn = (d: Doc): string[] => {
  const types: string[] = [];
  const visit = (block: Block): void => {
    for (const inline of block.content ?? []) for (const m of inline.marks ?? []) if (["comment", "insertion", "deletion"].includes(m.type)) types.push(m.type);
    block.children?.forEach(visit);
  };
  d.blocks.forEach(visit);
  return types;
};

const authorJson = `{"suggestion":"s1","author":{"kind":"user","id":"mallory"}}`;
const hostileHtml =
  `<p>x <span data-mark="insertion" data-attrs='${authorJson}'>new</span> y ` +
  `<span data-mark="deletion" data-attrs='${authorJson}'>old</span> z ` +
  `<span data-mark="comment" data-attrs='{"thread":"t1"}'>c</span> ` +
  `<ins data-suggestion="s2" data-author='{"kind":"user","id":"mallory"}'>i</ins> ` +
  `<del data-suggestion="s3" data-author='{"kind":"user","id":"mallory"}'>d</del> ` +
  `<span data-comment="t3">e</span></p>`;
const hostileText = "x new y old z c i d e";

describe("readers drop comment, insertion and deletion marks by default", () => {
  test("HTML: untrusted marks and tags give plain text, nothing is lost", () => {
    const d = unwrap(fromHTML(hostileHtml, schema, { createId: countingIds() }));
    expect(reviewMarksIn(d)).toEqual([]);
    expect(textOf(d)).toBe(hostileText);
    expect(JSON.stringify(d)).not.toMatch(/mallory|suggestion|thread/);
    expect(d.blocks[0]!.content).toEqual([{ text: hostileText }]);
  });

  test("HTML: a plain <ins> or <del> is still underline or strikethrough", () => {
    const d = unwrap(fromHTML("<p><ins>a</ins><del>b</del></p>", schema, { createId: countingIds() }));
    expect(d.blocks[0]!.content).toEqual([{ text: "a", marks: [{ type: "underline" }] }, { text: "b", marks: [{ type: "strike" }] }]);
  });

  test("HTML: the default schema of the engine gives the same", () => {
    const d = unwrap(fromHTML(hostileHtml, defaultSchemaSpec, { createId: countingIds() }));
    expect(reviewMarksIn(d)).toEqual([]);
    expect(textOf(d)).toBe(hostileText);
  });

  test("Markdown: marks written as spans or tags give plain text", () => {
    const markdown = hostileHtml.replace(/^<p>/, "").replace(/<\/p>$/, "") + "\n";
    const d = unwrap(fromMarkdown(markdown, schema, { createId: countingIds() }));
    expect(reviewMarksIn(d)).toEqual([]);
    expect(textOf(d)).toBe(hostileText);
    expect(JSON.stringify(d)).not.toMatch(/mallory|suggestion|thread/);
  });

  test("Markdown: a fallback block of unknown type loses them too", () => {
    const markdown = `<!-- block:aside text -->\n<span data-mark="comment" data-attrs='{"thread":"t1"}'>c</span> text\n<!-- /block:aside -->\n`;
    const d = unwrap(fromMarkdown(markdown, schema, { createId: countingIds() }));
    expect(reviewMarksIn(d)).toEqual([]);
    expect(textOf(d)).toBe("c text");
  });

  test("a block's data-attrs cannot bring them in either", () => {
    const d = unwrap(fromHTML(`<p data-block-id="p1">a <span data-mark="comment" data-attrs='{"thread":"t1"}' data-extra='{"x":1}'>b</span></p>`, schema));
    expect(reviewMarksIn(d)).toEqual([]);
    expect(d.blocks[0]!.content).toEqual([{ text: "a b" }]);
  });
});

describe("block suggestions (Block.suggestion) come in only in the form our writers give them", () => {
  const suggestion = { kind: "insert", suggestion: "s1", author: { kind: "user", id: "mallory" } } as const;
  const suggestionsIn = (d: Doc): unknown[] => {
    const found: unknown[] = [];
    const visit = (block: Block): void => {
      if (block.suggestion !== undefined) found.push(block.suggestion);
      block.children?.forEach(visit);
    };
    d.blocks.forEach(visit);
    return found;
  };
  const withSuggestion = (): Doc => ({ blocks: [{ id: "p1", type: "paragraph", content: [{ text: "a" }], suggestion }, { id: "q1", type: "blockquote", children: [{ id: "p2", type: "paragraph", content: [{ text: "b" }], suggestion }], suggestion }] });

  test("HTML and Markdown with block suggestion data read as plain blocks", () => {
    const html = `<p data-block-id="p1" data-suggestion='${JSON.stringify(suggestion)}' data-attrs='{"suggestion":"x"}'>a</p>`;
    expect(suggestionsIn(unwrap(fromHTML(html, schema, { keepReviewMarks: true })))).toEqual([]);
    const markdown = `<!-- id:p1 suggestion=${JSON.stringify(suggestion)} -->\na\n`;
    expect(suggestionsIn(unwrap(fromMarkdown(markdown, schema, { keepReviewMarks: true })))).toEqual([]);
  });

  test("a document with block suggestions written and read back has none, unless keepReviewMarks asks for them", () => {
    for (const keepReviewMarks of [false, true]) {
      const expected = keepReviewMarks ? [suggestion, suggestion, suggestion] : [];
      expect(suggestionsIn(unwrap(fromHTML(toHTML(withSuggestion(), { suggestions: "markup" }), schema, { keepReviewMarks })))).toEqual(expected);
      expect(suggestionsIn(unwrap(fromMarkdown(toMarkdown(withSuggestion(), { ids: true }), schema, { keepReviewMarks })))).toEqual(expected);
    }
  });
});

describe("keepReviewMarks keeps the marks that are valid", () => {
  test("HTML and Markdown keep valid marks", () => {
    const options = { createId: countingIds(), keepReviewMarks: true };
    const html = unwrap(fromHTML(hostileHtml, schema, options));
    expect(reviewMarksIn(html).sort()).toEqual(["comment", "comment", "deletion", "deletion", "insertion", "insertion"]);
    expect(textOf(html)).toBe(hostileText);
    const markdown = unwrap(fromMarkdown(hostileHtml.replace(/^<p>/, "").replace(/<\/p>$/, "") + "\n", schema, { ...options, createId: countingIds() }));
    expect(reviewMarksIn(markdown).sort()).toEqual(["comment", "comment", "deletion", "deletion", "insertion", "insertion"]);
  });

  test("a mark with a bad id or author is dropped and its text stays", () => {
    const bad = [
      `<span data-mark="comment" data-attrs='{"thread":"has space"}'>a</span>`,
      `<span data-mark="comment" data-attrs='{"thread":"${"x".repeat(65)}"}'>b</span>`,
      `<span data-mark="comment">c</span>`,
      `<span data-mark="insertion" data-attrs='{"suggestion":"s1","author":{"kind":"user","id":"u","admin":true}}'>d</span>`,
      `<span data-mark="insertion" data-attrs='{"suggestion":"s1","author":{"kind":"root","id":"u"}}'>e</span>`,
      `<span data-mark="deletion" data-attrs='{"suggestion":"s1","author":{"__proto__":{"kind":"user"},"kind":"user","id":"u"}}'>f</span>`,
      `<span data-mark="deletion" data-attrs='{"suggestion":"s1"}'>g</span>`,
      `<ins data-suggestion="s1">h</ins>`,
    ];
    const d = unwrap(fromHTML(`<p>${bad.join(" ")}</p>`, schema, { createId: countingIds(), keepReviewMarks: true }));
    expect(reviewMarksIn(d)).toEqual([]);
    expect(textOf(d)).toBe("a b c d e f g h");
  });
});

describe("toMarkdown with suggestions and comment anchors", () => {
  test("default: the original text, no anchors", () => {
    expect(toMarkdown(reviewed())).toBe("a oldc\n");
    expect(toMarkdown(reviewed(), { suggestions: "original" })).toBe("a oldc\n");
  });

  test("accepted: insertions are text, deletions are gone", () => {
    expect(toMarkdown(reviewed(), { suggestions: "accepted" })).toBe("a newc\n");
  });

  test("markup: both texts with their marks; comment anchors only when asked", () => {
    const suggestions = "{++new++}{>>s:s1 a:user:ann<<}{--old--}{>>s:s1 a:agent:claude m:m1 r:r1<<}";
    expect(toMarkdown(reviewed(), { suggestions: "markup" })).toBe(`a ${suggestions}c\n`);
    expect(toMarkdown(reviewed(), { commentAnchors: true })).toBe("a old{==c==}{>>t:t1<<}\n");
    expect(toMarkdown(reviewed(), { suggestions: "markup", commentAnchors: true })).toBe(`a ${suggestions}{==c==}{>>t:t1<<}\n`);
  });

  test("plain export defaults to the original text and no anchors", () => {
    expect(toMarkdown(reviewed())).toBe(toMarkdown(reviewed(), { suggestions: "original", commentAnchors: false }));
    expect(toMarkdown(reviewed(), { ids: false })).toBe("a oldc\n");
  });

  test("with ids the defaults are markup and anchors; explicit options win", () => {
    const d = reviewed();
    expect(toMarkdown(d, { ids: true })).toBe(toMarkdown(d, { ids: true, suggestions: "markup", commentAnchors: true }));
    const md = toMarkdown(d, { ids: true });
    for (const opener of ["{++", "{--", "{=="]) expect(md).toContain(opener);
    expect(toMarkdown(d, { ids: true, suggestions: "original" })).not.toContain("{++");
    expect(toMarkdown(d, { ids: true, suggestions: "accepted" })).not.toContain("{--");
    expect(toMarkdown(d, { ids: true, commentAnchors: false })).not.toContain("{==");
  });

  test("toMarkdown with ids reads back exactly with keepReviewMarks", () => {
    const d = reviewed();
    expect(unwrap(fromMarkdown(toMarkdown(d, { ids: true }), schema, { keepReviewMarks: true }))).toEqual(d);
  });

  test("a code block with a suggestion is a plain code block unless markup is asked", () => {
    const d = doc({ id: "c1", type: "code_block", content: [{ text: "let a;\n" }, { text: "let b;", marks: [insertion("s1")] }] });
    expect(toMarkdown(d)).toBe("```\nlet a;\n\n```\n");
    expect(toMarkdown(d, { suggestions: "accepted" })).toBe("```\nlet a;\nlet b;\n```\n");
  });
});

describe("the drop matches mark names in any schema", () => {
  test("a custom schema's own comment mark is dropped by default", () => {
    const custom: SchemaSpec = { ...baseSchema, marks: { ...baseSchema.marks, comment: { attrs: { id: {} } } } };
    const html = `<p>a <span data-mark="comment" data-attrs='{"id":"x"}'>b</span></p>`;
    expect(reviewMarksIn(unwrap(fromHTML(html, custom, { createId: countingIds() })))).toEqual([]);
  });
});

describe("toHTML writes review marks as ins, del and span data-comment", () => {
  test("the exact markup", () => {
    expect(toHTML(reviewed(), { suggestions: "markup" })).toBe(
      `<p data-block-id="p1">a <ins data-suggestion="s1" data-author='{"kind":"user","id":"ann"}'>new</ins>` +
        `<del data-suggestion="s1" data-author='{"kind":"agent","id":"claude","model":"m1","runId":"r1"}'>old</del>` +
        `<span data-comment="t1">c</span></p>`,
    );
  });

  test("a mark with other attrs keeps the generic form and still reads back", () => {
    const odd: Doc = doc({ id: "p1", type: "paragraph", content: [{ text: "x", marks: [{ type: "comment", attrs: { thread: "t1", resolved: true } }] }] });
    const html = toHTML(odd);
    expect(html).toContain(`data-mark="comment"`);
    expect(unwrap(fromHTML(html, { ...schema, marks: { ...schema.marks, comment: { attrs: { thread: {}, resolved: { default: false } }, allowsOverlap: true } } }, { keepReviewMarks: true }))).toEqual(odd);
  });
});

/** The test schema's random documents, with review marks added to the text of non-code blocks. */
function randomReviewDoc(random: () => number): Doc {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const authors = [ann, claude, { kind: "system", id: "importer" }, { kind: "user", id: "Ann Lee <<}|{>>`*_" }, { kind: "agent", id: "x", model: "m 2", runId: "r.1" }];
  const choices = (): Mark[] => [comment(pick(["t1", "t2", "t-3"])), insertion(pick(["s1", "s2"]), pick(authors)), deletion(pick(["s1", "s3_"]), pick(authors))];
  const order = Object.keys(schema.marks);
  const rank = (type: string): number => (order.includes(type) ? order.indexOf(type) : order.length);
  // Text that looks like review markup, so the writer's escapes are exercised, also across runs.
  const lookAlikes = ["{", "}", "{+", "{++", "++}", "{--", "--}", "{==", "==}", "{>>", "<<}", "{>>t:t1<<}", "++}{>>s:s1 a:user:ann<<}", "x{"];
  const withLookAlike = (inline: Inline): Inline => ("text" in inline && random() < 0.3 ? { ...inline, text: inline.text + pick(lookAlikes) } : inline);
  const addMarks = (original: Inline): Inline => {
    const inline = withLookAlike(original);
    if (random() > 0.4) return inline;
    const marks = [...(inline.marks ?? [])];
    for (const m of choices()) if (random() < 0.4 && !marks.some((other) => markKey(other) === markKey(m))) marks.push(m);
    marks.sort((a, b) => rank(a.type) - rank(b.type) || markKey(a).localeCompare(markKey(b)));
    return { ...inline, marks };
  };
  const visit = (block: Block): Block => {
    if (block.children) return { ...block, children: block.children.map(visit) };
    if (!block.content || block.type === "code_block") return block;
    return { ...block, content: normalizeInlines(block.content.map(addMarks)) };
  };
  return { blocks: randomDoc(random).blocks.map(visit) };
}

describe("round trips with keepReviewMarks", () => {
  test("JSON → HTML → JSON", () => {
    const d = reviewed();
    expect(unwrap(fromHTML(toHTML(d, { suggestions: "markup" }), schema, { keepReviewMarks: true }))).toEqual(d);
    // Without the opt-in the same HTML reads as plain text.
    expect(textOf(unwrap(fromHTML(toHTML(d, { suggestions: "markup" }), schema)))).toBe("a newoldc");
  });

  test("JSON → Molat Markdown → JSON", () => {
    const d = reviewed();
    const markdown = toMarkdown(d, { ids: true, suggestions: "markup", commentAnchors: true });
    expect(unwrap(fromMarkdown(markdown, schema, { keepReviewMarks: true }))).toEqual(d);
    expect(reviewMarksIn(unwrap(fromMarkdown(markdown, schema)))).toEqual([]);
  });

  test("random documents through HTML", () => {
    const random = seeded(356);
    for (let i = 0; i < propertyRuns(); i++) {
      const d = randomReviewDoc(random);
      const html = toHTML(d, { suggestions: "markup" });
      expect({ html, back: unwrap(fromHTML(html, schema, { keepReviewMarks: true })) }).toEqual({ html, back: d });
    }
  }, 120_000);

  test("random documents through Molat Markdown", () => {
    const random = seeded(357);
    for (let i = 0; i < propertyRuns(); i++) {
      const d = randomReviewDoc(random);
      const markdown = toMarkdown(d, { ids: true, suggestions: "markup", commentAnchors: true });
      expect({ markdown, back: unwrap(fromMarkdown(markdown, schema, { keepReviewMarks: true })) }).toEqual({ markdown, back: d });
    }
  }, 120_000);
});

describe("worst-case input stays within the time budget", () => {
  const budget = timeBudgetMs();
  const ownErrors = ["too_deep", "too_large", "unreadable"];

  /** Reads once to warm up, then times the fastest of three more reads. */
  const timed = <T>(read: () => T): { result: T; ms: number } => {
    read();
    const { ms, value } = timeFastest(read);
    return { result: value, ms };
  };

  const spanOpen = `<span data-mark="insertion" data-attrs='{"suggestion":"s1","author":{"kind":"user","id":"a"}}'>`;
  const insOpen = `<ins data-suggestion="s1" data-author='{"kind":"user","id":"a"}'>`;
  const cases: [string, string][] = [
    ["unclosed span openers", spanOpen.repeat(2400)],
    ["unmatched closers", "</span></ins>".repeat(15_000)],
    ["flat closed marks", `${spanOpen}x</span>`.repeat(2000)],
    ["unclosed ins openers", insOpen.repeat(3000)],
    ["flat closed ins and del", `${insOpen}x</ins><del data-suggestion="s2" data-author='{"kind":"user","id":"a"}'>y</del>`.repeat(1500)],
    ["comment spans with bad ids", `<span data-comment="${"x ".repeat(20)}">z</span>`.repeat(2500)],
    ["authors with huge JSON", `<span data-mark="deletion" data-attrs='{"suggestion":"s1","author":{"kind":"user","id":"${"a".repeat(300)}"}}'>z</span>`.repeat(600)],
  ];

  test.each(cases)("HTML: %s", (_name, input) => {
    expect(input.length).toBeGreaterThan(100_000);
    expect(input.length).toBeLessThan(256 * 1024);
    for (const keepReviewMarks of [false, true]) {
      const { result, ms } = timed(() => fromHTML(input, schema, { keepReviewMarks }));
      expect(ms).toBeLessThan(budget);
      if (!result.ok) expect(ownErrors).toContain(result.error.code);
    }
  });

  test.each(cases)("Markdown: %s", (_name, input) => {
    for (const keepReviewMarks of [false, true]) {
      const { result, ms } = timed(() => fromMarkdown(input, schema, { keepReviewMarks }));
      expect(ms).toBeLessThan(budget);
      if (!result.ok) expect(ownErrors).toContain(result.error.code);
    }
  });

  const suffix = "{>>s:s1 a:user:a<<}";
  const spanCases: [string, string][] = [
    ["unclosed openers", "{++".repeat(60_000)],
    ["suffix openers with no end", "{>>".repeat(60_000)],
    ["unmatched closers with a suffix", `++}${suffix}`.repeat(3500)],
    ["flat valid spans", `{++x++}${suffix}`.repeat(7000)],
    ["flat valid comment anchors", "{==x==}{>>t:t1<<}".repeat(10_000)],
    ["openers and closers of other kinds", `{++x--}${suffix}`.repeat(2500)],
    ["alternating kinds that overlap", `{++a{--b{==c++}${suffix}d--}${suffix}e==}{>>t:t1<<}`.repeat(1200)],
    ["deep nesting past the cap", "{++".repeat(5000) + "x" + `++}${suffix}`.repeat(5000)],
    // Each suffix is one character past what the reader reads; the rest of the length is plain text.
    ["suffixes too long to read", `{++x++}{>>${"y".repeat(maxMetaLength + 1)}<<}`.repeat(40)],
    ["suffixes that hold another start", "{++a++}{>>{>>".repeat(14_000)],
    ["authors that are not JSON", `{++x++}{>>s:s1 a:{${"x".repeat(1900)}<<}`.repeat(95)],
    ["spans in a table row", `| ${`{++x++}${suffix} `.repeat(6000)} |\n| --- |\n`],
  ];

  test.each(spanCases)("Markdown spans: %s", (_name, input) => {
    expect(input.length).toBeGreaterThan(60_000);
    expect(input.length).toBeLessThan(256 * 1024);
    for (const keepReviewMarks of [false, true]) {
      const { result, ms } = timed(() => fromMarkdown(input, schema, { keepReviewMarks }));
      expect(ms).toBeLessThan(budget);
      if (!result.ok) expect(ownErrors).toContain(result.error.code);
    }
  });
});

describe("Molat Markdown spans", () => {
  const roundTrips = (d: Doc): string => {
    const markdown = toMarkdown(d, { ids: true });
    expect({ markdown, back: unwrap(fromMarkdown(markdown, schema, { keepReviewMarks: true })) }).toEqual({ markdown, back: d });
    return markdown;
  };
  const read = (markdown: string, keepReviewMarks = true): Doc => unwrap(fromMarkdown(markdown, schema, { keepReviewMarks, createId: countingIds() }));
  const contentOf = (markdown: string): readonly Inline[] => read(markdown).blocks[0]!.content!;

  test("the exact syntax, with the compact and the JSON author forms", () => {
    const written = (author: object): string => toMarkdown(doc(p(t("x", insertion("s1", author)))), { suggestions: "markup" });
    expect(written(ann)).toBe("{++x++}{>>s:s1 a:user:ann<<}\n");
    expect(written({ kind: "agent", id: "claude", model: "m-1", runId: "r.1" })).toBe("{++x++}{>>s:s1 a:agent:claude m:m-1 r:r.1<<}\n");
    expect(written({ kind: "user", id: "Ann Lee" })).toBe(`{++x++}{>>s:s1 a:{"kind":"user","id":"Ann Lee"}<<}\n`);
    expect(written({ kind: "user", id: "a<<}|{>>b" })).toBe(`{++x++}{>>s:s1 a:{"kind":"user","id":"a\\u003c\\u003c}\\u007c{\\u003e\\u003eb"}<<}\n`);
    expect(toMarkdown(doc(p(t("x", deletion("s2", ann)))), { suggestions: "markup" })).toBe("{--x--}{>>s:s2 a:user:ann<<}\n");
    expect(toMarkdown(doc(p(t("x", comment("t-1")))), { commentAnchors: true })).toBe("{==x==}{>>t:t-1<<}\n");
  });

  test("both author forms read back, and so do hand-written ones", () => {
    const authors = [ann, claude, { kind: "user", id: "Ann Lee" }, { kind: "user", id: "a<<}|{>>b`*_" }, { kind: "system", id: "x", model: "m 2" }];
    for (const author of authors) {
      roundTrips(doc(p(t("x", insertion("s1", author)), t("y", deletion("s2", author)))));
    }
    const handwritten = contentOf(`{++x++}{>>s:s1 a:{"kind":"agent", "id":"c"}<<}\n`);
    expect(handwritten).toEqual([{ text: "x", marks: [insertion("s1", { kind: "agent", id: "c" })] }]);
  });

  test("marks spanning bold text and links", () => {
    const d = doc(
      p(
        t("see ", insertion("s1")),
        t("docs", link("https://x.dev"), insertion("s1")),
        t(" and ", insertion("s1")),
        t("bold", "bold", comment("t1"), insertion("s1")),
        t(" end", comment("t1")),
        t(" then ", deletion("s2", ann)),
        t("it", "italic", "strike", deletion("s2", ann)),
      ),
    );
    roundTrips(d);
    expect(toMarkdown(doc(p(t("a ", insertion("s1")), t("b", "bold", insertion("s1")), t(" c", insertion("s1")))), { suggestions: "markup" })).toBe("{++a **b** c++}{>>s:s1 a:user:ann<<}\n");
  });

  /** A two-by-two table whose cells carry a comment, an insertion and a deletion. */
  const markedTable = (): Block => {
    const base = table(["H", "I"], ["a", "b"]);
    const [firstColumn, secondColumn, head, body] = base.children!;
    const withContent = (cell: Block, content: Inline[]): Block => ({ ...cell, children: [{ ...cell.children![0]!, content }] });
    return {
      ...base,
      children: [
        firstColumn!,
        secondColumn!,
        { ...head!, children: [withContent(head!.children![0]!, [t("H", comment("t2"))]), head!.children![1]!] },
        { ...body!, children: [withContent(body!.children![0]!, [t("a", insertion("s4"))]), withContent(body!.children![1]!, [t("b | b", deletion("s5", ann))])] },
      ],
    };
  };

  test("marks in lists, quotes and tables", () => {
    const d = doc(
      block("blockquote", [p(t("quoted ", insertion("s1")), t("x", deletion("s2", ann)))]),
      ul(li(p(t("item "), t("one", comment("t1")))), li(p(t("two", insertion("s3"))))),
      markedTable(),
    );
    roundTrips(d);
  });

  test("a span holds a hard break, and starts or ends a line", () => {
    roundTrips(doc(p(t("a", insertion("s1")), { type: "hard_break", marks: [insertion("s1")] }, t("b", insertion("s1")), { type: "hard_break" }, t("c", comment("t1")))));
  });

  test("text that looks like review markup is escaped and reads back as written", () => {
    expect(toMarkdown(doc(p(t("a {>> b {++ c"))))).toBe("a \\{>> b {++ c\n");
    roundTrips(doc(p(t("lone {", insertion("s1")), t(" and ++} {>>t:t1<<} {== {++ {-", comment("t2")), t(" {--x--}{>>s:s1 a:user:ann<<}"))));
    const link1 = doc(p(t("{++ here {>>", link("https://x.dev/{++a{>>b"), insertion("s1"))));
    roundTrips(link1);
  });

  test("without keepReviewMarks the spans read as their text", () => {
    const markdown = toMarkdown(reviewed(), { suggestions: "markup", commentAnchors: true });
    const d = read(markdown, false);
    expect(reviewMarksIn(d)).toEqual([]);
    expect(textOf(d)).toBe("a newoldc");
    expect(d.blocks[0]!.content).toEqual([{ text: "a newoldc" }]);
    // The markup is not part of the text with the opt-in either.
    expect(textOf(read(markdown))).toBe("a newoldc");
  });

  test("anything that is not a whole valid span is text", () => {
    const lines = [
      "a {++x++} b",
      "{++x ++}{>>s:s1<<}",
      "{++x++}{>>s:bad id a:user:ann<<}",
      `{++x++}{>>s:${"y".repeat(65)} a:user:ann<<}`,
      "{++x++}{>>s:s1 a:root:ann<<}",
      "{--x--}{>>t:t1<<}",
      "{==x==}{>>s:s1 a:user:ann<<}",
      "{==x==}{>>t:bad id<<}",
      `{--x--}{>>s:s1 a:{"kind":"user","id":"u","admin":true}<<}`,
      `{--x--}{>>s:s1 a:{"kind":"user"}<<}`,
      "{==x==} {>>t:t1<<}",
      "{==x++}{>>t:t1<<}",
      "++}{>>s:s1 a:user:ann<<} {--x",
    ];
    const markdown = lines.join("\n\n") + "\n";
    const d = read(markdown);
    expect(reviewMarksIn(d)).toEqual([]);
    expect(textOf(d)).toBe(lines.join(""));
    expect(textOf(read(markdown, false))).toBe(lines.join(""));
  });

  test("code, escapes and HTML hold no spans", () => {
    const code = contentOf("`{==a==}{>>t:t1<<}`\n");
    expect(code).toEqual([{ text: "{==a==}{>>t:t1<<}", marks: [{ type: "code" }] }]);
    expect(reviewMarksIn(read("\\{==a==}{>>t:t1<<}\n"))).toEqual([]);
    expect(textOf(read("\\{==a==}{>>t:t1<<}\n"))).toBe("{==a==}{>>t:t1<<}");
    const fence = read("```\n{==a==}{>>t:t1<<}\n```\n");
    expect(textOf(fence)).toBe("{==a==}{>>t:t1<<}");
    expect(reviewMarksIn(read(`<span title="{==a">b</span>==}{>>t:t1<<}\n`))).toEqual([]);
  });

  test("spans of one kind nest, spans of different kinds overlap, and unmatched openers stay text", () => {
    expect(contentOf("{++a{--b++}{>>s:s1 a:user:ann<<}c--}{>>s:s2 a:user:ann<<}\n")).toEqual([
      { text: "a", marks: [insertion("s1")] },
      { text: "b", marks: [insertion("s1"), deletion("s2", ann)] },
      { text: "c", marks: [deletion("s2", ann)] },
    ]);
    expect(contentOf("{++a{++b++}{>>s:s2 a:user:ann<<}c++}{>>s:s1 a:user:ann<<}\n")).toEqual([
      { text: "a", marks: [insertion("s1")] },
      { text: "b", marks: [insertion("s1"), insertion("s2")] },
      { text: "c", marks: [insertion("s1")] },
    ]);
    // A closer takes the nearest opener of its kind: the first one stays text.
    expect(contentOf("{++a {++b++}{>>s:s1 a:user:ann<<} c\n")).toEqual([{ text: "{++a " }, { text: "b", marks: [insertion("s1")] }, { text: " c" }]);
    // A span is within one paragraph.
    expect(textOf(read("{++a\n\nb++}{>>s:s1 a:user:ann<<}\n"))).toBe("{++ab++}{>>s:s1 a:user:ann<<}");
  });

  test("more than 200 openers are read without failing; the rest stay text", () => {
    const input = "{++".repeat(300) + "x" + "++}{>>s:s1 a:user:ann<<}".repeat(300) + "\n";
    for (const keepReviewMarks of [false, true]) {
      const d = read(input, keepReviewMarks);
      expect(textOf(d)).toBe("{++".repeat(100) + "x" + "++}{>>s:s1 a:user:ann<<}".repeat(100));
    }
  });

  test("a stand-in look-alike in the text is text", () => {
    const text = "a \u2E2E\u{F0000}\u2E2E b";
    expect(textOf(read(`{++x++}{>>s:s1 a:user:ann<<} ${text}\n`))).toBe(`x ${text}`);
  });
});
