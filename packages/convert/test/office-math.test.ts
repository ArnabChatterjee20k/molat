// Formulas written to Word and PowerPoint as equations (#1130).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Block, Inline } from "@molat/engine";
import { maxDrawnMath, readTex, type MathNode } from "@molat/engine/math";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { equationTex } from "../src/docx/equation-tex.ts";
import { exportDocx, exportPptx, importDocx, importDocxWithReview } from "../src/index.ts";
import { maxWrittenTex, OfficeMath } from "../src/office-math.ts";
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
    "x=5\\ ",
    tex`\boxed{E=mc^2} \phantom{x} \sum + \frac{}{}`,
    "x^{a\\ }",
  ])("reads back as the same drawing: %s", (value) => {
    const back = andBack(value);
    expect(back).not.toBeNull();
    expect(drawing(back!)).toEqual(drawing(value));
  });

  it("keeps an & in a name in aligned lines, where Office takes a plain one for an alignment mark", () => {
    const value = tex`\begin{aligned} A &= \operatorname{R\&D} x+\operatorname*{Q\&A}_y z \\ B &= \& \end{aligned}`;
    expect(officeMath(value)!.match(/<m:lit\/>/g)).toHaveLength(3);
    expect(seen(drawing(andBack(value)!))).toBe("A=R&Dx+Q&AyzB=&");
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
        fc.constantFrom(..."abxyz0123+-=,()[]|/'.".split(""), "\\alpha", "\\Gamma", "\\leq", "\\to", "\\infty", "\\sum", "\\int", "\\sin", "\\lim", "\\not\\int", "\\not\\sum", "\\not=", "\\,", "\\ ", "\\quad", "\\&", "\\%", "\\{", "\\}", tex`\text{if a}`, tex`\mathbf{v}`, tex`\mathbb{R}`, tex`\bmod`),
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
        expect(officeMath(value)).not.toMatch(/m:(?:chr|begChr|endChr|sepChr) m:val="[^"&]{2}/);
        expect(seen(drawing(back))).toBe(seen(reading.math));
        same++;
      }),
      { numRuns: propertyRuns() },
    );
    expect(same).toBeGreaterThan(propertyRuns() / 3);
  });

  const lines = (count: number, line = "a&=b") => tex`\begin{aligned}` + Array(count).fill(line).join("\\\\") + tex`\end{aligned}`;
  const matrix = (columns: number, rows: number, name = "pmatrix") => `\\begin{${name}}` + Array(rows).fill(Array(columns).fill("a").join("&")).join("\\\\") + `\\end{${name}}`;
  it.each<[string, string, string, string]>([
    ["aligned lines", lines(64), lines(65), "m:eqArr"],
    ["columns", matrix(64, 1), matrix(65, 1), "m:m"],
    ["rows", matrix(1, 256), matrix(1, 257), "m:m"],
    ["rows of cases", matrix(2, 256, "cases"), matrix(2, 257, "cases"), "m:m"],
    ["gathered lines", matrix(1, 256, "gathered"), matrix(1, 257, "gathered"), "m:m"],
    ["parts in brackets", tex`\left(a` + tex`\middle|a`.repeat(63) + tex`\right)`, tex`\left(a` + tex`\middle|a`.repeat(64) + tex`\right)`, "m:d"],
    ["cells in all", tex`\frac{${matrix(50, 1)}}{x}`, (tex`\begin{matrix}` + "&".repeat(63) + "\\\\".repeat(255) + "a" + tex`\end{matrix}`).repeat(2), "m:m"],
  ])("writes as many %s as Office has room for, and code past that", async (_name, most, tooMany, tag) => {
    expect(readTex(tooMany).ok).toBe(true);
    for (const inside of [(value: string) => value, (value: string) => tex`\sqrt{\frac{1}{${value}}}`]) {
      for (const isBlock of [true, false]) {
        expect(officeMath(inside(most), isBlock)).toContain(`<${tag}>`);
        expect(officeMath(inside(tooMany), isBlock)).toBeNull();
      }
    }
    for (const place of [block, (value: string) => p(text("so "), inline(value))]) {
      const word = async (value: string) => unzipText(await exportDocx(doc(place(value))))["word/document.xml"]!;
      expect(await word(most)).toContain("<m:oMath>");
      expect(await word(tooMany)).not.toContain("<m:oMath>");
      const slides = async (value: string) => Object.entries(unzipText(await exportPptx(doc(place(value))))).filter(([name]) => name.startsWith("ppt/slides/slide")).map(([, xml]) => xml).join("");
      expect(await slides(most)).toContain("<a14:m>");
      expect(await slides(tooMany)).not.toContain("<a14:m>");
    }
  });

  it("names each sign with one character, as the format asks", () => {
    const pairs = ["()", "[]", "||", "⟨⟩", "⌊⌋", "⌈⌉"].map(([open, close]) => tex`\left${open} \frac{a}{b} \right${close}`);
    const named = ["\\{", "\\|", "\\langle", "\\lfloor", "\\lceil", "\\uparrow", "\\Vert", "/", "\\backslash"].map((sign) => tex`\left${sign} x \middle${sign} y \right${sign}`);
    const marked = ["hat", "check", "tilde", "acute", "grave", "dot", "ddot", "dddot", "breve", "bar", "vec", "mathring", "widehat", "widetilde", "overline", "underline", "overbrace", "underbrace", "overrightarrow", "overleftarrow", "overleftrightarrow", "underrightarrow"].map((name) => `\\${name}{ab}`);
    const large = ["sum", "prod", "coprod", "int", "iint", "iiint", "oint", "bigcup", "bigcap", "bigoplus", "bigotimes", "bigvee", "bigwedge"].map((name) => `\\${name}_a^b x`);
    const struck = large.map((value) => `\\not${value}`);
    for (const value of struck) expect(seen(drawing(andBack(value)!)), value).toBe(seen(drawing(value)));
    const written = [...pairs, ...named, ...marked, ...large, ...struck].map((value) => officeMath(value)).filter((xml) => xml !== null);
    expect(written.length).toBeGreaterThan(40);
    const signs = [...written.join("").matchAll(/<m:(?:chr|begChr|endChr|sepChr) m:val="([^"]*)"/g)].map(([, sign]) => sign!);
    expect(signs.length).toBeGreaterThan(50);
    for (const sign of signs) expect(sign.length, sign).toBeLessThanOrEqual(1);
  });

  it("stops when a document has had its share, which leaves the rest as code", () => {
    const writer = new OfficeMath();
    const long = "x_1".repeat(3_000);
    const written = Array.from({ length: 200 }, () => writer.xml(long, false, () => ""));
    expect(written[0]).not.toBeNull();
    expect(written.at(-1)).toBeNull();
    expect(written.join("").length).toBeLessThanOrEqual(maxDrawnMath);
    // What was promised is written, also when nothing else fits any more.
    const small = new OfficeMath(1_000);
    expect(small.reserve("x")).toBe(true);
    while (small.xml("y", false, () => "")) continue;
    expect(small.xml("x", true, () => "")).not.toBeNull();
    expect(small.xml("x", true, () => "")).toBeNull();
    // Different formulas count by their TeX, the same one only once.
    const other = new OfficeMath();
    const each = Array.from({ length: 60 }, (_, i) => other.xml(`${"a+".repeat(2_500)}${i}`, false, () => ""));
    expect(each.findIndex((xml) => xml === null)).toBe(Math.floor(maxWrittenTex / 5_002));
    expect(other.xml(`${"a+".repeat(2_500)}0`, false, () => "")).toBe(each[0]);
  });

  it.each<[string, string]>([
    ["sums in a row", "\\sum ".repeat(1_900)],
    ["functions in a row", "\\sin ".repeat(1_900) + "x"],
    ["deep fractions and brackets", "\\left(\\frac{\\sum ".repeat(9) + "x" + "}{y}\\right)".repeat(9)],
    ["primes, scripts and letters", "x'_1^2".repeat(1_000)],
    ["wide tables with little in them", (tex`\begin{matrix}` + "&".repeat(63) + "\\\\".repeat(250) + "a" + tex`\end{matrix}`)],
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

it("gives up on tables that ask for far more cells than they have in bounded time", () => {
  const long = tex`\begin{matrix}` + "a&".repeat(2_000) + "\\\\a".repeat(1_800) + tex`\end{matrix}`;
  const many = (tex`\begin{matrix}` + "&".repeat(63) + "\\\\".repeat(255) + "a" + tex`\end{matrix}`).repeat(15);
  for (const value of [long, many]) {
    expect(readTex(value).ok).toBe(true);
    const { ms, value: xml } = timeFastest(() => officeMath(value));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(xml).toBeNull();
  }
});

it("gives up on many formulas that are too large in bounded time", async () => {
  const tables = (tex`\begin{matrix}` + "&".repeat(63) + "\\\\".repeat(255) + "a" + tex`\end{matrix}`).repeat(2);
  const file = doc(...Array.from({ length: 200 }, (_, i) => ({ ...block(`${tables}${i}`), id: `m${i}` })));
  for (const write of [exportDocx, exportPptx]) expect((await timeFastestAsync(() => write(file))).ms).toBeLessThan(timeBudgetMs());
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

it.each<[string, string]>([
  ["letters and signs", "a+".repeat(4_900)],
  ["indexes", "x_1^2".repeat(1_900)],
  ["fractions", tex`\frac{a}{b}`.repeat(800)],
  ["sums", "\\sum ".repeat(1_900)],
])("writes many of the largest formulas in bounded time, the last ones as code: %s", async (_name, long) => {
  // Some 400 KB: well past maxWrittenTex, without timing mostly the plain text after it.
  const last = `${long}39`;
  const file = doc(...Array.from({ length: 40 }, (_, i) => ({ ...block(`${long}${i}`), id: `m${i}` })));
  for (const [write, isPart] of [[exportDocx, /^word\/document/], [exportPptx, /^ppt\/slides\/slide/]] as const) {
    const { ms, value } = await timeFastestAsync(() => write(file));
    expect(ms).toBeLessThan(timeBudgetMs());
    const xml = Object.entries(unzipText(value)).filter(([name]) => isPart.test(name)).map(([, part]) => part).join("");
    expect(xml).toContain("<m:oMathPara");
    // Slides break a long line, so only its end is looked for.
    expect(xml).toContain(`${last.slice(-12)}</`);
  }
});
