import { describe, expect, it } from "vitest";
import { exportPdf } from "../src/index.ts";
import type { Fragment } from "../src/layout/blocks.ts";
import { paginate } from "../src/layout/pages.ts";
import { doc, h, p, text } from "./kit.ts";
import { readPdf } from "./read-pdf.ts";

const line = (keepWithPrevious = false, label = ""): Fragment & { label: string } => ({
  height: 10,
  spaceBefore: 0,
  keepWithPrevious,
  layers: [],
  links: [],
  anchors: [],
  quoteBars: [],
  label,
});

/** Lines of a paragraph with at least two lines on each side of a break, as layout marks them. */
const paragraph = (count: number, label: string) =>
  Array.from({ length: count }, (_, i) => line(i > 0 && (i < 2 || count - i < 2), `${label}${i + 1}`));

const labels = (pages: ReturnType<typeof paginate>) => pages.map((page) => page.map((item) => (item.fragment as ReturnType<typeof line>).label));

describe("paginate", () => {
  it("moves a paragraph that would leave one line at the bottom of a page (orphan)", () => {
    const pages = paginate([...paragraph(9, "a"), ...paragraph(4, "b")], 100);
    expect(labels(pages)).toEqual([
      ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"],
      ["b1", "b2", "b3", "b4"],
    ]);
  });

  it("carries two lines over rather than one (widow)", () => {
    const pages = paginate([...paragraph(7, "a"), ...paragraph(4, "b")], 100);
    expect(labels(pages)).toEqual([
      ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "b1", "b2"],
      ["b3", "b4"],
    ]);
  });

  it("keeps a heading with the start of the block after it", () => {
    const heading = line(false, "h");
    const next = paragraph(3, "p");
    next[0] = { ...next[0]!, keepWithPrevious: true };
    const pages = paginate([...paragraph(9, "a"), heading, ...next], 100);
    expect(labels(pages)).toEqual([["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"], ["h", "p1", "p2", "p3"]]);
  });

  it("breaks anyway when nothing on the page may start a new one", () => {
    const chain = Array.from({ length: 25 }, (_, i) => line(i > 0, `c${i + 1}`));
    expect(labels(paginate(chain, 100)).map((page) => page.length)).toEqual([10, 10, 5]);
  });

  it("drops the space above a fragment that starts a page, and puts a too-tall fragment on a page of its own", () => {
    const tall = { ...line(), height: 500, label: "tall" };
    const spaced = { ...line(), spaceBefore: 30, label: "spaced" };
    const pages = paginate([line(false, "x"), tall, spaced], 100);
    expect(labels(pages)).toEqual([["x"], ["tall"], ["spaced"]]);
    expect(pages[2]![0]).toMatchObject({ top: 0, space: 0 });
  });
});

describe("long documents", () => {
  const sentence = "The quick brown fox jumps over the lazy dog, and then it runs back again to where it started. ";
  const blocks = Array.from({ length: 40 }, (_, section) => [
    h(2, text(`Section ${section + 1}`)),
    ...Array.from({ length: 4 }, (_, i) => p(text(`S${section + 1}P${i + 1}: ${sentence.repeat(2 + ((section + i) % 4))}`))),
  ]).flat();

  it("fills pages in order, keeps headings with their text and points the outline at the right page", async () => {
    const pdf = await readPdf(await exportPdf(doc(...blocks), { footer: "{page}" }));
    expect(pdf.pageCount).toBeGreaterThan(10);

    const pageLines = pdf.pageTexts.map((page) => page.split("\n"));
    pageLines.forEach((page, index) => {
      // The footer is the page number; the line above it is never a lone heading.
      expect(page[page.length - 1]).toBe(String(index + 1));
      expect(page[page.length - 2]).not.toMatch(/^Section \d+$/);
    });

    // Paragraph labels appear in document order across pages.
    const order = pdf.text.match(/S\d+P\d+/g)!;
    expect(order).toEqual(blocks.filter((block) => block.type === "paragraph").map((_, i) => `S${Math.floor(i / 4) + 1}P${(i % 4) + 1}`));

    expect(pdf.outline).toHaveLength(40);
    for (const item of pdf.outline) expect(pageLines[item.page - 1]).toContain(item.title);
  });

  it("puts a heading near the bottom of a page on the next page, with its paragraph", async () => {
    // 30 one-line paragraphs (15.95 pt lines, 7.15 pt apart) leave room for the heading (14.3 + 22 pt) on the
    // 733.89 pt A4 column, but not for the paragraph after it.
    const filler = Array.from({ length: 30 }, (_, i) => p(text(`Line ${i + 1}`)));
    const pdf = await readPdf(await exportPdf(doc(...filler, h(2, text("Late heading")), p(text("Its paragraph")))));
    expect(pdf.pageCount).toBe(2);
    expect(pdf.pageTexts[1]!.split("\n").slice(0, 2)).toEqual(["Late heading", "Its paragraph"]);
  });
});
