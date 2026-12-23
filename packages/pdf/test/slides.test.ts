import { describe, expect, it } from "vitest";
import type { Block, Doc } from "@molat/engine";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { exportPdf, exportSlidesPdf, slidePageSize, type SkippedImage } from "../src/index.ts";
import { createFontSet } from "../src/fonts/faces.ts";
import { chartPaints } from "../src/layout/chart.ts";
import { doc, h, hr, image, li, link, p, pngDataUrl, text, ul } from "./kit.ts";
import { imageObjects, pageContents, rawObjects, readPdf } from "./read-pdf.ts";

const notes = (...children: Block[]): Block => ({ id: `notes-${children.length}-${Math.random()}`, type: "notes", children });

const deck = (): Doc =>
  doc(
    h(1, text("Welcome")),
    p(text("Opening line")),
    notes(p(text("Secret speaker words"))),
    h(1, text("Plan")),
    ul(li(p(text("First item"))), li(p(text("Second item")))),
    hr(),
    p(text("A slide without a title")),
  );

describe("exportSlidesPdf", () => {
  it("writes one 16:9 page for each slide", async () => {
    const read = await readPdf(await exportSlidesPdf(deck()));
    expect(read.pageCount).toBe(3);
    expect(read.pageSize).toEqual(slidePageSize);
    expect(slidePageSize.width / slidePageSize.height).toBeCloseTo(16 / 9, 5);
  });

  it("writes a table of contents as the headings of the whole deck", async () => {
    const read = await readPdf(await exportSlidesPdf(doc(h(1, text("Agenda")), { id: "toc", type: "table_of_contents" }, ...deck().blocks)));
    expect(read.pageTexts[0]!.match(/Agenda|Welcome|Plan/g)).toEqual(["Agenda", "Agenda", "Welcome", "Plan"]);
  });

  it("puts each slide's title and body on its page, and leaves speaker notes out", async () => {
    const read = await readPdf(await exportSlidesPdf(deck()));
    expect(read.pageTexts[0]).toContain("Welcome");
    expect(read.pageTexts[0]).toContain("Opening line");
    expect(read.pageTexts[1]).toContain("Plan");
    expect(read.pageTexts[1]).toContain("First item");
    expect(read.pageTexts[2]).toContain("A slide without a title");
    expect(read.text).not.toContain("Secret speaker words");
  });

  it("lists the slide titles in the outline and names the file after the first title", async () => {
    const read = await readPdf(await exportSlidesPdf(deck()));
    expect(read.outline.map((item) => [item.title, item.page])).toEqual([
      ["Welcome", 1],
      ["Plan", 2],
    ]);
    expect(read.info.Title).toBe("Welcome");
  });

  it("follows the heading level, and a document with no headings is one page", async () => {
    const levels = doc(h(1, text("One")), h(2, text("Two")), p(text("x")));
    expect((await readPdf(await exportSlidesPdf(levels))).pageCount).toBe(1);
    expect((await readPdf(await exportSlidesPdf(levels, { headingLevel: 2 }))).pageCount).toBe(2);
    const sections = doc(h(1, text("Title")), h(2, text("One")), h(2, text("Two")));
    expect((await readPdf(await exportSlidesPdf(sections))).pageCount).toBe(3);
    expect((await readPdf(await exportSlidesPdf(sections, { headingLevel: 1 }))).pageCount).toBe(1);
    expect((await readPdf(await exportSlidesPdf(doc(p(text("a")), p(text("b")))))).pageCount).toBe(1);
  });

  it("writes one empty page for an empty document, and honours header and footer", async () => {
    const read = await readPdf(await exportSlidesPdf(doc(), { footer: "Slide {page} of {pages}" }));
    expect(read.pageCount).toBe(1);
    expect(read.pageTexts[0]).toContain("Slide 1 of 1");
  });

  it("draws an image scaled into the slide", async () => {
    const skipped: SkippedImage[] = [];
    const big = doc(h(1, text("Picture")), image(pngDataUrl, "A pixel", 4000, 3000));
    const bytes = await exportSlidesPdf(big, { onImageSkipped: (entry) => skipped.push(entry) });
    expect(skipped).toEqual([]);
    // The picture, and its soft mask when the PNG has an alpha channel.
    expect(imageObjects(bytes).length).toBeGreaterThan(0);
    const size = /q ([\d.]+) 0 0 ([\d.]+) -?[\d.]+ -?[\d.]+ cm \/Im1 Do Q/.exec(pageContents(bytes)[0]!)!;
    expect(Number(size[1])).toBeLessThanOrEqual(slidePageSize.width - 96 + 0.01);
    expect(Number(size[2])).toBeLessThanOrEqual(slidePageSize.height - 96 + 0.01);
    expect(Number(size[1]) / Number(size[2])).toBeCloseTo(4 / 3, 2);
  });

  it("reports an image it cannot draw, and keeps the page", async () => {
    const skipped: SkippedImage[] = [];
    const read = await readPdf(await exportSlidesPdf(doc(h(1, text("T")), image("https://img.example/a.png", "Remote")), { onImageSkipped: (entry) => skipped.push(entry) }));
    expect(read.pageCount).toBe(1);
    expect(skipped).toEqual([{ src: "https://img.example/a.png", alt: "Remote", reason: "not_loaded" }]);
  });

  const rows = (count: number) => Array.from({ length: count }, (_, i) => p(text(`Line number ${i} of a crowded slide`)));
  const lineNumbers = (read: string) => [...read.matchAll(/Line number (\d+) /g)].map((match) => Number(match[1]));

  it("sets a slide with a little too much text smaller so it fits on one page", async () => {
    const snug = await readPdf(await exportSlidesPdf(doc(h(1, text("Crowded")), ...rows(14))));
    expect(snug.pageCount).toBe(1);
    expect(lineNumbers(snug.text)).toHaveLength(14);
  });

  it("goes on over more pages when a slide is too long for one, with every line once and in order (#842)", async () => {
    for (const count of [30, 200]) {
      const bytes = await exportSlidesPdf(doc(h(1, text("Endless")), ...rows(count), h(1, text("Next"))), { footer: "{page}/{pages}" });
      const read = await readPdf(bytes);
      expect(lineNumbers(read.text)).toEqual(Array.from({ length: count }, (_, i) => i));
      const last = read.pageCount - 1;
      expect(read.pageTexts[0]).not.toContain("(1/");
      for (let n = 1; n < last; n++) expect(read.pageTexts[n]).toContain(`Endless (${n + 1}/${last})`);
      expect(read.pageTexts[last]).toContain("Next");
      expect(read.pageTexts[last]).toContain(`${last + 1}/${last + 1}`);
      // The repeated title is decoration: the outline lists each slide once.
      expect(read.outline.map((item) => [item.title, item.page])).toEqual([["Endless", 1], ["Next", last + 1]]);
      // Nothing that takes several pages is set in tiny type.
      const sizes = [...pageContents(bytes)[1]!.matchAll(/ ([\d.]+) Tf/g)].map((match) => Number(match[1]));
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(12);
    }
  });

  it("keeps the host's header instead of the repeated title, and shortens a long title", async () => {
    const withHeader = await readPdf(await exportSlidesPdf(doc(h(1, text("Endless")), ...rows(30)), { header: "Company" }));
    expect(withHeader.pageTexts[1]).toContain("Company");
    expect(withHeader.pageTexts[1]).not.toContain("Endless");
    const long = await readPdf(await exportSlidesPdf(doc(h(1, text("T".repeat(130))), ...rows(30))));
    expect(long.pageTexts[1]).toContain(`${"T".repeat(99)}`);
    expect(long.pageTexts[1]).not.toContain("T".repeat(100));
  });

  it("goes on over more pages for long speaker notes", async () => {
    const read = await readPdf(await exportSlidesPdf(doc(h(1, text("Talk")), notes(...rows(60)), h(1, text("Next"))), { notesPages: true }));
    expect(lineNumbers(read.text)).toHaveLength(60);
    expect(read.pageTexts[0]).not.toContain("Line number");
    expect(read.pageTexts[read.pageCount - 1]).toContain("Next");
  });

  it("sets a table row too tall for the slide smaller instead of cutting it off", async () => {
    const cell: Block = { id: "cell", type: "table_cell", children: rows(24) };
    const table: Block = { id: "table", type: "table", children: [{ id: "row", type: "table_row", children: [cell] }] };
    for (const blocks of [[table], [h(1, text("Wide")), table]]) {
      expect(lineNumbers((await readPdf(await exportSlidesPdf(doc(...blocks)))).text)).toHaveLength(24);
    }
  });

  it("keeps a tall table row that fits in smaller type on one page, below the title (#871)", async () => {
    const side: Block = { id: "side", type: "table_cell", children: [p(text("side"))] };
    for (const count of [18, 20, 24]) {
      const cell: Block = { id: "cell", type: "table_cell", children: rows(count) };
      const table: Block = { id: "table", type: "table", children: [{ id: "row", type: "table_row", children: [cell, side] }] };
      const read = await readPdf(await exportSlidesPdf(doc(h(1, text("Title")), table)));
      expect(read.pageCount, `${count} lines`).toBe(1);
      expect(lineNumbers(read.text)).toHaveLength(count);
    }
  });

  it("goes on over several pages with a table row longer than a slide, and keeps its text (#871)", async () => {
    const cell: Block = { id: "cell", type: "table_cell", children: rows(80) };
    const table: Block = { id: "table", type: "table", children: [{ id: "row", type: "table_row", children: [cell] }] };
    const read = await readPdf(await exportSlidesPdf(doc(h(1, text("Long row")), table)));
    expect(lineNumbers(read.text)).toHaveLength(80);
    expect(read.pageCount).toBeGreaterThan(1);
    expect(lineNumbers(read.pageTexts[0]!).length).toBeGreaterThan(10);
    expect(read.pageTexts[1]).toContain("Long row (2/");
  });

  it("reads a fontSize or headingLevel out of range as the default, as it does a missing one", async () => {
    const plain = await readPdf(await exportSlidesPdf(deck()));
    for (const options of [{ fontSize: 2 }, { fontSize: 100 }, { fontSize: Number.NaN }, { headingLevel: 9 }, { headingLevel: 1.5 }]) {
      const read = await readPdf(await exportSlidesPdf(deck(), options));
      expect(read.pageCount, JSON.stringify(options)).toBe(3);
      expect(read.pageTexts, JSON.stringify(options)).toEqual(plain.pageTexts);
    }
  });

  it("refuses margins that leave no room with RangeError", async () => {
    await expect(exportSlidesPdf(deck(), { margins: 400 })).rejects.toBeInstanceOf(RangeError);
  });

  it("adds a notes page after each slide with speaker notes when asked", async () => {
    const read = await readPdf(await exportSlidesPdf(deck(), { notesPages: true, footer: "{page}/{pages}" }));
    // Welcome, its notes, Plan, the untitled slide.
    expect(read.pageCount).toBe(4);
    expect(read.pageTexts[0]).toContain("Opening line");
    expect(read.pageTexts[0]).not.toContain("Secret speaker words");
    expect(read.pageTexts[1]).toContain("Secret speaker words");
    expect(read.pageTexts[1]).toContain("2/4");
    expect(read.pageTexts[2]).toContain("Plan");
    expect(read.outline.map((item) => [item.title, item.page])).toEqual([
      ["Welcome", 1],
      ["Plan", 3],
    ]);
    // Notes of another type, and no notes pages unless asked.
    const custom = doc(h(1, text("Only")), { id: "c", type: "aside", children: [p(text("Aside words"))] });
    expect((await readPdf(await exportSlidesPdf(custom, { notesType: "aside", notesPages: true }))).pageTexts[1]).toContain("Aside words");
    expect((await readPdf(await exportSlidesPdf(custom, { notesType: "aside" }))).pageCount).toBe(1);
    // A notes type that holds text, not blocks, shows its text.
    const textNotes = doc(h(1, text("Only")), { id: "t", type: "aside", content: [text("Inline aside")] });
    expect((await readPdf(await exportSlidesPdf(textNotes, { notesType: "aside", notesPages: true }))).pageTexts[1]).toContain("Inline aside");
  });
});

it("pages keep their own text and order when there are more than are compressed at once", async () => {
  const { pageTexts } = await readPdf(await exportSlidesPdf(doc(...Array.from({ length: 40 }, (_, i) => h(1, text(`Slide ${i}.`))))));
  expect(pageTexts).toHaveLength(40);
  pageTexts.forEach((page, i) => expect(page).toContain(`Slide ${i}.`));
});

it("writes short pages as they are and compresses the rest, and both read the same", async () => {
  const bytes = await exportSlidesPdf(doc(h(1, text("Short")), h(1, text("Long")), p(text("Some words. ".repeat(30))), h(1, text("End"))));
  const objects = rawObjects(bytes);
  const isCompressed = objects.filter((object) => object.dict.startsWith("<</Type /Page ")).map((page) => {
    const id = Number(/\/Contents (\d+) 0 R/.exec(page.dict)![1]);
    return objects.find((object) => object.id === id)!.dict.includes("/FlateDecode");
  });
  expect(isCompressed).toEqual([false, true, false]);
  const { pageTexts } = await readPdf(bytes);
  ["Short", "Long", "End"].forEach((title, i) => expect(pageTexts[i]).toContain(title));
});

it("puts each link on its own page", async () => {
  const slides = Array.from({ length: 20 }, (_, i) => [h(1, text(`Slide ${i}`)), ...(i % 3 === 0 ? [p(text("one ", link(`https://example.com/${i}/a`)), text("two", link(`https://example.com/${i}/b`)))] : [])]).flat();
  const objects = rawObjects(await exportSlidesPdf(doc(...slides)));
  const pages = objects.filter((object) => object.dict.startsWith("<</Type /Page ")).map((page) =>
    [...(/\/Annots \[(.*?)\]/.exec(page.dict)?.[1] ?? "").matchAll(/(\d+) 0 R/g)].map((ref) => /\/URI \((.*?)\)/.exec(objects.find((object) => object.id === Number(ref[1]))!.dict)![1]),
  );
  expect(pages).toEqual(Array.from({ length: 20 }, (_, i) => (i % 3 === 0 ? [`https://example.com/${i}/a`, `https://example.com/${i}/b`] : [])));
});

describe("exportSlidesPdf on worst-case input", () => {
  async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; result: T | unknown }> {
    const attempt = async () => {
      try {
        return await run();
      } catch (error) {
        return error;
      }
    };
    await attempt();
    const { ms, value: result } = await timeFastestAsync(attempt);
    return { ms, result };
  }

  it("exports 1,000 one-line slides within the time budget", async () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 1000; i++) blocks.push(h(1, text(`Slide ${i}`)), p(text("body")));
    const { ms, result } = await timed(() => exportSlidesPdf(doc(...blocks)));
    expect(result).toBeInstanceOf(Uint8Array);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("exports one slide with 300 KB of text, with no break opportunity, within the time budget", async () => {
    const { ms, result } = await timed(() => exportSlidesPdf(doc(h(1, text("Big")), p(text("x".repeat(300_000))))));
    expect(result).toBeInstanceOf(Uint8Array);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("exports slides that each need several pages, 300 KB together, within the time budget", async () => {
    const crowded = Array.from({ length: 50 }, () => [h(1, text("Crowded")), ...Array.from({ length: 40 }, () => p(text("word ".repeat(30))))]).flat();
    const { ms, result } = await timed(() => exportSlidesPdf(doc(...crowded)));
    expect(result).toBeInstanceOf(Uint8Array);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses nesting 20,000 deep, and too much text, with the export's own error", async () => {
    let deep: Block = p(text("deep"));
    for (let i = 0; i < 20_000; i++) deep = { id: `q${i}`, type: "blockquote", children: [deep] };
    const nested = await timed(() => exportSlidesPdf(doc(h(1, text("T")), deep)));
    expect(nested.result).toMatchObject({ name: "PdfExportError", code: "too_deep" });
    expect(nested.ms).toBeLessThan(timeBudgetMs());
    const big = Array.from({ length: 21 }, () => p(text("y".repeat(100_000))));
    const large = await timed(() => exportSlidesPdf(doc(h(1, text("T")), ...big)));
    expect(large.result).toMatchObject({ name: "PdfExportError", code: "too_large" });
    expect(large.ms).toBeLessThan(timeBudgetMs());
  });
});

it("leaves out the empty blocks that keep the former places of blocks suggested to move, on slides and pages (#543)", async () => {
  const moved: Block = { ...p(text("moved")), suggestion: { kind: "move", suggestion: "s1", author: { kind: "user", id: "u1" }, from: "spot" } };
  const spot: Block = { ...p(), id: "spot", suggestion: { kind: "remove", suggestion: "s1", author: { kind: "user", id: "u1" }, moved: moved.id } };
  const [a, b] = [p(text("a")), p(text("b"))];
  const contents = async (bytes: Uint8Array) => pageContents(bytes);
  expect(await contents(await exportSlidesPdf(doc(a, spot, moved, b)))).toEqual(await contents(await exportSlidesPdf(doc(a, moved, b))));
  expect(await contents(await exportPdf(doc(a, spot, moved, b)))).toEqual(await contents(await exportPdf(doc(a, moved, b))));
});

describe("a chart on a slide of the PDF (#864)", () => {
  const spec = { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales by region", alt: "The sales chart" };
  const rows = [["Region", "Sales"], ["North", "120"], ["South", "80"], ["East", "95"], ["West", "60"]];
  const salesTable: Block = {
    id: "sales",
    type: "table",
    children: [
      ...rows[0]!.map((_, c): Block => ({ id: `sales-c${c}`, type: "table_column" })),
      ...rows.map((cells, r): Block => ({
        id: `sales-r${r}`,
        type: "table_row",
        attrs: { header: r === 0 },
        children: cells.map((value, c): Block => ({ id: `sales-r${r}c${c}`, type: "table_cell", attrs: { column: `sales-c${c}` }, children: [p(text(value))] })),
      })),
    ],
  };
  const chart = (attrs: Record<string, unknown> = {}): Block => ({ id: "chart", type: "chart", attrs: { spec, csv: "Region,Sales\nNorth,120\nSouth,80\n", ...attrs } as Block["attrs"] });
  /** The first series colour of the charts package's light theme, as the PDF writes it. */
  const bar = "0.145 0.49 0.878 rg";

  it("is drawn on the slide's one page under a heading, a line of text and a table", async () => {
    const bytes = await exportSlidesPdf(doc(h(1, text("Sales")), p(text("This quarter.")), salesTable, chart()));
    const read = await readPdf(bytes);
    expect(read.pageCount).toBe(1);
    expect(read.pageTexts[0]).toContain("Sales by region");
    expect(pageContents(bytes)[0]).toContain(bar);
  });

  it("shrinks with the text when several charts share a slide", async () => {
    const charts = [1, 2, 3].map((n) => ({ ...chart({ spec: { ...spec, title: `Chart ${n}` } }), id: `chart${n}` }));
    const read = await readPdf(await exportSlidesPdf(doc(h(1, text("Three")), ...charts)));
    expect(read.pageCount).toBe(1);
    for (const n of [1, 2, 3]) expect(read.pageTexts[0]).toContain(`Chart ${n}`);
  });

  it("shows its table's data as it is now, also when the table is on another slide", async () => {
    const read = await readPdf(await exportSlidesPdf(doc(h(1, text("Data")), salesTable, h(1, text("Chart")), chart({ csv: "Region,Sales\nStale,1\n", source: { tableId: "sales" } }))));
    expect(read.pageTexts[1]).toContain("West");
    expect(read.pageTexts[1]).not.toContain("Stale");
  });

  it("draws the arrow before a KPI's change instead of a question mark", async () => {
    const kpi = chart({ spec: { version: 1, type: "kpi", x: "Month", y: ["Sales"] }, csv: "Month,Sales\n2024-01,100\n2024-02,150\n" });
    const read = await readPdf(await exportPdf(doc(kpi)));
    expect(read.text).toContain("+50% vs Jan 2024");
    expect(read.text).not.toContain("?");
  });

  it("shrinks a chart that keeps its own proportions with the rest of a full slide", async () => {
    const csv = "Month,Sales\n2024-01,100\n2024-02,150\n2024-03,120\n2024-04,180\n";
    const spark = chart({ spec: { version: 1, type: "sparkline", x: "Month", y: ["Sales"] }, csv });
    const list = chart({ spec: { version: 1, type: "table", x: "Month", y: ["Sales"] }, csv });
    const read = await readPdf(await exportSlidesPdf(doc(h(1, text("Sales")), { ...spark, id: "spark" }, { ...list, id: "list" })));
    expect(read.pageCount).toBe(1);
  });

  it("puts the arrow of a chart label beside its text, however the label is anchored", () => {
    const fonts = createFontSet();
    const line = (anchor: string, isVertical = false) =>
      chartPaints({ svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><text x="100" y="100" font-size="10" fill="#000000" text-anchor="${anchor}"${isVertical ? ' transform="rotate(-90 100 100)"' : ""}>▲ North</text></svg>`, width: 200, height: 200, alt: "", isFixedShape: false }, 1, 0, fonts);
    for (const anchor of ["start", "middle", "end"]) {
      const paints = line(anchor);
      const arrow = paints.find((paint) => paint.kind === "shape")!;
      const words = paints.find((paint) => paint.kind === "text")!;
      const right = Math.max(...arrow.steps.flatMap((step) => (step.length > 1 ? [step[1] as number] : [])));
      expect(right, anchor).toBeLessThanOrEqual(words.x);
      expect(right, anchor).toBeGreaterThan(words.x - 5);
    }
    // A vertical label runs up the page, so its arrow is below the text.
    const upright = line("middle", true);
    const arrow = upright.find((paint) => paint.kind === "shape")!;
    const words = upright.find((paint) => paint.kind === "text")!;
    const top = Math.min(...arrow.steps.flatMap((step) => (step.length > 2 ? [step[2] as number] : [])));
    expect(top).toBeGreaterThanOrEqual(words.baseline);
    expect(top).toBeLessThan(words.baseline + 5);
  });
});
