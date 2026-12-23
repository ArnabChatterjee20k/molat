import type { Block } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { exportPptx, type PptxExportOptions } from "../src/index.ts";
import { slideTable, splitTable, tableHeight } from "../src/pptx/table.ts";
import { parseXml, type XmlElement } from "../src/xml.ts";
import { bold, code, doc, h, image, p, pngDataUrl, text, unzipText } from "./kit.ts";

/** Elements of a name, in document order. */
function all(root: XmlElement, name: string): XmlElement[] {
  const out: XmlElement[] = [];
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const element = stack.pop()!;
    if (element.name === name) out.push(element);
    for (let i = element.children.length - 1; i >= 0; i--) if (typeof element.children[i] !== "string") stack.push(element.children[i] as XmlElement);
  }
  return out;
}
const textOf = (element: XmlElement): string => all(element, "a:t").map((t) => t.children.join("")).join("");
const slideOf = async (blocks: Block[], n = 1) => parseXml(unzipText(await exportPptx(doc(...blocks)))[`ppt/slides/slide${n}.xml`]!);

type Cell = string | { text: string; colspan?: number; rowspan?: number; column?: number };
function table(id: string, rows: Cell[][], columnCount = rows[0]!.length): Block {
  return {
    id,
    type: "table",
    children: [
      ...Array.from({ length: columnCount }, (_, c): Block => ({ id: `${id}-c${c}`, type: "table_column" })),
      ...rows.map((cells, r): Block => ({
        id: `${id}-r${r}`,
        type: "table_row",
        attrs: { header: r === 0 },
        children: cells.map((cell, c): Block => {
          const at = typeof cell === "string" ? { text: cell } : cell;
          return { id: `${id}-r${r}x${c}`, type: "table_cell", attrs: { column: `${id}-c${at.column ?? c}`, colspan: at.colspan ?? 1, rowspan: at.rowspan ?? 1 }, children: [p(text(at.text))] };
        }),
      })),
    ],
  };
}
const sales = table("sales", [["Region", "Sales"], ["North", "120"], ["South", "80"]]);
const chart = (spec: Record<string, unknown> = {}, attrs: Record<string, unknown> = {}): Block => ({
  id: `chart${Math.random()}`,
  type: "chart",
  attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales by region", alt: "The sales chart", ...spec }, csv: "Region,Sales\nNorth,120\nSouth,80\n", ...attrs } as Block["attrs"],
});

interface Place {
  x: number;
  y: number;
  right: number;
  bottom: number;
}
/** Where each thing directly on the slide sits. */
function places(slide: XmlElement): Place[] {
  const tree = all(slide, "p:spTree")[0]!;
  return tree.children.flatMap((child): Place[] => {
    if (typeof child === "string" || !["p:sp", "p:pic", "p:grpSp", "p:graphicFrame"].includes(child.name)) return [];
    const [off, ext] = [all(child, "a:off")[0]!.attrs, all(child, "a:ext")[0]!.attrs];
    const [x, y] = [Number(off.x), Number(off.y)];
    return [{ x, y, right: x + Number(ext.cx), bottom: y + Number(ext.cy) }];
  });
}
/** Every pair on the slide is apart, and all of it is on the slide. */
function expectNoOverlap(slide: XmlElement): void {
  const found = places(slide);
  found.forEach((a, i) => {
    expect(a.right).toBeLessThanOrEqual(12192000);
    expect(a.bottom).toBeLessThanOrEqual(6858000);
    for (const b of found.slice(i + 1)) expect(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y, JSON.stringify([a, b])).toBe(true);
  });
}

describe("charts in PPTX (#893)", () => {
  it("draws a chart as shapes and labels in one group with its text alternative", async () => {
    const slide = await slideOf([h(1, text("Sales")), chart()]);
    const [group] = all(slide, "p:grpSp");
    expect(all(group!, "p:cNvPr")[0]!.attrs.descr).toBe("The sales chart");
    const labels = all(group!, "a:t").map((t) => t.children.join(""));
    expect(labels).toEqual(expect.arrayContaining(["Sales by region", "North", "South"]));
    // Two bars in the first series colour.
    const bars = all(group!, "p:sp").filter((shape) => all(shape, "a:srgbClr").some((color) => color.attrs.val === "257DE0"));
    expect(bars.flatMap((shape) => all(shape, "a:path"))).toHaveLength(2);
    const ids = all(slide, "p:cNvPr").map((element) => element.attrs.id);
    expect(new Set(ids).size).toBe(ids.length);
    expectNoOverlap(slide);
  });

  it.each(["bar", "line", "area", "pie", "donut", "histogram", "kpi", "sparkline", "heatmap", "scatter", "table"])("draws a %s chart with whole, finite numbers", async (type) => {
    const csv = "Month,Region,Sales,Units\n" + Array.from({ length: 8 }, (_, i) => `2024-0${i + 1},${i % 2 ? "North" : "South"},${100 + i * 13},${20 + i}`).join("\n");
    const specs: Record<string, unknown> = { histogram: { x: "Sales", y: undefined }, scatter: { x: "Sales", y: ["Units"] }, heatmap: { x: "Month", series: "Region" }, table: { x: "Month" } };
    const spec = { x: "Month", ...(specs[type] as object), type };
    const slide = await slideOf([h(1, text(type)), chart(JSON.parse(JSON.stringify({ ...(chart().attrs!.spec as object), ...spec })), { csv })]);
    expect(all(slide, "p:grpSp")).toHaveLength(1);
    for (const name of ["a:off", "a:ext", "a:pt", "a:ln"]) {
      for (const element of all(slide, name)) for (const [key, value] of Object.entries(element.attrs)) if (key !== "cap") expect(value, `${name} ${key}`).toMatch(/^-?\d+$/);
    }
  });

  it("shows the data of the table it follows, also from another slide", async () => {
    const slide = await slideOf([h(1, text("Data")), sales, h(1, text("Chart")), chart({}, { csv: "Region,Sales\nStale,1\n", source: { tableId: "sales" } })], 2);
    expect(textOf(slide)).toContain("North");
    expect(textOf(slide)).not.toContain("Stale");
  });

  it("writes a chart that can't be drawn, one past the limit, and one in the notes as its title", async () => {
    const slide = await slideOf([h(1, text("Bad")), chart({ x: "Nope", title: "No such column" })]);
    expect(all(slide, "p:grpSp")).toHaveLength(0);
    expect(textOf(slide)).toContain("No such column");
    const many = await slideOf([h(1, text("Many")), ...Array.from({ length: 103 }, () => chart({ type: "sparkline", title: "Tiny" }))]);
    expect(all(many, "p:grpSp")).toHaveLength(100);
    const parts = unzipText(await exportPptx(doc(h(1, text("A")), { id: "n", type: "notes", children: [chart()] })));
    expect(parts["ppt/notesSlides/notesSlide1.xml"]).toContain("Sales by region");
  });
});

describe("tables in PPTX (#893)", () => {
  it("writes a real table with its header row and text styles", async () => {
    const styled: Block = { ...sales, children: sales.children!.map((row, r) => (r === 3 ? { ...row, children: [{ ...row.children![0]!, children: [p(text("Bold", bold))] }, row.children![1]!] } : row)) };
    const slide = await slideOf([h(1, text("Sales")), styled]);
    const rows = all(slide, "a:tr").map((row) => all(row, "a:tc").map(textOf));
    expect(rows).toEqual([["Region", "Sales"], ["Bold", "120"], ["South", "80"]]);
    const isBold = (label: string) => all(slide, "a:r").find((run) => textOf(run) === label)!.children.some((child) => typeof child !== "string" && child.attrs.b === "1");
    expect([isBold("Region"), isBold("Bold"), isBold("120")]).toEqual([true, true, false]);
    expect(all(slide, "a:tblPr")[0]!.attrs.firstRow).toBe("1");
    // The text is in the table only.
    expect(all(slide, "p:sp")).toHaveLength(1);
    expectNoOverlap(slide);
  });

  it("keeps merged cells", async () => {
    const merged = table("m", [[{ text: "Wide", colspan: 2 }, { text: "C", column: 2 }], [{ text: "Tall", rowspan: 2 }, "x", "y"], [{ text: "z", column: 1 }, { text: "w", column: 2 }]], 3);
    const slide = await slideOf([merged]);
    const cells = all(slide, "a:tr").map((row) => all(row, "a:tc").map(({ attrs, ...cell }) => [textOf({ attrs, ...cell }), attrs.gridSpan ?? attrs.rowSpan ?? (attrs.hMerge ? "h" : attrs.vMerge ? "v" : "")]));
    expect(cells).toEqual([[["Wide", "2"], ["", "h"], ["C", ""]], [["Tall", "2"], ["x", ""], ["y", ""]], [["", "v"], ["z", ""], ["w", ""]]]);
  });

  it("puts a picture from a cell on the slide", async () => {
    const withPicture: Block = { ...sales, children: sales.children!.map((row, r) => (r === 3 ? { ...row, children: [{ ...row.children![0]!, children: [image(pngDataUrl, "Dot", 20, 20)] }, row.children![1]!] } : row)) };
    const slide = await slideOf([withPicture]);
    expect(all(slide, "p:pic")).toHaveLength(1);
    expectNoOverlap(slide);
  });

  it("writes a table too large for a slide as lines of text", async () => {
    const wide = table("wide", Array.from({ length: 51 }, (_, r) => Array.from({ length: 200 }, (_, c) => `${r}.${c}`)));
    const parts = unzipText(await exportPptx(doc(wide)));
    const slides = Object.keys(parts).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).map((name) => parseXml(parts[name]!));
    expect(slides.flatMap((slide) => all(slide, "a:tbl"))).toHaveLength(0);
    expect(slides.map(textOf).join()).toContain("50.199");
  });
});

describe("a slide with several things (#893)", () => {
  const long = Array.from({ length: 12 }, (_, i) => p(text(`Point ${i + 1} with enough words to fill a good part of the line it is on.`)));
  const tall = table("tall", Array.from({ length: 14 }, (_, r) => [`Row ${r}`, "Some text"]));
  it.each<[string, Block[]]>([
    ["text, a table and a chart", [p(text("Intro")), sales, chart()]],
    ["long text and a chart", [...long, chart()]],
    ["a tall table and a chart", [tall, chart()]],
    ["a table, a chart and a picture", [sales, chart(), image(pngDataUrl, "Dot", 400, 300)]],
    ["three charts", [chart(), chart(), chart()]],
  ])("places %s apart, on the slide", async (_name, blocks) => {
    const slide = await slideOf([h(1, text("Title")), ...blocks]);
    expect(all(slide, "p:grpSp").length).toBe(blocks.filter((block) => block.type === "chart").length);
    expectNoOverlap(slide);
  });

  it("keeps a chart clear of a table with line breaks in a cell, or much text in a cell over two rows", async () => {
    const lines = ["one", "two", "three", "four"].flatMap((word, i) => [...(i > 0 ? [{ type: "hard_break" }] : []), { text: word }]) as Block["content"];
    const broken = table("broken", [["A", "B"], ["1", "x"], ["2", "y"]]);
    const cell = broken.children![4]!.children![1]!;
    const withBreaks: Block = { ...broken, children: broken.children!.map((row) => ({ ...row, ...(row.children ? { children: row.children.map((each) => (each.id === cell.id ? { ...each, children: [{ id: "breaks", type: "paragraph", content: lines! }] } : each)) } : {}) })) };
    const heightOf = async (block: Block) => {
      const slide = await slideOf([h(1, text("Title")), block, chart()]);
      expectNoOverlap(slide);
      const frame = all(slide, "p:graphicFrame")[0]!;
      const size = Number(all(frame, "a:rPr")[0]!.attrs.sz);
      return { height: Number(all(frame, "a:ext")[0]!.attrs.cy), size };
    };
    const plain = await heightOf(broken);
    const breaks = await heightOf(withBreaks);
    expect(breaks.height).toBeGreaterThan((plain.height * breaks.size) / plain.size + 2 * breaks.size * 127 * 1.2);
    const words = "word ".repeat(120);
    const tall = table("tall", [["A", "B"], [{ text: words, rowspan: 2 }, "1"], [{ text: "2", column: 1 }]], 2);
    const spanning = await heightOf(tall);
    // 600 characters in half the slide's width take at least this many rows.
    expect(spanning.height).toBeGreaterThan(((600 * spanning.size * 127 * 0.5) / (10515600 / 2)) * spanning.size * 127);
  });

  it("draws the dots of a scatter as arcs, each where the chart has it", async () => {
    const slide = await slideOf([chart({ type: "scatter", x: "Sales", y: ["Sales"] })]);
    const dots = all(slide, "a:path").filter((path) => all(path, "a:arcTo").length > 0);
    expect(dots).toHaveLength(2);
    for (const dot of dots) {
      const [first, second] = all(dot, "a:arcTo").map((arc) => arc.attrs);
      expect([first!.stAng, first!.swAng, second!.stAng, second!.swAng]).toEqual(["0", "10800000", "10800000", "10800000"]);
      const start = all(dot, "a:pt")[0]!.attrs;
      // An arc starts at the dot's right, so the whole dot is inside the shape.
      expect(Number(start.x) - 2 * Number(first!.wR)).toBeGreaterThanOrEqual(-2);
      expect(Number(start.y) - Number(first!.hR)).toBeGreaterThanOrEqual(-2);
      expect(Number(start.x)).toBeLessThanOrEqual(Number(dot.attrs.w));
    }
  });

  it("sets text after code in the slide's own font", async () => {
    const slide = await slideOf([p(text("a", code)), p(text("b"))]);
    expect(all(slide, "a:r").map((run) => all(run, "a:latin")[0]!.attrs.typeface)).toEqual(["Consolas", "+mn-lt"]);
  });

  it("writes the most charts and table cells a deck draws within the time budget", async () => {
    const points = "Region,Sales\n" + Array.from({ length: 2_000 }, (_, i) => `r${i},${i % 97}`).join("\n");
    const blocks = [...Array.from({ length: 100 }, () => chart({ type: "scatter", x: "Sales" }, { csv: points.replace(/r/g, "") })), table("big", Array.from({ length: 50 }, () => Array.from({ length: 100 }, () => "x")))];
    const { ms } = await timeFastestAsync(() => exportPptx(doc(...blocks)));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("a slide with more text than fits (#958)", () => {
  const slidesOf = async (...blocks: Block[]) => {
    const parts = unzipText(await exportPptx(doc(...blocks)));
    const count = Object.keys(parts).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length;
    return Array.from({ length: count }, (_, i) => parseXml(parts[`ppt/slides/slide${i + 1}.xml`]!));
  };
  const scaleOf = (slide: XmlElement) => all(slide, "a:normAutofit").map((fit) => fit.attrs.fontScale).find((scale) => scale !== undefined);
  const numbered = (count: number) => Array.from({ length: count }, (_, i) => p(text(`Line ${i + 1}.`)));
  const lineCounts = (slides: XmlElement[]) => slides.map((slide) => textOf(slide).match(/Line \d+\./g)?.length ?? 0);

  it("says how much smaller the text is set, and nothing when it fits", async () => {
    expect(scaleOf((await slidesOf(h(1, text("T")), ...numbered(5)))[0]!)).toBeUndefined();
    const slides = await slidesOf(h(1, text("T")), ...numbered(12));
    expect(slides).toHaveLength(1);
    expect(Number(scaleOf(slides[0]!))).toBeGreaterThanOrEqual(50_000);
    expect(Number(scaleOf(slides[0]!))).toBeLessThan(100_000);
  });

  it("goes on over more slides at 12 points, with every line once and the title above", async () => {
    const slides = await slidesOf(h(1, text("Long")), ...numbered(40), h(1, text("Next")));
    expect(slides.length).toBeGreaterThan(2);
    expect(slides.map((slide) => textOf(slide)).join("").match(/Line \d+\./g)).toEqual(Array.from({ length: 40 }, (_, i) => `Line ${i + 1}.`));
    for (const count of lineCounts(slides).slice(0, -2)) expect(count).toBeGreaterThan(10);
    expect(textOf(slides[1]!)).toContain(`Long (2/${slides.length - 1})`);
    expect(textOf(slides.at(-1)!)).toBe("Next");
    expect(scaleOf(slides[0]!)).toBe("50000");
  });

  it("keeps a heading with the text below it, and figures on the first slide", async () => {
    for (let before = 14; before < 20; before++) {
      const slides = await slidesOf(h(1, text("T")), ...numbered(before), h(2, text("Section")), ...numbered(20));
      const withHeading = slides.find((slide) => textOf(slide).includes("Section"))!;
      expect(textOf(withHeading)).toMatch(/SectionLine 1\./);
    }
    const [first, ...others] = await slidesOf(h(1, text("T")), chart(), ...numbered(40));
    expect(all(first!, "p:grpSp")).toHaveLength(1);
    expect(lineCounts([first!])[0]).toBeGreaterThan(10);
    expect(others.length).toBeGreaterThan(0);
    for (const slide of others) expect(all(slide, "p:grpSp")).toHaveLength(0);
  });

  it("splits a paragraph longer than a slide at spaces, and text without spaces between characters", async () => {
    const words = Array.from({ length: 1_500 }, (_, i) => `word${i}`).join(" ");
    const slides = await slidesOf(p(text(words)));
    expect(slides.length).toBeGreaterThan(1);
    expect(slides.map(textOf).join(" ")).toBe(words);
    const faces = "\u{1F600}".repeat(4_000);
    expect((await slidesOf(p(text(faces)))).map(textOf).join("")).toBe(faces);
  });

  it("splits 300 KB of text on one slide within the time budget", async () => {
    const blocks = [p(text("x".repeat(150_000))), p(text("\n".repeat(3_000))), p(text("word ".repeat(30_000)))];
    await exportPptx(doc(...blocks));
    const { ms } = await timeFastestAsync(() => exportPptx(doc(...blocks)));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("crowded PowerPoint slides (the review of #933)", () => {
  const slidesWith = async (options: PptxExportOptions, ...blocks: Block[]) => {
    const files = unzipText(await exportPptx(doc(...blocks), options));
    const count = Object.keys(files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length;
    return Array.from({ length: count }, (_, i) => parseXml(files[`ppt/slides/slide${i + 1}.xml`]!));
  };
  const slidesOf = (...blocks: Block[]) => slidesWith({}, ...blocks);
  const rows = (count: number) => Array.from({ length: count }, (_, i) => [`Region ${i + 1}`, `${i}`, "Yes"]);
  const long = (count: number) => table("long", [["Region", "Sales", "Open"], ...rows(count)]);

  it.each([
    ["alone", []],
    ["below a line of text", [p(text("Every region."))]],
    ["with a chart", [chart()]],
    ["below much text", Array.from({ length: 12 }, (_, i) => p(text(`Line ${i} of the text above the table.`)))],
  ] as [string, Block[]][])("goes on over more slides with a long table %s: every row once, under its header", async (_, others) => {
    const slides = await slidesOf(h(1, text("Regions")), ...others, long(40));
    expect(slides.length).toBeGreaterThan(2);
    for (const slide of slides) expectNoOverlap(slide);
    const tables = slides.flatMap((slide) => all(slide, "a:tbl"));
    for (const each of tables) expect(textOf(all(each, "a:tr")[0]!)).toBe("RegionSalesOpen");
    expect(tables.flatMap((each) => all(each, "a:tr").slice(1).map((row) => textOf(all(row, "a:tc")[0]!)))).toEqual(rows(40).map(([name]) => name));
    expect(new Set(tables.flatMap((each) => all(each, "a:rPr").map((run) => run.attrs.sz)))).toEqual(new Set(["1200"]));
    expect(textOf(slides[slides.length - 1]!)).toContain(`Regions (${slides.length}/${slides.length})`);
  });

  it("doesn't cut a long table through a cell that covers several rows", async () => {
    const cells: Cell[][] = [["Region", "Sales"]];
    for (let i = 0; i < 12; i++) cells.push([{ text: `Group ${i}`, rowspan: 3 }, "1"], [{ text: "2", column: 1 }], [{ text: "3", column: 1 }]);
    const slides = await slidesOf(h(1, text("Groups")), table("groups", cells, 2));
    expect(slides.length).toBeGreaterThan(1);
    for (const slide of slides) {
      expectNoOverlap(slide);
      const shown = all(all(slide, "a:tbl")[0]!, "a:tr").slice(1);
      expect(shown.length % 3).toBe(0);
      shown.forEach((row, i) => expect(all(row, "a:tc")[0]!.attrs.vMerge).toBe(i % 3 === 0 ? undefined : "1"));
    }
  });

  it("leaves the repeated header out above a row that only fits without it", () => {
    const lines: Record<string, number> = { tall: 4, last: 1 };
    const read = slideTable(table("t", [["Head"], ["a"], ["tall"], ["last"]]), 100, (cell) => {
      const name = cell.children![0]!.content!.map((part) => ("text" in part ? part.text : "")).join("");
      return { lines: [name], lengths: Array.from({ length: lines[name] ?? 1 }, () => 1) };
    })!;
    // At 12 points a row of one line is 274,320 high and one of four lines 822,960.
    const parts = splitTable(read, 5_000_000, 1200, 1_000_000, 1_000_000);
    expect(parts.map((part) => part!.rows)).toEqual([[0, 1], [2], [0, 3]]);
    expect(parts.map((part) => tableHeight(part!, 5_000_000, 1200) <= 1_000_000)).toEqual([true, true, true]);
    expect(parts.map((part) => [...part!.texts.values()].flatMap((text) => text.lines))).toEqual([["Head", "a"], ["tall"], ["Head", "last"]]);
  });

  it("gives a table its own slide when it is too high for its place beside a chart", async () => {
    // At 10 points it fits the slide's full width, but not half of it.
    const tall = table("tall", [["A", "B"], ["word ".repeat(350), "x"]]);
    for (const above of [[], [p(text("Above."))]]) {
      const slides = await slidesOf(h(1, text("Title")), ...above, tall, chart());
      expect(slides.map((slide) => [all(slide, "a:tbl").length, all(slide, "p:grpSp").length])).toEqual([[0, 1], [1, 0]]);
      for (const slide of slides) expectNoOverlap(slide);
    }
  });

  it("writes many headings in a row on a few slides", async () => {
    const headings = Array.from({ length: 30 }, (_, i) => h(2, text(`Heading ${i}`)));
    // Left to the document, the level would be 2, with a slide for each heading.
    const slides = await slidesWith({ headingLevel: 1 }, h(1, text("Contents")), ...headings);
    expect(slides.length).toBeLessThanOrEqual(5);
    const found = slides.map(textOf).join(" ").match(/Heading \d+/g)!;
    expect(new Set(found).size).toBe(30);
  });

  it("counts Chinese and Japanese characters as wide", async () => {
    const slides = await slidesOf(h(1, text("Title")), ...Array.from({ length: 10 }, () => p(text("日本語の文章".repeat(35)))));
    const first = all(slides[0]!, "a:p").filter((paragraph) => /日本/.test(textOf(paragraph)));
    // At 12 points a line holds about 69 of them, so 210 take 4 lines; the box has room for 21 lines or fewer.
    expect(first.length).toBeLessThanOrEqual(6);
    expect(slides.map(textOf).join("").match(/日本語の文章/g)).toHaveLength(350);
  });

  it("cuts between words when the cut falls in a bold run, and keeps every word", async () => {
    // The first word grows, so that some cut falls inside a bold word.
    for (let length = 1; length <= 12; length++) {
      const content = [text("a".repeat(length)), ...Array.from({ length: 300 }, (_, i) => (i % 2 ? text(`boldword${i}`, bold) : text(` plain${i} text `)))];
      const slides = await slidesOf(h(1, text("Title")), p(...content));
      expect(slides.length).toBeGreaterThan(1);
      const bodies = slides.map((slide) => all(slide, "p:sp").slice(1).map(textOf).join("").trim());
      expect(bodies.flatMap((body) => body.split(/\s+/)), `${length}`).toEqual(content.map((run) => ("text" in run ? run.text : "")).join("").trim().split(/\s+/));
    }
  });

  it("repeats a very long title shortened, so the file stays small", async () => {
    const bytes = await exportPptx(doc(h(1, text("Title ".repeat(4_000))), { id: "code", type: "code_block", content: [{ text: "x\n".repeat(4_000) }] }));
    const files = unzipText(bytes);
    const total = Object.values(files).reduce((sum, file) => sum + file.length, 0);
    expect(total).toBeLessThan(3_000_000);
    expect(textOf(parseXml(files["ppt/slides/slide2.xml"]!))).toContain("…");
  });
});
