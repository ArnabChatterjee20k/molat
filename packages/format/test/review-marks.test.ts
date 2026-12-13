// Comments and suggestions in the format package: readers drop the three review marks unless asked,
// the writers' options for them, and round trips with the opt-in.
import { defaultSchemaSpec } from "@molat/engine";
import type { Block, Doc, Inline, Mark, SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { markKey, normalizeInlines } from "../src/inline.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { doc, unwrap } from "./docs.ts";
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

describe("block suggestions (Block.suggestion) never come in through a reader", () => {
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

  test("a document with block suggestions written and read back has none, even with keepReviewMarks", () => {
    for (const keepReviewMarks of [false, true]) {
      expect(suggestionsIn(unwrap(fromHTML(toHTML(withSuggestion()), schema, { keepReviewMarks })))).toEqual([]);
      expect(suggestionsIn(unwrap(fromMarkdown(toMarkdown(withSuggestion(), { ids: true }), schema, { keepReviewMarks })))).toEqual([]);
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
    const markup = toMarkdown(reviewed(), { suggestions: "markup" });
    expect(markup).toContain(`data-mark="insertion"`);
    expect(markup).toContain(`data-mark="deletion"`);
    expect(markup).not.toContain("comment");
    const withAnchors = toMarkdown(reviewed(), { commentAnchors: true });
    expect(withAnchors).toContain(`data-mark="comment"`);
    expect(withAnchors).not.toContain("insertion");
    expect(toMarkdown(reviewed(), { suggestions: "markup", commentAnchors: true })).toContain(`"thread":"t1"`);
  });

  test("plain export defaults to the original text and no anchors", () => {
    expect(toMarkdown(reviewed())).toBe(toMarkdown(reviewed(), { suggestions: "original", commentAnchors: false }));
    expect(toMarkdown(reviewed(), { ids: false })).toBe("a oldc\n");
  });

  test("with ids the defaults are markup and anchors; explicit options win", () => {
    const d = reviewed();
    expect(toMarkdown(d, { ids: true })).toBe(toMarkdown(d, { ids: true, suggestions: "markup", commentAnchors: true }));
    const md = toMarkdown(d, { ids: true });
    for (const name of ["insertion", "deletion", "comment"]) expect(md).toContain(`data-mark="${name}"`);
    expect(toMarkdown(d, { ids: true, suggestions: "original" })).not.toContain("insertion");
    expect(toMarkdown(d, { ids: true, suggestions: "accepted" })).not.toContain("deletion");
    expect(toMarkdown(d, { ids: true, commentAnchors: false })).not.toContain(`data-mark="comment"`);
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
    expect(toHTML(reviewed())).toBe(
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
  const authors = [ann, claude, { kind: "system", id: "importer" }];
  const choices = (): Mark[] => [comment(pick(["t1", "t2", "t-3"])), insertion(pick(["s1", "s2"]), pick(authors)), deletion(pick(["s1", "s3_"]), pick(authors))];
  const order = Object.keys(schema.marks);
  const rank = (type: string): number => (order.includes(type) ? order.indexOf(type) : order.length);
  const addMarks = (inline: Inline): Inline => {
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
    expect(unwrap(fromHTML(toHTML(d), schema, { keepReviewMarks: true }))).toEqual(d);
    // Without the opt-in the same HTML reads as plain text.
    expect(textOf(unwrap(fromHTML(toHTML(d), schema)))).toBe("a newoldc");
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
      const html = toHTML(d);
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
});
