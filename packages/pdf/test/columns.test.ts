// Columns in a PDF: side by side, going on over pages without losing text.
import { describe, expect, it } from "vitest";
import type { Block } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { exportPdf } from "../src/index.ts";
import { createFontSet } from "../src/fonts/faces.ts";
import { layoutBlocks } from "../src/layout/blocks.ts";
import { paginate } from "../src/layout/pages.ts";
import { codeBlock, doc, h, image, li, link, p, pngDataUrl, quote, text, ul, withId } from "./kit.ts";
import { readPdf } from "./read-pdf.ts";

let next = 0;
const column = (...children: Block[]): Block => ({ id: `col${++next}`, type: "layout_column", children });
const columns = (...children: Block[]): Block => ({ id: `cols${++next}`, type: "column_layout", children });
const page = { x: 54, width: 487, height: 734, fontSize: 11 };

/** Each word of the document with the page it is on and where it stands, in points from the top left of the text area. */
function words(blocks: Block[], width = page.width) {
  const { fragments } = layoutBlocks(blocks, { fonts: createFontSet(), images: new Map(), ...page, width });
  const pages = paginate(fragments, page.height);
  return pages.flatMap((placed, index) =>
    placed.flatMap(({ fragment, top }) => {
      expect(top + fragment.height).toBeLessThanOrEqual(page.height + 0.01);
      return fragment.layers.flatMap((layer) => layer.paints.flatMap((paint) => (paint.kind === "text" && paint.text.trim() ? [{ word: paint.text.trim(), page: index, x: paint.x, y: top + paint.baseline }] : [])));
    }),
  );
}
const numbered = (name: string, count: number) => Array.from({ length: count }, (_, index) => p(text(`${name}${index}`)));

describe("columns in a PDF", () => {
  it.each([2, 3, 4])("%i stand side by side, evenly wide, with what follows below", (count) => {
    const shown = words([p(text("before")), columns(...Array.from({ length: count }, (_, index) => column(p(text(`c${index}`)), p(text(`d${index}`))))), p(text("after"))]);
    const at = (word: string) => shown.find((one) => one.word === word)!;
    const first = at("c0");
    const step = at("c1").x - first.x;
    for (let index = 0; index < count; index++) {
      expect(at(`c${index}`).y).toBeCloseTo(first.y, 3);
      expect(at(`c${index}`).x).toBeCloseTo(page.x + step * index, 3);
    }
    expect(at("after").y).toBeGreaterThan(at("d0").y);
    expect(at("after").x).toBeCloseTo(page.x, 3);
  });

  it("go on side by side over the next pages, each from where it stopped", () => {
    const shown = words([p(text("before")), columns(column(...numbered("a", 90)), column(...numbered("b", 50))), p(text("after"))]);
    expect(shown.filter(({ word }) => word.startsWith("a") && word !== "after").map(({ word }) => word)).toEqual(Array.from({ length: 90 }, (_, index) => `a${index}`));
    expect(shown.filter(({ word }) => word.startsWith("b") && word !== "before").map(({ word }) => word)).toEqual(Array.from({ length: 50 }, (_, index) => `b${index}`));
    expect(shown.find(({ word }) => word === "a0")!.page).toBe(0);
    expect(shown.find(({ word }) => word === "b49")!.page).toBe(1);
    expect(shown.at(-1)).toMatchObject({ word: "after", page: 2 });
  });

  it("follow one another where they would be too narrow, or are not two to four", () => {
    const pair = columns(column(p(text("a"))), column(p(text("b"))));
    for (const shown of [words([pair], 150), words([columns(column(p(text("a"))))]), words([columns(...Array.from({ length: 5 }, (_, index) => column(p(text(`c${index}`)))))])]) {
      expect(new Set(shown.map(({ x }) => x)).size).toBe(1);
      expect(shown.map(({ y }) => y)).toEqual(shown.map(({ y }) => y).sort((a, b) => a - b));
    }
  });

  it("keep every kind of block, links into them, headings in the outline, and the reading order", async () => {
    const left = column(withId("target", h(2, text("Left heading"))), ul(li(p(text("item")))), codeBlock("let x"));
    const right = column(quote(p(text("quoted"))), image(pngDataUrl, "dot", 10, 10), p(text("last")));
    const pdf = await readPdf(await exportPdf(doc(p(text("go", link("#target"))), columns(left, right), p(text("end")))));
    expect(pdf.outline.map(({ title }) => title)).toEqual(["Left heading"]);
    const shown = pdf.pageTexts.join("\n");
    for (const word of ["Left heading", "item", "let x", "quoted", "last", "end"]) expect(shown).toContain(word);
    expect(shown.indexOf("let x")).toBeLessThan(shown.indexOf("quoted"));
  });

  it("refuse more pages than an export writes", () => {
    const long = columns(column(p(text("word ".repeat(20_000)))), column(p(text("b"))));
    const laidOut = (height: number) => () => layoutBlocks([long], { fonts: createFontSet(), images: new Map(), ...page, width: 240, height });
    expect(laidOut(page.height)).not.toThrow();
    expect(laidOut(24)).toThrow(expect.objectContaining({ name: "PdfExportError", code: "too_large" }));
  });

  it("long, many and nested columns lay out within budget", () => {
    const long = columns(...[1, 2, 3, 4].map(() => column(p(text("word ".repeat(8_000))))));
    const many = columns(...Array.from({ length: 5_000 }, () => column(p(text("x")))));
    let nested: Block = p(text("deep"));
    for (let depth = 0; depth < 100; depth++) nested = columns(column(nested), column(p(text("x"))));
    for (const block of [long, many, nested]) {
      const { ms } = timeFastest(() => words([block]));
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });
});
