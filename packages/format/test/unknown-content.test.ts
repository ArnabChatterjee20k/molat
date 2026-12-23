// Content the schema doesn't know, and `extra` fields, survive every format's round trip (#123).
import { describe, expect, test } from "vitest";
import { createSchema, MAX_ATTR_NESTING, MAX_ATTR_VALUES, MAX_BLOCK_DEPTH, MAX_NESTING } from "@molat/engine";
import type { Block, Doc, JsonValue, SchemaSpec } from "@molat/engine";
import { loadInEditor } from "../../../test-support/editor-load.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown, validateDoc } from "../src/index.ts";
import { unwrap } from "./docs.ts";
import { randomDocWithUnknown, seeded } from "./random.ts";
import { countingIds, schema } from "./schema.ts";

const engineSchema = createSchema(schema);

/** Runs `roundTrip` on random documents with unknown content; fails with the first one that changes. */
function expectRoundTrips(seed: number, roundTrip: (d: Doc) => { written: string; back: Doc }): void {
  const random = seeded(seed);
  for (let i = 0; i < propertyRuns(); i++) {
    const d = randomDocWithUnknown(random);
    // The generator only makes documents the engine loads.
    expect(loadInEditor(d, engineSchema).ok).toBe(true);
    const { written, back } = roundTrip(d);
    if (JSON.stringify(back) !== JSON.stringify(d)) expect({ written, back }).toEqual({ written, back: d });
  }
}

describe("random documents with unknown content and extra fields round-trip", () => {
  test("through JSON", () => {
    expectRoundTrips(123, (d) => {
      const written = JSON.stringify(d);
      return { written, back: unwrap(validateDoc(JSON.parse(written), schema)) };
    });
  }, 120_000);

  test("through Molat Markdown", () => {
    expectRoundTrips(124, (d) => {
      const written = toMarkdown(d, { ids: true });
      return { written, back: unwrap(fromMarkdown(written, schema)) };
    });
  }, 120_000);

  test("through HTML", () => {
    expectRoundTrips(125, (d) => {
      const written = toHTML(d);
      return { written, back: unwrap(fromHTML(written, schema)) };
    });
  }, 120_000);
});

describe("the forms unknown content and extra fields are written in", () => {
  const d: Doc = {
    blocks: [
      { id: "a1", type: "aside", attrs: { tone: "info" }, extra: { rev: 2 }, content: [{ text: "hi ", extra: { by: "ann" } }, { type: "spark", attrs: { label: "S" }, extra: { n: 1 } }, { text: "x", marks: [{ type: "glow", extra: { k: "v" } }] }] },
      { id: "b1", type: "x-box", children: [] },
      { id: "c1", type: "my embed", attrs: { url: "https://e.x/?a=1&b=-->" } },
      { id: "p1", type: "paragraph", extra: { pinned: true }, content: [{ text: "bold", marks: [{ type: "bold", extra: { since: 3 } }] }] },
    ],
  };

  test("Markdown: the fallback comment marks text blocks and carries extra; marks, atoms and runs carry data-extra", () => {
    expect(toMarkdown(d, { ids: true })).toBe(
      [
        `<!-- block:aside text b:a1 {"tone":"info"} extra:{"rev":2} -->`,
        `<span data-extra='{"by":"ann"}'>hi </span><span data-atom="spark" data-attrs='{"label":"S"}' data-extra='{"n":1}'>S</span><span data-mark="glow" data-extra='{"k":"v"}'>x</span>`,
        `<!-- /block:aside -->`,
        ``,
        `<!-- block:x-box b:b1 -->`,
        `<!-- /block:x-box -->`,
        ``,
        `<!-- block:"my embed" b:c1 {"url":"https://e.x/?a=1&b=--\\u003e"} /-->`,
        ``,
        `<!-- block:paragraph text b:p1 extra:{"pinned":true} -->`,
        `<strong data-extra='{"since":3}'>bold</strong>`,
        `<!-- /block:paragraph -->`,
        ``,
      ].join("\n"),
    );
  });

  test("HTML: data-type with the element saying the shape, data-container on an empty container, data-extra everywhere", () => {
    expect(toHTML(d)).toBe(
      `<p data-block-id="a1" data-type="aside" data-attrs='{"tone":"info"}' data-extra='{"rev":2}'><span data-extra='{"by":"ann"}'>hi </span><span data-atom="spark" data-attrs='{"label":"S"}' data-extra='{"n":1}'>S</span><span data-mark="glow" data-extra='{"k":"v"}'>x</span></p>` +
        `<div data-block-id="b1" data-type="x-box" data-container></div>` +
        `<div data-block-id="c1" data-type="my embed" data-attrs='{"url":"https://e.x/?a=1&amp;b=-->"}'></div>` +
        `<p data-block-id="p1" data-extra='{"pinned":true}'><strong data-extra='{"since":3}'>bold</strong></p>`,
    );
  });

  test("both read back to the same document", () => {
    expect(unwrap(fromMarkdown(toMarkdown(d, { ids: true }), schema))).toEqual(d);
    expect(unwrap(fromHTML(toHTML(d), schema))).toEqual(d);
  });

  test("a block type cannot end the Markdown comment early", () => {
    const tricky: Doc = { blocks: [{ id: "t1", type: "x --><img src=x onerror=alert(1)><!--", content: [] }] };
    const markdown = toMarkdown(tricky, { ids: true });
    // Each comment ends only at the end of its own line.
    expect(markdown.split("\n").map((line) => line.indexOf("-->"))).toEqual([markdown.indexOf("\n") - 3, markdown.split("\n")[1]!.length - 3, -1]);
    expect(unwrap(fromMarkdown(markdown, schema))).toEqual(tricky);
  });
});

describe("readers keep what the schema doesn't know", () => {
  const read = (markdown: string) => unwrap(fromMarkdown(markdown, schema, { createId: countingIds() }));

  test("Markdown: an unknown block's shape comes from its opener: text, container or atom", () => {
    const d = read("<!-- block:aside text -->\nb\n<!-- /block:aside -->\n\n<!-- block:aside -->\nc\n<!-- /block:aside -->\n\n<!-- block:aside /-->\n");
    expect(d).toEqual({
      blocks: [
        { id: "n1", type: "aside", content: [{ text: "b" }] },
        { id: "n2", type: "aside", children: [{ id: "n3", type: "paragraph", content: [{ text: "c" }] }] },
        { id: "n4", type: "aside" },
      ],
    });
    expect(validateDoc(d, schema).ok).toBe(true);
  });

  test("Markdown: unknown marks, atoms and attrs on known blocks are kept, known ones still fit the schema", () => {
    const d = read(`<span data-mark="glow">a</span> <span data-atom="spark" data-attrs='{"n":1}'></span> <code data-extra='{"x":1}'>c</code>\n\n<!-- block:heading text {"level":2,"anchor":"h"} -->\nT\n<!-- /block:heading -->\n`);
    expect(d.blocks).toEqual([
      { id: "n1", type: "paragraph", content: [{ text: "a", marks: [{ type: "glow" }] }, { text: " " }, { type: "spark", attrs: { n: 1 } }, { text: " " }, { text: "c", marks: [{ type: "code", extra: { x: 1 } }] }] },
      { id: "n2", type: "heading", attrs: { level: 2, anchor: "h" }, content: [{ text: "T" }] },
    ]);
  });

  test("names that match Object.prototype are kept as unknown content, never resolved to built-ins", () => {
    const markdown = `<!-- block:constructor {"valueOf":1,"__proto__":{"x":1}} /-->\n\n<span data-mark="__proto__">a</span> <span data-atom="toString">b</span> <span data-mark="constructor">c</span>\n`;
    const expected = {
      blocks: [
        { id: "n1", type: "constructor", attrs: JSON.parse(`{"valueOf":1,"__proto__":{"x":1}}`) },
        { id: "n2", type: "paragraph", content: [{ text: "a", marks: [{ type: "__proto__" }] }, { text: " " }, { type: "toString" }, { text: " " }, { text: "c", marks: [{ type: "constructor" }] }] },
      ],
    };
    const d = read(markdown);
    expect(d).toEqual(expected);
    expect(Object.keys(d.blocks[0]!.attrs!)).toEqual(["valueOf", "__proto__"]);
    expect(validateDoc(d, schema).ok).toBe(true);
    const html = unwrap(fromHTML(`<div data-block-id="c1" data-type="constructor"></div><p data-block-id="p1"><span data-mark="__proto__">a</span></p>`, schema));
    expect(html).toEqual({ blocks: [{ id: "c1", type: "constructor" }, { id: "p1", type: "paragraph", content: [{ text: "a", marks: [{ type: "__proto__" }] }] }] });
  });

  test("HTML: an unknown data-type without a block id (another editor's HTML) is read as its contents", () => {
    const d = unwrap(fromHTML(`<div data-type="taskItem"><p>a</p></div><p data-type="note">b</p><div data-type="widget"></div>`, schema, { createId: countingIds() }));
    expect(d).toEqual({ blocks: [{ id: "n1", type: "paragraph", content: [{ text: "a" }] }, { id: "n2", type: "paragraph", content: [{ text: "b" }] }] });
  });

  test("extra or attrs past the engine's limits are left out, so the document still loads", () => {
    const deep = `${"[".repeat(70)}1${"]".repeat(70)}`;
    const d = read(`<!-- block:aside text {"ok":1} extra:{"deep":${deep}} -->\nx\n<!-- /block:aside -->\n\n<span data-extra='{"deep":${deep}}'>y</span>\n`);
    expect(d.blocks).toEqual([
      { id: "n1", type: "aside", attrs: { ok: 1 }, content: [{ text: "x" }] },
      { id: "n2", type: "paragraph", content: [{ text: "y" }] },
    ]);
    expect(loadInEditor(d, engineSchema).ok).toBe(true);
  });
});

describe("validateDoc checks extra", () => {
  test("extra must be an object of JSON values", () => {
    const result = validateDoc({ blocks: [{ id: "a", type: "paragraph", extra: [1], content: [{ text: "x", extra: { n: Number.NaN }, marks: [{ type: "bold", extra: "no" }] }] }] }, schema);
    const codes = result.ok ? [] : (result.error.details!.problems as { path: string; code: string }[]).map((p) => `${p.path} ${p.code}`);
    expect(codes).toEqual(["blocks[0].extra invalid_extra", "blocks[0].content[0].extra invalid_extra", "blocks[0].content[0].marks[0].extra invalid_extra"]);
  });

  test("extra and attrs past the engine's limits are problems, so ok means the engine loads the document", () => {
    let deep: JsonValue = 1;
    for (let i = 0; i < MAX_ATTR_NESTING + 5; i++) deep = [deep];
    const wide = Array.from({ length: MAX_ATTR_VALUES + 10 }, () => 0);
    const d = {
      blocks: [
        { id: "a", type: "paragraph", extra: { deep }, content: [{ text: "x", marks: [{ type: "glow", attrs: { wide } }] }] },
        { id: "b", type: "aside", attrs: { deep }, content: [{ text: "y", extra: { wide } }] },
        { id: "c", type: "heading", attrs: { level: 1, note: wide }, content: [] },
      ],
    };
    expect(loadInEditor(d, engineSchema).ok).toBe(false);
    const result = validateDoc(d, schema);
    const codes = result.ok ? [] : (result.error.details!.problems as { path: string; code: string }[]).map((p) => `${p.path} ${p.code}`);
    expect(codes).toEqual([
      "blocks[0].extra invalid_extra",
      "blocks[0].content[0].marks[0].attrs.wide invalid_attr",
      "blocks[1].attrs.deep invalid_attr",
      "blocks[1].content[0].extra invalid_extra",
      "blocks[2].attrs.note invalid_attr",
    ]);
  });
});

describe("text blocks holding only a hard break", () => {
  test.each([
    ["written with the fallback", { id: "p1", type: "paragraph", extra: { rev: 2 }, content: [{ type: "hard_break" }] }],
    ["of an unknown type", { id: "a1", type: "aside", content: [{ type: "hard_break" }] }],
    ["whose id Markdown can't write", { id: "p 1", type: "paragraph", content: [{ type: "hard_break" }] }],
  ])("%s keep it through Markdown", (_name, block) => {
    const back = unwrap(fromMarkdown(toMarkdown({ blocks: [block] }, { ids: true }), schema, { createId: countingIds() }));
    expect(back.blocks[0]!.content).toEqual([{ type: "hard_break" }]);
  });
});

describe("another editor's data-type on table parts", () => {
  test("is ignored, so the table reads as a table", () => {
    const d = unwrap(fromHTML(`<table><tr data-type="row"><td data-type="cell"></td><td data-type="cell">b</td></tr></table>`, schema, { createId: countingIds() }));
    expect(validateDoc(d, schema).ok).toBe(true);
    expect(d.blocks[0]!.children!.map((child) => child.type)).toEqual(["table_column", "table_column", "table_row"]);
    expect(d.blocks[0]!.children![2]!.children!.map((cell) => cell.type)).toEqual(["table_cell", "table_cell"]);
  });
});

describe("unknown blocks directly in a table, a row or a list", () => {
  const para = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });
  const cell = (id: string, text: string) => ({ id, type: "table_cell", children: [para(`${id}p`, text)] });
  const docs: Record<string, Doc> = {
    "a row in a table": { blocks: [{ id: "t", type: "table", children: [{ id: "r1", type: "table_row", children: [cell("c1", "a")] }, { id: "r2", type: "fancy_row", attrs: { tone: "x" }, children: [para("k", "kept?")] }] }] },
    "a cell in a row": { blocks: [{ id: "t", type: "table", children: [{ id: "r1", type: "table_row", children: [cell("c1", "a"), { id: "c2", type: "fancy_cell", content: [{ text: "b" }] }] }] }] },
    "a cell as the only one in its row": { blocks: [{ id: "t", type: "table", children: [{ id: "r1", type: "table_row", children: [{ id: "c2", type: "fancy_cell", children: [para("k", "b")] }] }] }] },
    "an item in a list": { blocks: [{ id: "l", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [para("p1", "a")] }, { id: "i2", type: "fancy_item", content: [{ text: "b" }] }] }] },
    "an item first in a task list": { blocks: [{ id: "l", type: "task_list", children: [{ id: "i0", type: "fancy_item" }, { id: "i1", type: "task_item", attrs: { checked: true }, children: [para("p1", "a")] }] }] },
    "an empty container in a row": { blocks: [{ id: "t", type: "table", children: [{ id: "r1", type: "table_row", children: [{ id: "c2", type: "fancy_cell", children: [] }] }] }] },
  };
  for (const [name, d] of Object.entries(docs)) {
    test(`${name} survives HTML and Markdown`, () => {
      expect(loadInEditor(d, engineSchema).ok).toBe(true);
      expect(unwrap(fromHTML(toHTML(d), schema))).toEqual(d);
      expect(unwrap(fromMarkdown(toMarkdown(d, { ids: true }), schema))).toEqual(d);
    });
  }

  test("is written as the element its parent expects, so an HTML parser keeps it in place", () => {
    const html = toHTML(docs["a row in a table"]!) + toHTML(docs["a cell in a row"]!) + toHTML(docs["an item in a list"]!);
    expect(html).toContain('<tr data-block-id="r2" data-type="fancy_row"');
    expect(html).toContain('<td data-block-id="c2" data-type="fancy_cell" data-text>b</td>');
    expect(html).toContain('<li data-block-id="i2" data-type="fancy_item" data-text>b</li>');
  });
});

describe("empty type names", () => {
  test("a block and a mark of type \"\" survive HTML and Markdown", () => {
    const d: Doc = { blocks: [{ id: "e", type: "", content: [{ text: "x", marks: [{ type: "", extra: { k: 1 } }] }, { text: "y", extra: { r: 2 } }] }] };
    expect(loadInEditor(d, engineSchema).ok).toBe(true);
    expect(unwrap(fromHTML(toHTML(d), schema))).toEqual(d);
    expect(unwrap(fromMarkdown(toMarkdown(d, { ids: true }), schema))).toEqual(d);
  });
});

describe("hand-edited HTML: a loose block after a list item of unknown type", () => {
  const inputs = [
    '<ul><li data-type="x" data-block-id="a"></li><ul><li>n</li></ul></ul>',
    '<ol><li data-type="x" data-text data-block-id="a">t</li><ol><li>n</li></ol></ol>',
    '<ul><li data-type="x" data-block-id="a"></li><div>d</div></ul>',
    '<ul data-type="task_list"><li data-type="x" data-block-id="a"><p>c</p></li><p>loose</p></ul>',
  ];
  test.each(inputs)("%s reads, keeps the typed block unchanged, and loads in the engine", (html) => {
    for (const read of [() => fromHTML(html, schema), () => fromMarkdown(html, schema)]) {
      const d = unwrap(read());
      expect(loadInEditor(d, engineSchema).ok).toBe(true);
      const list = d.blocks[0]!;
      expect(list.children![0]!.type).toBe("x");
      expect(list.children![0]!.id).toBe("a");
      expect(list.children!.length).toBe(2);
    }
  });

  test("random documents written as HTML, with a loose list after every list item, still read and load", () => {
    const random = seeded(126);
    for (let i = 0; i < propertyRuns(); i++) {
      const html = toHTML(randomDocWithUnknown(random)).replaceAll("</li>", "</li><ul><li>loose</li></ul>");
      const d = unwrap(fromHTML(html, schema));
      expect(loadInEditor(d, engineSchema).ok).toBe(true);
    }
  });
});

describe("validateDoc ok means the engine loads the document", () => {
  const codesOf = (d: unknown): string[] => {
    const result = validateDoc(d, schema);
    return result.ok ? [] : (result.error.details!.problems as { path: string; code: string }[]).map((p) => `${p.path} ${p.code}`);
  };
  const nested = (levels: number, type: string): Doc => {
    let block: Block = { id: "p", type: "paragraph", content: [] };
    for (let i = 0; i < levels - 1; i++) block = { id: `q${i}`, type, children: [block] };
    return { blocks: [block] };
  };

  test("an empty document is a problem", () => {
    expect(loadInEditor({ blocks: [] }, engineSchema).ok).toBe(false);
    expect(codesOf({ blocks: [] })).toEqual(["blocks empty_doc"]);
  });

  test("a known container with no children is a problem; one of unknown type is not", () => {
    const empty = { blocks: [{ id: "q", type: "blockquote", children: [] }] };
    expect(loadInEditor(empty, engineSchema).ok).toBe(false);
    expect(codesOf(empty)).toEqual(["blocks[0].children empty_container"]);
    const unknown = { blocks: [{ id: "x", type: "x-box", children: [] }] };
    expect(loadInEditor(unknown, engineSchema).ok).toBe(true);
    expect(codesOf(unknown)).toEqual([]);
  });

  const deepValue = (levels: number): JsonValue => {
    let value: JsonValue = 1;
    for (let i = 0; i < levels; i++) value = { a: value };
    return value;
  };

  test("a field the schema doesn't define, nested past the engine's whole-document limit, is a problem", () => {
    const deep = deepValue(MAX_NESTING);
    const cases = [
      { blocks: [{ id: "p", type: "paragraph", content: [] }], meta: deep },
      { blocks: [{ id: "p", type: "paragraph", content: [], foo: deep }] },
      { blocks: [{ id: "p", type: "paragraph", content: [{ text: "x", foo: deep }] }] },
    ];
    for (const d of cases) {
      expect(loadInEditor(d, engineSchema).ok).toBe(false);
      expect(codesOf(d)).toEqual([" too_deep"]);
    }
    const shallow = { blocks: [{ id: "p", type: "paragraph", content: [], foo: deepValue(200) }] };
    expect(loadInEditor(shallow, engineSchema).ok).toBe(true);
    expect(codesOf(shallow)).toEqual([]);
  });

  test("a list with a hole is a problem, as in the engine: in blocks, children, content, marks and unknown fields", () => {
    const holeAt = (list: unknown[], index: number): unknown[] => {
      delete list[index];
      return list;
    };
    const cases: unknown[] = [
      { blocks: new Array(1) },
      { blocks: holeAt([{ id: "a", type: "paragraph", content: [] }, { id: "b", type: "paragraph", content: [] }], 1) },
      { blocks: [{ id: "q", type: "blockquote", children: holeAt([{ id: "a", type: "paragraph", content: [] }, { id: "b", type: "paragraph", content: [] }], 0) }] },
      { blocks: [{ id: "p", type: "paragraph", content: holeAt([{ text: "a" }, { text: "b", marks: [{ type: "bold" }] }], 1) }] },
      { blocks: [{ id: "p", type: "paragraph", content: [{ text: "a", marks: holeAt([{ type: "bold" }, { type: "italic" }], 0) }] }] },
      { blocks: [{ id: "x", type: "x-box", content: holeAt([{ text: "a" }, { text: "b" }], 1) }] },
      { blocks: [{ id: "x", type: "x-box", children: holeAt([{ id: "y", type: "x-box", content: [] }, { id: "z", type: "x-box", content: [] }], 1) }] },
      { blocks: [{ id: "p", type: "paragraph", content: [] }], meta: new Array(2) },
    ];
    for (const d of cases) {
      expect(loadInEditor(d, engineSchema).ok).toBe(false);
      expect(validateDoc(d, schema).ok).toBe(false);
    }
  });

  test("what the engine tidies away on load is a problem here (SPEC §5): empty text runs and empty or falsy block attrs", () => {
    const cases: unknown[] = [
      { blocks: [{ id: "p", type: "paragraph", content: [{ text: "" }, { text: "a" }] }] },
      ...[null, [], 0, "", false].map((attrs) => ({ blocks: [{ id: "p", type: "paragraph", attrs, content: [] }] })),
    ];
    for (const d of cases) {
      const loaded = loadInEditor(structuredClone(d), engineSchema);
      expect(loaded.ok && validateDoc(loaded.doc, schema).ok).toBe(true);
      expect(validateDoc(d, schema).ok).toBe(false);
    }
  });

  test("attrs and extra the engine loads are not problems: a value that is undefined, and a value reached twice", () => {
    const shared = { a: [1, 2] };
    const docs = [
      { blocks: [{ id: "p", type: "paragraph", attrs: { align: undefined }, content: [] }] },
      { blocks: [{ id: "p", type: "paragraph", extra: { later: undefined }, content: [{ text: "x", marks: [{ type: "glow", attrs: { tone: undefined } }] }] }] },
      { blocks: [{ id: "p", type: "paragraph", attrs: { pair: [shared, shared] }, extra: { pair: [shared, shared] }, content: [] }] },
    ];
    for (const d of docs) {
      expect(loadInEditor(d, engineSchema).ok).toBe(true);
      expect(codesOf(d)).toEqual([]);
    }
  });

  test("a required attr counts only as an own property, and an attr whose default is undefined is required", () => {
    const custom: SchemaSpec = {
      ...schema,
      blocks: { ...schema.blocks, box: { kind: "atom", attrs: { constructor: {}, toString: {}, size: { default: undefined } } } },
      topLevel: [...schema.topLevel, "box"],
    };
    const customEngine = createSchema(custom);
    const missing = { blocks: [{ id: "b", type: "box" }] };
    expect(loadInEditor(missing, customEngine).ok).toBe(false);
    const result = validateDoc(missing, custom);
    const codes = result.ok ? [] : (result.error.details!.problems as { path: string; code: string }[]).map((p) => `${p.path} ${p.code}`);
    expect(codes).toEqual(["blocks[0].attrs.constructor missing_attr", "blocks[0].attrs.toString missing_attr", "blocks[0].attrs.size missing_attr"]);
    const present = { blocks: [{ id: "b", type: "box", attrs: JSON.parse('{"constructor":1,"toString":2,"size":3}') }] };
    expect(loadInEditor(present, customEngine).ok).toBe(true);
    expect(validateDoc(present, custom).ok).toBe(true);
  });

  test("shapes the engine loads are not problems: children null on a text block, and anything inside a block of unknown type", () => {
    const docs = [
      { blocks: [{ id: "p", type: "paragraph", content: [], children: null }] },
      { blocks: [{ id: "x", type: "aside", content: [{ text: "" }, { text: "a", marks: [{ type: "glow" }, { type: "glow" }, { type: "bold" }, { type: "bold" }] }, { type: "mention" }] }] },
    ];
    for (const d of docs) {
      expect(loadInEditor(d, engineSchema).ok).toBe(true);
      expect(codesOf(d)).toEqual([]);
    }
  });

  test("random documents with random breakage: whenever validateDoc says ok an editor loads it, and what an editor loads is valid", () => {
    const random = seeded(127);
    const breakages: ((d: { blocks: Block[] }) => void)[] = [
      (d) => void (d.blocks = []),
      (d) => void (d.blocks[0] = { ...d.blocks[0]!, id: d.blocks.at(-1)!.id === d.blocks[0]!.id ? "$x" : d.blocks.at(-1)!.id }),
      (d) => void d.blocks.push({ id: "q", type: "blockquote", children: [] }),
      (d) => void d.blocks.push({ id: "i", type: "image", attrs: {} }),
      (d) => void d.blocks.push({ id: "t", type: "paragraph", content: [{ text: "" }] }),
      (d) => void d.blocks.push({ id: "t", type: "paragraph", content: [{ text: "a", marks: [{ type: "bold" }, { type: "bold" }] }] }),
      (d) => void d.blocks.push({ id: "t", type: "code_block", content: [{ text: "a", marks: [{ type: "bold" }] }] }),
      (d) => void d.blocks.push({ id: "t", type: "list_item", children: [{ id: "u", type: "paragraph", content: [] }] }),
      (d) => void ((d as Record<string, unknown>).meta = deepValue(MAX_NESTING)),
      (d) => void d.blocks.push({ id: "h", type: "heading", attrs: { level: 9 }, content: [] }),
      (d) => void d.blocks.push({ id: "e", type: "paragraph", extra: deepValue(MAX_ATTR_NESTING + 2) as Record<string, JsonValue>, content: [] }),
      (d) => void d.blocks.push(nested(MAX_BLOCK_DEPTH + 1, "x-box").blocks[0]!),
      (d) => void d.blocks.push({ id: "c", type: "paragraph", content: [{ type: "mention", attrs: {} }] }),
      () => {},
    ];
    let accepted = 0;
    let tidied = 0;
    for (let i = 0; i < propertyRuns(); i++) {
      const d = structuredClone(randomDocWithUnknown(random)) as { blocks: Block[] };
      breakages[Math.floor(random() * breakages.length)]!(d);
      const loaded = loadInEditor(d, engineSchema);
      if (validateDoc(d, schema).ok) {
        accepted++;
        expect(loaded.ok).toBe(true);
      }
      if (!loaded.ok) continue;
      // The other direction: what the editor holds, once tidied, is valid here too.
      expect(validateDoc(loaded.doc, schema)).toEqual({ ok: true, value: loaded.doc });
      if (!validateDoc(d, schema).ok) tidied++;
    }
    expect(accepted).toBeGreaterThan(0);
    expect(tidied).toBeGreaterThan(0);
  });

  test("blocks nest at most as deep as the engine allows", () => {
    for (const type of ["blockquote", "x-box"]) {
      expect(loadInEditor(nested(MAX_BLOCK_DEPTH, type), engineSchema).ok).toBe(true);
      expect(codesOf(nested(MAX_BLOCK_DEPTH, type))).toEqual([]);
      expect(loadInEditor(nested(MAX_BLOCK_DEPTH + 1, type), engineSchema).ok).toBe(false);
      expect(codesOf(nested(MAX_BLOCK_DEPTH + 1, type))).toHaveLength(1);
      expect(codesOf(nested(MAX_BLOCK_DEPTH + 1, type))[0]).toMatch(/ too_deep$/);
    }
  });
});
