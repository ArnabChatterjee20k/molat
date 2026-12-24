import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Block, Inline } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { advanceOf, createFontSet, type StandardFace } from "../src/fonts/faces.ts";
import { layoutBlocks, type Fragment } from "../src/layout/blocks.ts";
import type { Paint } from "../src/layout/paint.ts";
import { paginate } from "../src/layout/pages.ts";
import { li, p, text, ul } from "./kit.ts";

type Align = "left" | "center" | "right" | null;
interface ColumnSpec {
  readonly width?: number | null;
  readonly align?: Align;
}

let counter = 0;
const nextId = () => `c${++counter}`;

function table(columns: readonly ColumnSpec[], rows: readonly (readonly (string | Block[])[])[], hasHeader = true): Block {
  const columnBlocks: Block[] = columns.map(({ width = null, align = null }) => ({ id: nextId(), type: "table_column", attrs: { width, header: false, align } }));
  const rowBlocks: Block[] = rows.map((cells, row) => ({
    id: nextId(),
    type: "table_row",
    attrs: { header: hasHeader && row === 0 },
    children: cells.map((cell, column) => ({
      id: nextId(),
      type: "table_cell",
      attrs: { column: columnBlocks[column]!.id, colspan: 1, rowspan: 1 },
      children: typeof cell === "string" ? [p(text(cell))] : cell,
    })),
  }));
  return { id: nextId(), type: "table", children: [...columnBlocks, ...rowBlocks] };
}

const page = { x: 0, width: 480, height: 700, fontSize: 11 };
const fragmentsOf = (blocks: Block[], width = page.width): Fragment[] => layoutBlocks(blocks, { fonts: createFontSet(), images: new Map(), ...page, width }).fragments;
type TextPaint = Extract<Paint, { kind: "text" }>;
const widthOf = (paint: TextPaint): number => Array.from(paint.text).reduce((sum, char) => sum + (advanceOf(paint.choice.face as StandardFace, char.codePointAt(0)!) * paint.size) / 1000, 0);
const textsOf = (fragments: readonly Fragment[]): TextPaint[] => fragments.flatMap((fragment) => fragment.layers.flatMap((layer) => layer.paints.filter((paint): paint is TextPaint => paint.kind === "text")));
const wordsOf = (fragments: readonly Fragment[]): string[] => textsOf(fragments).flatMap((paint) => paint.text.trim().split(/\s+/)).filter(Boolean);

const depots = [
  ["Depot", "Q1", "Q2", "Q3", "Q4", "Total", "Change", "Target", "Met", "Lead"],
  ["Gdansk", "848,818", "417,762", "691,797", "941,556", "3,833,495", "+19%", "742k", "no", "Kowalczyk"],
];

describe("the columns of a table", () => {
  it("get room for their longest word before one is cut in two", () => {
    expect(wordsOf(fragmentsOf([table(depots[0]!.map(() => ({})), depots)]))).toEqual(depots.flat());
  });

  it("give room to a word also when they have a width", () => {
    const words = ["Id", "Responsible", "Text", "1", "Anna", "Short"];
    expect(wordsOf(fragmentsOf([table([{ width: 40 }, { width: 50 }, { width: 400 }], [words.slice(0, 3), words.slice(3)])]))).toEqual(words);
  });

  it("keep their widths when every word fits", () => {
    const rects = fragmentsOf([table([{ width: 100 }, { width: 200 }], [["a", "b"]], false)]);
    const [a, b] = textsOf(rects);
    expect(b!.x - a!.x).toBeCloseTo(75, 5);
  });

  it("set smaller text when the words don't fit side by side, and no smaller in tables inside tables", () => {
    const many = Array.from({ length: 14 }, (_, i) => `${i}00,000`);
    const [first] = textsOf(fragmentsOf([table(many.map(() => ({})), [many], false)]));
    expect(first!.size).toBeLessThan(11);
    let inner: Block = table(many.map(() => ({})), [many], false);
    for (let depth = 0; depth < 3; depth++) inner = table(many.map(() => ({})), [[[inner], ...many.slice(1)]], false);
    for (const paint of textsOf(fragmentsOf([inner]))) expect(paint.size).toBeGreaterThanOrEqual(5.5);
  });

  it("still cut a word that is far too long, and leave the others their room", () => {
    const fragments = fragmentsOf([table([{}, {}], [["x".repeat(500), "reference"]], false)]);
    const words = wordsOf(fragments);
    expect(words).toContain("reference");
    expect(words.filter((word) => word.startsWith("x")).join("")).toBe("x".repeat(500));
  });

  it("place text right or in the middle as they say, and list items at the left", () => {
    const placed = textsOf(fragmentsOf([table([{ align: "right" }, { align: "center" }, { align: "right" }], [["1,000", "yes", [ul(li(p(text("item"))))]]], false)]));
    const at = (value: string) => placed.find((paint) => paint.text === value)!;
    const pad = 5.5;
    expect(at("1,000").x + widthOf(at("1,000"))).toBeCloseTo(160 - pad, 1);
    expect(at("yes").x + widthOf(at("yes")) / 2).toBeCloseTo(240, 1);
    expect(at("item").x).toBeLessThan(360);
  });

  it("never lose text or run past the page, whatever they hold", () => {
    const word = fc.string({ unit: fc.constantFrom("a", "W", "1", ",", "-"), minLength: 1, maxLength: 60 });
    const spec = fc.record({ width: fc.option(fc.integer({ min: 1, max: 900 })), align: fc.constantFrom<Align>("left", "center", "right", null) });
    const cases = fc.array(spec, { minLength: 1, maxLength: 12 }).chain((columns) => fc.tuple(fc.constant(columns), fc.array(fc.array(word, { minLength: columns.length, maxLength: columns.length }), { minLength: 1, maxLength: 4 })));
    fc.assert(
      fc.property(cases, ([columns, rows]) => {
        const placed = textsOf(fragmentsOf([table(columns, rows)]));
        expect(placed.map((paint) => paint.text).join("").replace(/\s/g, "").split("").sort().join("")).toBe(rows.flat().join("").split("").sort().join(""));
        for (const paint of placed) expect(paint.x + widthOf(paint)).toBeLessThanOrEqual(page.width + 0.01);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("are measured in time linear in the text", () => {
    const long: Inline[] = [text("w".repeat(150_000)), text(" a".repeat(75_000))];
    const block = table([{}, {}], [[[{ id: nextId(), type: "paragraph", content: long }], "b"]], false);
    expect(timeFastest(() => fragmentsOf([block])).ms).toBeLessThan(timeBudgetMs());
  });
});

describe("a short table", () => {
  const filler = (count: number) => Array.from({ length: count }, () => p(text("line")));
  const pagesOf = (blocks: Block[]) => paginate(fragmentsOf(blocks), page.height).map((placed) => wordsOf(placed.map((item) => item.fragment)));

  it("moves to the next page whole, and a long one goes on over pages", () => {
    const rows = (count: number) => [["Name"], ...Array.from({ length: count }, (_, i) => [`row${i}`])];
    // Room for a few lines is left on the first page at one of these.
    for (let lines = 24; lines < 32; lines++) {
      const pages = pagesOf([...filler(lines), table([{}], rows(5))]);
      expect(pages.filter((words) => words.some((word) => word.startsWith("row")))).toHaveLength(1);
    }
    expect(pagesOf([...filler(24), table([{}], rows(30))])[0]!.some((word) => word.startsWith("row"))).toBe(true);
  });
});
