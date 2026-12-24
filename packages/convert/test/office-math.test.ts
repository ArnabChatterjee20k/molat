// Formulas written to Word and PowerPoint as equations (#1130).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Block, Inline } from "@molat/engine";
import { maxDrawnMath, readTex, type MathNode } from "@molat/engine/math";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { equationTex } from "../src/docx/equation-tex.ts";
import { exportDocx, exportPptx, importDocx, importDocxWithReview } from "../src/index.ts";
import { OfficeMath } from "../src/office-math.ts";
import { parseXml } from "../src/xml.ts";
import { doc, h, li, p, quote, text, ul, unzipText, withoutIds } from "./kit.ts";

const tex = String.raw;
const inline = (value: string): Inline => ({ type: "math", attrs: { tex: value } });
const block = (value: string): Block => ({ id: "m", type: "math_block", attrs: { tex: value } });
const officeMath = (value: string, isBlock = false) => new OfficeMath().xml(value, isBlock, () => "");
const andBack = (value: string): string | null => {
  const xml = officeMath(value);
  return xml === null ? null : equationTex(parseXml(xml.replace("<m:oMath>", '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">')));
};
const drawing = (value: string): MathNode => {
  const reading = readTex(value);
  if (!reading.ok) throw new Error(`${value}: ${reading.problem}`);
  return reading.math;
};
/** What is seen of a formula, in order: its characters, without spaces. */
function seen({ tag, text, attributes, children = [] }: MathNode): string {
  const [base, mark] = children;
  // A limit below and one above say the same in either order.
  if (tag === "munder" && base!.tag === "mover" && !attributes?.accentunder && !base!.attributes?.accent) return seen(base!.children![0]!) + seen(mark!) + seen(base!.children![1]!);
  // Primes side by side look like one sign for them.
  return (text ?? children.map(seen).join("")).replace(/\s/g, "").replaceAll("″", "′′").replaceAll("‴", "′′′");
}

describe("a formula as an Office equation", () => {
  it.each([
    tex`\frac{-b \pm \sqrt{b^2-4ac}}{2a}`,
    tex`\sqrt[3]{x+1}+e^{i\pi}+x_1^2`,
    tex`\sum_{i=1}^{n} i^2 = \frac{n(n+1)(2n+1)}{6}`,
    tex`\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}`,
    tex`\int\limits_a^b x`,
    tex`\sum_i \sum_j a_{ij} + \prod_{k} b_k`,
    tex`\begin{pmatrix} a & b \\ c & d \end{pmatrix}`,
    tex`\begin{bmatrix}a&\\&b\end{bmatrix}`,
    tex`\begin{array}{lr} a & b \\ c & d\end{array}`,
    tex`f(x)=\begin{cases} 1 & \text{if } x>0 \\ 0 & \text{otherwise}\end{cases}`,
    tex`\begin{aligned} a &= b+c \\ d+e &= f \end{aligned}`,
    tex`\lim_{x \to 0} \frac{\sin x}{x} = 1`,
    tex`2\sin^2 x + \log(x+1)\cos y`,
    tex`\operatorname*{argmax}_x \operatorname{rank} A`,
    tex`\hat{x}+\bar{y}+\vec{v}+\overline{abc}+\widehat{ab}+\underline{x}+\dddot{x}+\overleftarrow{x}`,
    tex`\binom{n}{k}^2`,
    tex`\left. \frac{df}{dx} \right|_{x=0}`,
    tex`\underbrace{a+b}_{n} \xrightarrow[b]{a} \overset{c}{d}`,
    tex`\nabla \cdot \mathbf{E} = \frac{\rho}{\varepsilon_0}, \alpha \in \mathbb{R}`,
    tex`f'(x)=f''+x'^2`,
    tex`{x^2}^3+{ab}^2+{}^{14}_6C`,
    tex`a\,b\;c\quad d~e\ f\:g\enspace h`,
    tex`50\% \$ \# a\_b \& c \not= \neq`,
    tex`\boxed{E=mc^2} \phantom{x} \sum + \frac{}{}`,
  ])("reads back as the same drawing: %s", (value) => {
    const back = andBack(value);
    expect(back).not.toBeNull();
    expect(drawing(back!)).toEqual(drawing(value));
  });

  it("puts a limit and what follows it in one function, so a fraction isn't taken apart", () => {
    expect(officeMath(tex`\lim_{x \to 0} \frac{a}{x} = 1`)).toMatch(/<m:func><m:fName><m:limLow>.*<\/m:fName><m:e><m:f>.*<\/m:f><\/m:e><\/m:func>/);
  });

  it("puts the limits of a sum beside it in a line of text, and above and below in a formula of its own", () => {
    expect(officeMath(tex`\sum_i i`)).toContain('<m:limLoc m:val="subSup"/>');
    expect(officeMath(tex`\sum_i i`, true)).toContain('<m:limLoc m:val="undOvr"/>');
  });

  it("is null for TeX that can't be drawn or shows nothing", () => {
    for (const value of ["", " ", "{}", tex`\foo`, "x^", "x".repeat(10_001)]) expect(officeMath(value), value).toBeNull();
  });

  it("shows the same characters, in the same order, for any formula", () => {
    const formula = fc.letrec<{ part: string; some: string }>((tie) => ({
      some: fc.array(tie("part"), { minLength: 1, maxLength: 4 }).map((parts) => parts.join(" ")),
      part: fc.oneof(
        { maxDepth: 4 },
        fc.constantFrom(..."abxyz0123+-=,()[]|/'.".split(""), "\\alpha", "\\Gamma", "\\leq", "\\to", "\\infty", "\\sum", "\\int", "\\sin", "\\lim", "\\,", "\\quad", "\\&", "\\%", "\\{", "\\}", tex`\text{if a}`, tex`\mathbf{v}`, tex`\mathbb{R}`, tex`\bmod`),
        fc.tuple(tie("some"), tie("some"), fc.constantFrom("frac", "binom", "overset", "underset")).map(([a, b, name]) => `\\${name}{${a}}{${b}}`),
        fc.tuple(tie("some"), fc.constantFrom("sqrt", "hat", "vec", "overline", "underline", "underbrace", "boxed")).map(([a, name]) => `\\${name}{${a}}`),
        fc.tuple(tie("part"), tie("some")).map(([a, b]) => `{${a}}_{${b}}`),
        fc.tuple(tie("some"), tie("some"), fc.constantFrom("\\sum", "\\int", "\\lim", "x", "\\sin")).map(([a, b, base]) => `${base}_{${a}}^{${b}}`),
        fc.tuple(tie("some"), fc.constantFrom("(", "[", "\\{", "|", "."), fc.constantFrom(")", "]", "\\}", "|", ".")).map(([a, open, close]) => `\\left${open}${a}\\right${close}`),
        fc.tuple(tie("some"), tie("some"), fc.constantFrom("matrix", "pmatrix", "cases", "aligned", "gathered")).map(([a, b, name]) => `\\begin{${name}}${a}${name === "gathered" ? "\\\\" : "&"}${b}\\end{${name}}`),
      ),
    })).some;
    let same = 0;
    fc.assert(
      fc.property(formula, (value) => {
        const reading = readTex(value);
        if (!reading.ok || seen(reading.math) === "") return;
        const back = andBack(value);
        if (back === null) throw new Error("can't be read back");
        expect(seen(drawing(back))).toBe(seen(reading.math));
        same++;
      }),
      { numRuns: propertyRuns() },
    );
    expect(same).toBeGreaterThan(propertyRuns() / 3);
  });

  it("stops when a document has had its share, which leaves the rest as code", () => {
    const writer = new OfficeMath();
    const long = "x_1".repeat(3_000);
    const written = Array.from({ length: 200 }, () => writer.xml(long, false, () => ""));
    expect(written[0]).not.toBeNull();
    expect(written.at(-1)).toBeNull();
    expect(written.join("").length).toBeLessThanOrEqual(maxDrawnMath);
  });

  it.each<[string, string]>([
    ["sums in a row", "\\sum ".repeat(1_900)],
    ["functions in a row", "\\sin ".repeat(1_900) + "x"],
    ["deep fractions and brackets", "\\left(\\frac{\\sum ".repeat(9) + "x" + "}{y}\\right)".repeat(9)],
    ["primes, scripts and letters", "x'_1^2".repeat(1_000)],
    ["one long row among many short ones", tex`\begin{matrix}` + "a&".repeat(2_000) + "\\\\a".repeat(1_900) + tex`\end{matrix}`],
  ])("writes %s in bounded time, no deeper than a reader takes", (_name, value) => {
    expect(readTex(value).ok).toBe(true);
    const { ms, value: xml } = timeFastest(() => officeMath(value));
    expect(ms).toBeLessThan(timeBudgetMs());
    let depth = 0;
    let deepest = 0;
    for (const [tag] of xml!.matchAll(/<[^>]*>/g)) {
      if (tag.startsWith("</")) depth--;
      else if (!tag.endsWith("/>")) deepest = Math.max(deepest, ++depth);
    }
    expect(deepest).toBeLessThan(150);
  });
});

describe("a Word document with formulas", () => {
  it("comes back as it was", async () => {
    const blocks = [h(1, text("On "), inline(tex`\pi r^2`)), p(text("so "), inline("x^2"), text(".")), block(tex`\frac{a}{b}`), ul(li(p(text("item")), block("y+1"))), quote(block("z"))];
    expect(withoutIds(await importDocx(await exportDocx(doc(...blocks))))).toEqual(withoutIds(doc(...blocks)));
  });

  it("keeps a formula that is suggested, and its thread", async () => {
    const author = { kind: "user", id: "ann" } as const;
    const marked: Inline = { ...inline("x^2"), marks: [{ type: "insertion", attrs: { suggestion: "s1", author } }, { type: "comment", attrs: { thread: "t1" } }] };
    const removed: Block = { ...block("y"), suggestion: { kind: "remove", suggestion: "s2", author } };
    const file = await exportDocx(doc(p(text("a "), marked), removed, p(text("end"))), { suggestionsAs: "markup", threads: [{ id: "t1", isResolved: false, comments: [{ author, createdAt: null, body: "Why?" }] }] });
    const back = await importDocxWithReview(file);
    expect(back.threads).toHaveLength(1);
    expect(back.doc.blocks[0]!.content![1]).toMatchObject({ type: "math", attrs: { tex: "x^2" }, marks: expect.arrayContaining([expect.objectContaining({ type: "insertion" }), expect.objectContaining({ type: "comment" })]) });
    expect(back.doc.blocks[1]).toMatchObject({ content: [{ type: "math", attrs: { tex: "y" } }], suggestion: { kind: "remove" } });
  });

  it("names Office math only when it has some", async () => {
    const xmlOf = async (...blocks: Block[]) => unzipText(await exportDocx(doc(...blocks)))["word/document.xml"]!;
    expect(await xmlOf(p(text("a")))).not.toContain("xmlns:m=");
    expect(await xmlOf(p(inline("a")))).toContain("xmlns:m=");
  });
});

describe("a presentation with formulas", () => {
  const slideOf = async (...blocks: Block[]) => unzipText(await exportPptx(doc(...blocks)))["ppt/slides/slide1.xml"]!;

  it("has each shape with a formula twice: with equations, and with TeX for programs without them", async () => {
    const slide = await slideOf(h(1, text("Area "), inline("r^2")), p(text("so "), inline("x^2")), block(tex`\frac{a}{b}`));
    const shapes = [...slide.matchAll(/<mc:AlternateContent [^>]*><mc:Choice [^>]*Requires="a14">(.*?)<\/mc:Choice><mc:Fallback>(.*?)<\/mc:Fallback><\/mc:AlternateContent>/gs)];
    expect(shapes).toHaveLength(2);
    for (const [, equations, code] of shapes) {
      expect(equations).toContain("<a14:m><m:oMath");
      expect(code).not.toContain("a14:m");
      expect(code).toContain("Consolas");
      expect(/<p:cNvPr id="(\d+)"/.exec(code!)![1]).toBe(/<p:cNvPr id="(\d+)"/.exec(equations!)![1]);
    }
    expect(shapes[1]![1]).toContain("<a14:m><m:oMathPara");
    expect(shapes[1]![2]).toContain(`<a:t>${tex`\frac{a}{b}`}</a:t>`);
    expect(() => parseXml(slide)).not.toThrow();
  });

  it("names a link beside a formula once, for both forms", async () => {
    const parts = unzipText(await exportPptx(doc(h(1, text("Title")), p({ text: "see", marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }, inline("x^2")))));
    expect(parts["ppt/slides/_rels/slide1.xml.rels"]!.match(/example\.com/g)).toHaveLength(1);
    expect(parts["ppt/slides/slide1.xml"]!.match(/hlinkClick/g)).toHaveLength(2);
  });

  it("writes a slide without formulas once, and notes with TeX", async () => {
    expect(await slideOf(h(1, text("Title")), p(text("so")))).not.toContain("AlternateContent");
    const notes: Block = { id: "n", type: "notes", children: [p(inline("x^2"))] };
    const parts = unzipText(await exportPptx(doc(h(1, text("Title")), notes)));
    expect(parts["ppt/notesSlides/notesSlide1.xml"]).toContain("<a:t>x^2</a:t>");
  });

  it("goes on over more slides when tall equations don't fit on one", async () => {
    const parts = unzipText(await exportPptx(doc(h(1, text("Title")), ...Array.from({ length: 20 }, (_, i) => ({ ...block(tex`\frac{a}{b}`), id: `m${i}` })))));
    expect(Object.keys(parts).filter((name) => /slides\/slide\d+\.xml$/.test(name)).length).toBeGreaterThan(1);
  });
});

it("writes many formulas in bounded time", async () => {
  const file = doc(...Array.from({ length: 300 }, (_, i) => ({ ...block(tex`\sum_{i=1}^{n} \frac{x_i^2}{\sqrt{y}}`), id: `m${i}` })));
  for (const write of [exportDocx, exportPptx]) {
    const { ms } = await timeFastestAsync(() => write(file));
    expect(ms).toBeLessThan(timeBudgetMs());
  }
});
