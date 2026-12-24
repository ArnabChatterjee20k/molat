import { createEditor } from "@molat/engine";
import type { Attrs, Block, Doc, Editor, JsonValue } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { chartBlock, MAX_INLINE_CSV_LENGTH, readCsv, renderChart, SAMPLE_CSV, writeCsv } from "../src/index.ts";
import { monthlyCsv } from "./fixtures.ts";

const user = { kind: "user", id: "local" } as const;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
const csv = "Region,Sales\nNorth,10\nSouth,20";
/** The CSV in the form the chart commands store. */
const normal = (text: string): string => writeCsv(readCsv(text), { newline: "\n" });
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const chart = (id: string, attrs: Attrs = { spec, csv }): Block => ({ id, type: "chart", attrs });

function editorWith(doc: Doc): Editor {
  return createEditor({ blocks: [chartBlock], doc, actor: user });
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("the chart block's attrs", () => {
  it("accepts a spec and CSV, and keeps spec fields it doesn't know as written", () => {
    const attrs = { spec: { ...spec, futureField: { nested: [1, 2, 3] } }, csv };
    const editor = editorWith({ blocks: [chart("c", attrs)] });
    expect(editor.doc.blocks[0]!.attrs).toEqual(attrs);
  });

  it("keeps CSV up to the cap and refuses more", () => {
    const atCap = "a\n" + "1".repeat(MAX_INLINE_CSV_LENGTH - 2);
    expect(atCap.length).toBe(MAX_INLINE_CSV_LENGTH);
    expect(codeOf(() => editorWith({ blocks: [chart("c", { spec, csv: atCap })] }))).toBeUndefined();
    expect(codeOf(() => editorWith({ blocks: [chart("c", { spec, csv: atCap + "1" })] }))).toBe("schema_violation");
  });

  it("refuses hostile or malformed attrs from a stored document or a peer", () => {
    const hostile: Attrs[] = [
      {},
      { spec },
      { csv },
      { spec, csv: 42 },
      { spec, csv: null },
      { spec: "not an object", csv },
      { spec: null, csv },
      { spec: [spec], csv },
      { spec: { ...spec, version: 2 }, csv },
      { spec: { ...spec, type: "radar" }, csv },
      { spec: { version: 1 }, csv },
      { spec: { ...spec, y: "Sales" }, csv },
      { spec: { ...spec, title: "x".repeat(70_000) }, csv },
      { spec: { ...spec, extra: "x".repeat(70_000) }, csv },
    ];
    for (const attrs of hostile) {
      expect(codeOf(() => editorWith({ blocks: [chart("c", attrs)] })), JSON.stringify(attrs).slice(0, 80)).toBe("schema_violation");
    }
  });

  it("round-trips through JSON", () => {
    const doc: Doc = { blocks: [paragraph("a", "before"), chart("c", { spec: { ...spec, title: "Sales <by> region", unknownKey: true }, csv }), paragraph("b")] };
    const copy = JSON.parse(JSON.stringify(editorWith(doc).doc)) as Doc;
    expect(copy).toEqual(doc);
    expect(editorWith(copy).doc).toEqual(doc);
  });
});

describe("the chart block as HTML and text", () => {
  it("writes the data table, with hostile cells and titles escaped", () => {
    const hostile = '"><script>alert(1)</script>';
    const attrs = { spec: { ...spec, x: "Region", y: ["Sales"], title: hostile }, csv: `Region,Sales\n"${hostile}",10\nSouth,20` };
    const html = chartBlock.toHTML!(chart("c", attrs));
    expect(html).toContain("<table");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("writes the title instead of failing when the stored data can't be drawn", () => {
    const html = chartBlock.toHTML!(chart("c", { spec: { ...spec, title: "A <b>" }, csv: 'Region,Sales\n"unclosed,1' }));
    expect(html).toBe("<p>A &lt;b&gt;</p>");
    expect(chartBlock.toHTML!(chart("c", { spec: 1, csv: 2 }))).toBe("<p>Chart</p>");
    expect(chartBlock.toInlines!(chart("c", { spec: { ...spec, title: "Sales" }, csv }))).toEqual([{ text: "Sales" }]);
    expect(chartBlock.toInlines!(chart("c"))).toEqual([{ text: "Chart" }]);
  });
});

describe("insertChart, the command people and agents use", () => {
  it("inserts after the selected block with the suggested spec, and is one undo step", () => {
    const editor = editorWith({ blocks: [paragraph("a", "first"), paragraph("b", "second")] });
    expect(editor.run("insertChart", { csv: monthlyCsv, after: "a" }).ok).toBe(true);
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "chart", "paragraph"]);
    const inserted = editor.doc.blocks[1]!;
    expect(inserted.attrs!.csv).toBe(normal(monthlyCsv));
    expect(inserted.attrs!.spec).toMatchObject({ version: 1, type: "line" });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: [inserted.id] });
    editor.run("undo");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
    editor.run("redo");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "chart", "paragraph"]);
  });

  it("takes the spec an agent passes, and the sample from the slash menu", () => {
    const editor = editorWith({ blocks: [paragraph("a")] });
    expect(editor.run("insertChart", { csv, spec: { ...spec, futureField: 1 } }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec: { ...spec, futureField: 1 }, csv: normal(csv) });
    const menu = chartBlock.menu!;
    expect(menu).toMatchObject({ label: "Chart", command: "insertChart" });
    expect(editor.run(menu.command, menu.args).ok).toBe(true);
    expect(editor.doc.blocks[2]!.attrs!.csv).toBe(normal(SAMPLE_CSV));
  });

  it("stores the CSV in the written-out form: line feeds and a closing line feed", () => {
    const editor = editorWith({ blocks: [paragraph("a")] });
    expect(editor.run("insertChart", { csv: "Region,Sales\r\nNorth,10\r\nSouth,20", after: "a" }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs!.csv).toBe("Region,Sales\nNorth,10\nSouth,20\n");
    expect(editor.run("updateChart", { blockId: editor.doc.blocks[1]!.id, csv: "Region,Sales\r\nEast,5" }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs!.csv).toBe("Region,Sales\nEast,5\n");
  });

  it("refuses bad args with a code and a fix", () => {
    const editor = editorWith({ blocks: [paragraph("a")] });
    const bad: Record<string, unknown>[] = [
      {},
      { csv: 42 },
      { csv: "x".repeat(MAX_INLINE_CSV_LENGTH + 1) },
      { csv: 'a,b\n"unclosed,1' },
      { csv: "" },
      { csv, spec: { version: 1, type: "radar" } },
      { csv, spec: "nope" },
      // A spec that is well formed but doesn't fit the data.
      { csv, spec: { ...spec, x: "Missing" } },
      { csv, spec: { ...spec, y: ["Region"] } },
      { csv, spec: { ...spec, y: ["Nope"] } },
    ];
    for (const args of bad) {
      const result = editor.run("insertChart", args);
      expect(result, JSON.stringify(args).slice(0, 60)).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      expect(result.ok || result.error.fix).toBeTruthy();
    }
    expect(editor.run("insertChart", { csv, after: "nope" })).toMatchObject({ ok: false, error: { code: "block_not_found" } });
    expect(editor.doc.blocks).toHaveLength(1);
  });
});

describe("updateChart, the command the editor panel uses", () => {
  const other = { version: 1, type: "bar", x: "Region", y: ["Sales"], title: "Ranked" };

  it("changes the spec and the data in one undo step, keeping the selection", () => {
    const editor = editorWith({ blocks: [paragraph("a"), chart("c")] });
    const newCsv = "Region,Sales,Costs\nNorth,10,5\nSouth,20,8";
    editor.apply({ ops: [], actor: user, selectionAfter: { kind: "blocks", blockIds: ["c"] }, addToHistory: false });
    expect(editor.run("updateChart", { blockId: "c", spec: other, csv: newCsv }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec: other, csv: normal(newCsv) });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    editor.run("undo");
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec, csv });
    editor.run("redo");
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec: other, csv: normal(newCsv) });
  });

  it("uses the selected chart, and keeps what it is not given", () => {
    const editor = editorWith({ blocks: [chart("c")] });
    editor.apply({ ops: [], actor: user, selectionAfter: { kind: "blocks", blockIds: ["c"] }, addToHistory: false });
    expect(editor.run("updateChart", { spec: other }).ok).toBe(true);
    expect(editor.doc.blocks[0]!.attrs).toEqual({ spec: other, csv });
    expect(editor.run("updateChart", { csv: "Region,Sales\nWest,1" }).ok).toBe(true);
    expect(editor.doc.blocks[0]!.attrs).toEqual({ spec: other, csv: "Region,Sales\nWest,1\n" });
  });

  it("refuses data or a spec that can't be drawn, and blocks that aren't charts, changing nothing", () => {
    const editor = editorWith({ blocks: [paragraph("a"), chart("c")] });
    const bad: Record<string, unknown>[] = [
      { blockId: "c", csv: 'Region,Sales\n"unclosed,1' },
      { blockId: "c", csv: "x".repeat(MAX_INLINE_CSV_LENGTH + 1) },
      { blockId: "c", spec: { ...spec, x: "Missing" } },
      { blockId: "c", spec: { version: 1, type: "radar" } },
      // The kept spec names a column the new data doesn't have.
      { blockId: "c", csv: "Other,Count\na,1" },
    ];
    for (const args of bad) {
      expect(editor.run("updateChart", args), JSON.stringify(args).slice(0, 60)).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    }
    expect(editor.run("updateChart", { blockId: "a", spec: other })).toMatchObject({ ok: false, error: { code: "block_not_found" } });
    expect(editor.run("updateChart", { blockId: "nope", spec: other })).toMatchObject({ ok: false, error: { code: "block_not_found" } });
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec, csv });
  });
});

describe("worst-case chart data", () => {
  function deepSpec(depth: number): unknown {
    let value: unknown = { leaf: true };
    for (let i = 0; i < depth; i++) value = { next: value };
    return { ...spec, deep: value };
  }

  it("is refused, or drawn, within the time budget and only with the package's own errors", () => {
    const hostileCsv = [
      '"'.repeat(MAX_INLINE_CSV_LENGTH),
      "a," + '"'.repeat(MAX_INLINE_CSV_LENGTH / 2),
      ",".repeat(MAX_INLINE_CSV_LENGTH),
      "a\n" + '""'.repeat(MAX_INLINE_CSV_LENGTH / 4) + ",1",
      "a\n".repeat(MAX_INLINE_CSV_LENGTH / 2),
    ];
    const hostileSpecs: unknown[] = [
      deepSpec(10_000),
      { ...spec, many: Array.from({ length: 100_000 }, (_, i) => i) },
      Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, i])),
      { ...spec, title: "x".repeat(300_000) },
    ];
    const run = () => {
      for (const text of hostileCsv) {
        const editor = editorWith({ blocks: [paragraph("a")] });
        const result = editor.run("insertChart", { csv: text, spec });
        if (!result.ok && result.error.code !== "invalid_arguments") throw new Error(`unexpected ${result.error.code}`);
        chartBlock.toHTML!(chart("c", { spec, csv: text }));
      }
      for (const hostile of hostileSpecs) {
        const editor = editorWith({ blocks: [paragraph("a")] });
        const result = editor.run("insertChart", { csv, spec: hostile });
        expect(result.ok).toBe(false);
        expect(["schema_violation", "too_deep", "too_large"]).toContain(codeOf(() => editorWith({ blocks: [chart("c", { spec: hostile as never, csv })] })));
      }
    };
    run(); // warm-up
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
  });
});

describe("undo after someone else changed the same chart (#1147)", () => {
  const byMonth = { spec: { version: 1, type: "column", x: "Month", y: ["Sales"] }, csv: "Month,Sales\nMay,1\nJune,2" };
  it.each([
    ["corrected a number", { ...byMonth, csv: "Month,Sales\nMay,1\nJune,3" }],
    ["changed its type", { ...byMonth, spec: { ...byMonth.spec, type: "line" } }],
  ])("the chart still draws when they %s", (_, attrs) => {
    const editor = editorWith({ blocks: [chart("c")] });
    expect(editor.run("updateChart", { blockId: "c", ...byMonth }).ok).toBe(true);
    expect(editor.applyRemote({ ops: [{ type: "set_block", blockId: "c", attrs }], actor: { kind: "system", id: "sync" }, addToHistory: false }).ok).toBe(true);
    const before = editor.doc.blocks[0]!.attrs!;
    for (const command of ["undo", "redo"] as const) {
      expect(editor.run(command).ok).toBe(true);
      const { spec, csv } = editor.doc.blocks[0]!.attrs as { spec: JsonValue; csv: string };
      expect({ spec, csv }).toEqual(before);
      expect(() => renderChart(readCsv(csv), spec)).not.toThrow();
    }
  });
});
