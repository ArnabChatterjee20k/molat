import { describe, expect, it } from "vitest";
import { mathAttributes, mathMarkup, mathTags, maxMathDepth, maxTexLength, readTex, type MathNode } from "@molat/engine/math";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

/** A formula in short: leaves as their text, the rest as tag(children). */
const outline = (node: MathNode): string => (node.text !== undefined ? node.text : node.tag === "mspace" ? "␣" : `${node.tag}(${(node.children ?? []).map(outline).join(" ")})`);
const read = (tex: string): string => {
  const reading = readTex(tex);
  return reading.ok ? outline(reading.math) : `! ${reading.problem}`;
};
const nodesOf = (root: MathNode): MathNode[] => {
  const nodes = [root];
  for (let i = 0; i < nodes.length; i++) nodes.push(...(nodes[i]!.children ?? []));
  return nodes;
};

describe("readTex", () => {
  it.each([
    ["x", "x"],
    ["E = mc^2", "mrow(E = m msup(c 2))"],
    ["a_1^2 + a^{10}_n", "mrow(msubsup(a 1 2) + msubsup(a n 10))"],
    ["f'(x) = f''", "mrow(mrow(f ′) ( x ) = mrow(f ″))"],
    ["\\frac12 + \\frac{a+b}{c}", "mrow(mfrac(1 2) + mfrac(mrow(a + b) c))"],
    ["\\sqrt{x} \\sqrt[3]{y}", "mrow(msqrt(x) mroot(y 3))"],
    ["\\sum_{i=1}^n i", "mrow(munderover(∑ mrow(i = 1) n) i)"],
    ["\\int_0^\\infty e^{-x} \\, dx", "mrow(msubsup(∫ 0 ∞) msup(e mrow(− x)) ␣ d x)"],
    ["\\lim_{x \\to 0} \\frac{\\sin x}{x}", "mrow(munder(lim mrow(x → 0)) mfrac(mrow(sin ␣ x) x))"],
    ["2\\sin(x)", "mrow(2 ␣ sin ( x ))"],
    ["\\left( \\frac{1}{2} \\right)^2", "msup(mrow(( mfrac(1 2) )) 2)"],
    ["\\left\\{ x \\middle| y \\right.", "mrow({ x | y)"],
    ["\\mathbb{R}^n \\mathcal{L} \\mathbf{v1}", "mrow(msup(ℝ n) ℒ mrow(𝐯 𝟏))"],
    ["\\mathrm{kg}\\,\\mathrm{d}t", "mrow(kg ␣ d t)"],
    ["\\hat{x} \\overline{ab} \\underbrace{a}_{n}", "mrow(mover(x ^) mover(mrow(a b) ¯) munder(munder(a ⏟) n))"],
    ["x \\text{ if } y", "mrow(x \u00a0if\u00a0 y)"],
    ["\\binom{n}{k}", "mrow(( mfrac(n k) ))"],
    ["\\operatorname{rank} A", "mrow(rank ␣ A)"],
    ["\\not= \\neq", "mrow(=\u0338 ≠)"],
    ["\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}", "mrow(( mtable(mtr(mtd(a) mtd(b)) mtr(mtd(c) mtd(d))) ))"],
    ["\\begin{cases} 1 & x > 0 \\\\[2pt] 0 \\\\ \\end{cases}", "mrow({ mtable(mtr(mtd(1) mtd(x > 0)) mtr(mtd(0))))"],
    ["a \\\\ b", "mtable(mtr(mtd(a)) mtr(mtd(b)))"],
    ["x % a comment\n+ y", "mrow(x + y)"],
    ["\\displaystyle x \\textstyle y", "mrow(mstyle(x) mstyle(y))"],
    ["50\\% \\$", "mrow(50 % $)"],
    ["ж + 中", "mrow(ж + 中)"],
  ])("reads %s", (tex, expected) => {
    expect(read(tex)).toBe(expected);
  });

  it.each([
    ["", "There is no formula yet."],
    ["\\foo{x}", "\\foo isn't supported here."],
    ["\\newcommand{\\a}{b}", "\\newcommand isn't supported here."],
    ["\\def\\a{\\a\\a}\\a", "\\def isn't supported here."],
    ["\\href{javascript:alert(1)}{x}", "\\href isn't supported here."],
    ["\\constructor", "\\constructor isn't supported here."],
    ["{x", "A { is never closed."],
    ["x}", "There is a } without its {."],
    ["x^2^3", "There are two ^ in a row. Put the first part in { }."],
    ["\\frac{1}", "Something is missing after a command, ^ or _."],
    ["\\left( x", "A \\left is missing its \\right."],
    ["x \\right)", "\\right is missing its beginning."],
    ["\\begin{matrix} a \\end{pmatrix}", "\\begin{matrix} ends with \\end{pmatrix}."],
    ["\\begin{tikzpicture} \\end{tikzpicture}", "The environment tikzpicture isn't supported here."],
    ["a & b", "An & belongs inside an environment such as aligned."],
    ["a $ b", "A $ can't be used in a formula. Write \\$ for the sign."],
    ["x\u0000", "This formula has a character that can't be drawn."],
    ["x\ud800", "This formula has a character that can't be drawn."],
    ["\\", "A \\ at the end names no command."],
  ])("says why it can't draw %s", (tex, problem) => {
    expect(readTex(tex)).toEqual({ ok: false, problem });
  });

  it("writes markup with the TeX beside it, and escapes what was typed", () => {
    const tex = 'a < b \\text{<script>"&}';
    const reading = readTex(tex.replace("&", "\\&"));
    const markup = reading.ok ? mathMarkup(reading.math, tex, true) : "";
    expect(markup).toMatch(/^<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="block"><semantics><mrow><mi>a<\/mi><mo>&lt;<\/mo>/);
    expect(markup).toContain("<mtext>&lt;script&gt;&quot;&amp;</mtext>");
    expect(markup).toContain('<annotation encoding="application/x-tex">a &lt; b');
    expect(markup).not.toContain("<script");
  });

  it("holds only the listed elements and attributes, whatever is typed", () => {
    const pieces = ["\\frac", "{", "}", "^", "_", "x", "12", "\\left(", "\\right)", "&", "\\\\", "\\begin{aligned}", "\\end{aligned}", "\\text{a}", "\\sqrt", "[", "]", "\\hat", "'", "\\sum", "\\limits", "\\mathbf", " ", "\\displaystyle", "\\not", "\\big", "<", "\\sin", "%", "\n"];
    let seed = 7;
    const next = (size: number): number => (seed = (seed * 48271) % 2147483647) % size;
    let drawn = 0;
    for (let run = 0; run < 3000; run++) {
      const tex = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]!).join("");
      const reading = readTex(tex);
      if (!reading.ok) continue;
      drawn++;
      for (const node of nodesOf(reading.math)) {
        expect(mathTags).toContain(node.tag);
        for (const name of Object.keys(node.attributes ?? {})) expect(mathAttributes).toContain(name);
        const count = { mfrac: 2, mroot: 2, msub: 2, msup: 2, munder: 2, mover: 2, msubsup: 3, munderover: 3 }[node.tag as string];
        if (count) expect(node.children, tex).toHaveLength(count);
      }
    }
    expect(drawn).toBeGreaterThan(200);
  });
});

describe("readTex on hostile input", () => {
  const units = ["{", "}", "\\sqrt", "\\sqrt[", "\\left(", "\\begin{matrix}", "x^", "x^{", "x_1^2", "'", "&", "\\\\[", "\\\\", "%\n", "%", "\\text{", "\\hat", "\\displaystyle ", "\\bf ", "\\frac{", "\\binom ab", " ", "1", "1.", "\\not", "\\big(", "\\", "\\a", "\\limits", "\\underbrace{", "a", "\\begin{", "\ud835"];

  it.each(units)("ends in time, bounded, on repeated %j", (unit) => {
    const long = unit.repeat(Math.ceil(300_000 / unit.length));
    const longest = long.slice(0, maxTexLength);
    expect(readTex(long).ok).toBe(false);
    const { ms } = timeFastest(() => {
      for (let i = 0; i < 30; i++) readTex(longest);
    });
    expect(ms).toBeLessThan(timeBudgetMs());
    const reading = readTex(longest);
    if (reading.ok) expect(nodesOf(reading.math).length).toBeLessThan(maxTexLength * 4);
  });

  it("draws nesting up to its limit and says so past it", () => {
    expect(readTex("\\sqrt{".repeat(maxMathDepth - 1) + "x" + "}".repeat(maxMathDepth - 1)).ok).toBe(false);
    expect(readTex("\\sqrt{".repeat(12) + "x" + "}".repeat(12)).ok).toBe(true);
    expect(readTex("{".repeat(4000) + "x" + "}".repeat(4000))).toEqual({ ok: false, problem: "This formula nests too deeply." });
  });
});
