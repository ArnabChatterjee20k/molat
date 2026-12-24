// Word equations read as math with TeX (#1130).
import fc from "fast-check";
import { strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { createEditor } from "@molat/engine";
import { mathMarkup, readTex } from "@molat/engine/math";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { equationPieces } from "../src/docx/equation.ts";
import { equationTex, maxEquationText } from "../src/docx/equation-tex.ts";
import { importDocx, importDocxWithReview } from "../src/index.ts";
import { parseXml, type XmlElement } from "../src/xml.ts";
import { buildDocx, withoutIds, wordNamespaces } from "./kit.ts";

const math = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const m = (name: string, inner = "") => `<m:${name}>${inner}</m:${name}>`;
const set = (name: string, value: string) => `<m:${name} m:val="${value}"/>`;
const t = (text: string, properties = "") => m("r", (properties && m("rPr", properties)) + `<m:t xml:space="preserve">${text}</m:t>`);
const upright = set("sty", "p");
const e = (inner: string) => m("e", inner);
const fraction = (over: string, under: string, properties = "") => m("f", m("fPr", properties) + m("num", over) + m("den", under));
const fenced = (inner: string, open?: string, close?: string) => m("d", m("dPr", (open === undefined ? "" : set("begChr", open)) + (close === undefined ? "" : set("endChr", close))) + inner);
const matrix = (rows: string[][], align = "center") => m("m", m("mPr", m("mcs", m("mc", m("mcPr", set("count", String(rows[0]!.length)) + set("mcJc", align))))) + rows.map((cells) => m("mr", cells.map(e).join(""))).join(""));
const texOfEquation = (inner: string): string | null => equationTex(parseXml(`<m:oMath xmlns:m="${math}" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${inner}</m:oMath>`));

describe("a Word equation as TeX", () => {
  it.each<[string, string, string]>([
    ["a fraction", fraction(t("a+b"), t("2c")), "\\frac{a+b}{2c}"],
    ["a fraction on one line", fraction(t("a+b"), t("c"), set("type", "lin")), "{a+b}/c"],
    ["a square root", m("rad", m("radPr", set("degHide", "1")) + m("deg") + e(t("x"))), "\\sqrt{x}"],
    ["a root with a degree", m("rad", m("deg", t("3")) + e(t("x+1"))), "\\sqrt[3]{x+1}"],
    ["powers and indexes", m("sSup", e(t("e")) + m("sup", t("iπ"))) + t("+") + m("sSubSup", e(t("x")) + m("sub", t("1")) + m("sup", t("2"))) + t("y"), "e^{i\\pi}+x_1^2 y"],
    ["a power of more than one letter", m("sSup", e(t("2x")) + m("sup", t("2"))), "{2x}^2"],
    ["a power of a power", m("sSup", e(m("sSup", e(t("x")) + m("sup", t("2")))) + m("sup", t("3"))), "{x^2}^3"],
    ["indexes before a letter", m("sPre", m("sub", t("2")) + m("sup", t("4")) + e(t("H"))), "{}_2^4H"],
    ["a prime with a power", m("sSup", e(t("x")) + m("sup", t("′2"))) + m("sSup", e(t("y")) + m("sup", t("2"))) + t("′"), "x'^2 y^2{}'"],
    ["a prime with an index", m("sSub", e(t("′")) + m("sub", t("a"))), "{'}_a"],
    ["a sum", m("nary", m("naryPr", set("chr", "∑") + set("limLoc", "undOvr")) + m("sub", t("i=1")) + m("sup", t("n")) + e(t("i"))), "\\sum_{i=1}^n i"],
    ["an integral", m("nary", m("sub", t("0")) + m("sup", t("1")) + e(t("x dx"))), "\\int_0^1 xdx"],
    ["an integral with its limits above and below", m("nary", m("naryPr", set("limLoc", "undOvr") + set("supHide", "1")) + m("sub", t("C")) + m("sup") + e(t("f"))), "\\int\\limits_C f"],
    ["a limit", m("func", m("fName", m("limLow", e(t("lim", upright)) + m("lim", t("x→0")))) + e(fraction(t("a"), t("x")))), "\\lim_{x\\to0}\\frac{a}{x}"],
    ["functions", m("func", m("fName", t("sin", upright)) + e(t("x"))) + m("func", m("fName", t("cos")) + e(t("y"))) + m("func", m("fName", t("rank", upright)) + e(t("A"))), "\\sin x\\cos y\\operatorname{rank}A"],
    ["brackets", t("f") + fenced(e(t("x"))) + fenced(e(fraction(t("a"), t("b"))), "[", "]"), "f(x)\\left[\\frac{a}{b}\\right]"],
    ["a bracket on one side", fenced(e(t("x")), "", "|"), "\\left.x\\right|"],
    ["parts of a bracket", fenced(e(t("x")) + e(fraction(t("1"), t("y"))), "{", "}"), "\\left\\{x\\middle|\\frac{1}{y}\\right\\}"],
    ["a binomial", fenced(e(fraction(t("n"), t("k"), set("type", "noBar")))), "\\binom{n}{k}"],
    ["a matrix", matrix([["a", "b"], ["c", "d"]].map((row) => row.map((cell) => t(cell)))), "\\begin{matrix} a & b \\\\ c & d \\end{matrix}"],
    ["a matrix in brackets", fenced(e(matrix([[t("a"), t("b")]])), "[", "]"), "\\begin{bmatrix} a & b \\end{bmatrix}"],
    ["a matrix aligned to the right", matrix([[t("a"), t("b")]], "right"), "\\begin{array}{rr} a & b \\end{array}"],
    ["cases", fenced(e(m("eqArr", e(t("1,&amp;x&gt;0")) + e(t("0,&amp;x≤0")))), "{", ""), "\\begin{cases} 1,&x>0 \\\\ 0,&x\\leq0 \\end{cases}"],
    ["aligned lines", m("eqArr", e(t("a&amp;=b")) + e(t("[c]&amp;=d"))), "\\begin{aligned} a&=b \\\\ {}[c]&=d \\end{aligned}"],
    ["lines", m("eqArr", e(t("a")) + e(t("b"))), "\\begin{gathered} a \\\\ b \\end{gathered}"],
    ["accents", m("acc", e(t("x"))) + m("acc", m("accPr", set("chr", "\u20d7")) + e(t("AB"))) + m("bar", m("barPr", set("pos", "top")) + e(t("z"))), "\\hat{x}\\overrightarrow{AB}\\overline{z}"],
    ["a brace with a note", m("limLow", e(m("groupChr", e(t("a+b")))) + m("lim", t("n"))), "\\underbrace{a+b}_n"],
    ["an arrow with text", m("limUpp", e(t("→")) + m("lim", t("f"))), "\\xrightarrow{f}"],
    ["one thing over another", m("limUpp", e(t("=")) + m("lim", t("?"))), "\\overset{?}{=}"],
    ["two texts under an arrow", m("limLow", e(m("limLow", e(t("→")) + m("lim", t("a")))) + m("lim", t("b"))), "\\underset{b}{\\xrightarrow[a]{}}"],
    ["one thing under a sum with its limit", m("limLow", e(m("limLow", e(t("∑")) + m("lim", t("i")))) + m("lim", t("n"))), "\\underset{n}{\\sum_i}"],
    ["a box", m("borderBox", e(t("x"))), "\\boxed{x}"],
    ["words", t("x") + t(" if 5% ", m("nor")) + t("y"), "x\\text{ if 5\\% }y"],
    ["letters in other shapes", t("R", set("scr", "double-struck")) + t("ℝ𝐱𝑎𝛼") + t("v1", set("sty", "b")) + t("d", upright), "\\mathbb{R}\\mathbb{R}\\mathbf{x}a\\alpha\\mathbf{v1}\\mathrm{d}"],
    ["signs TeX uses itself", t("5%#$_{}\\&amp;"), "5\\%\\#\\$\\_\\{\\}\\backslash\\&"],
    ["a sign struck through", t("a=\u0338b"), "a\\not=b"],
    ["a slanted fraction", fraction(t("a+b"), t("c+d"), set("type", "skw")), "\\frac{a+b}{c+d}"],
    ["a term crossed out", m("borderBox", m("borderBoxPr", ["hideTop", "hideBot", "hideLeft", "hideRight", "strikeH"].map((name) => set(name, "1")).join("")) + e(t("x"))) + t("+1"), "x+1"],
    ["a box with only its bottom line", m("borderBox", m("borderBoxPr", ["hideTop", "hideLeft", "hideRight"].map((name) => set(name, "1")).join("")) + e(t("x"))), "\\underline{x}"],
    ["a word, a space and a letter", t("if", m("nor")) + t(" ") + m("sSub", e(t("Q")) + m("sub", t("e"))), "\\text{if}\\ Q_e"],
    ["upright words", t("5 if x", upright), "5\\ \\mathrm{if}\\ \\mathrm{x}"],
    ["a space beside a function or a letter", t("sin x y ") + t("cos ", upright) + t(" z"), "sinxy\\cos z"],
    ["text in Word's own element", `<m:r><w:t>abc</w:t></m:r>` + t("+1"), "abc+1"],
    ["a field", t("a=") + `<w:fldSimple w:instr="SEQ"><w:r><w:t>7</w:t></w:r></w:fldSimple>`, "a=7"],
    ["a field in parts", t("a=") + `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>SEQ x</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>7</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`, "a=7"],
    ["a line break, a hyphen and a symbol", `<m:r><m:t>a</m:t><w:br/><m:t>=b</m:t><w:noBreakHyphen/><w:sym w:font="Cambria Math" w:char="03B1"/></m:r>`, "a=b-\\alpha"],
    ["letters of more than one shape side by side", t("ℝab\u0338c") + t("ℝab", upright), "\\mathbb{R}a\\not bc\\mathbb{R}\\mathrm{ab}"],
    ["marks that aren't seen", t("a\u2062b\u2061c"), "abc"],
  ])("reads %s", (_name, equation, tex) => {
    expect(texOfEquation(equation)).toBe(tex);
    expect(readTex(tex).ok).toBe(true);
  });

  it("is null for what TeX can't hold here", () => {
    const deep = (levels: number) => "<m:f><m:num>".repeat(levels) + t("x") + "</m:num></m:f>".repeat(levels);
    expect(texOfEquation(deep(10))).not.toBeNull();
    for (const equation of ["", t(" "), deep(60), t("x".repeat(10_001)), t("a\\b", m("nor")), fenced(e(fraction(t("a"), t("b"))), "constructor"), m("m", m("mPr", m("mcs", m("mc", m("mcPr", set("count", "1e9"))))) + m("mr", e(t("a")))), `<w:ins>${t("x")}</w:ins>`]) expect(texOfEquation(equation)).toBeNull();
  });

  it("stays text when it has text where the format has none, or characters only their font explains", () => {
    const stray = t("lost");
    for (const equation of [
      ...["f", "rad", "sSub", "sSup", "sSubSup", "sPre", "nary", "limLow", "limUpp", "func", "acc", "bar", "groupChr", "borderBox", "phant", "d", "eqArr", "m"].map((name) => m(name, e(t("x")) + stray)),
      m("m", m("mr", e(t("x")) + stray)),
      m("sSup", e(t("x")) + e(t("lost")) + m("sup", t("2"))),
      t("a\ue000b"),
      `<m:r><w:sym w:font="Wingdings" w:char="F0E0"/></m:r>`,
    ]) {
      expect(texOfEquation(equation), equation).toBeNull();
      const shown = equationPieces(parseXml(`<m:oMath xmlns:m="${math}" xmlns:w="w">${equation}</m:oMath>`)).map((piece) => ("text" in piece ? piece.text : "")).join("");
      expect(shown.match(/lost|a\ue000b|\uf0e0/g), equation).toHaveLength(1);
    }
  });

  it("keeps every letter and digit of any equation it reads", () => {
    const text = fc.stringMatching(/^[a-zA-Z0-9αβΓ≤∑→+=()[\]{}'′"%#$&_^~*,. |-]{1,5}$/).chain((value) => fc.constantFrom("", upright, m("nor"), set("sty", "b"), set("scr", "script")).chain((properties) => fc.constantFrom("m:t", "m:t", "w:t").map((name) => t(value.replaceAll("&", "&amp;"), properties).replaceAll("m:t", name))));
    const equation = fc.letrec<{ part: string; some: string }>((tie) => ({
      some: fc.array(tie("part"), { maxLength: 3 }).map((parts) => parts.join("")),
      part: fc.oneof(
        { maxDepth: 5 },
        text,
        fc.tuple(tie("some"), tie("some")).map(([a, b]) => fraction(a, b)),
        fc.tuple(tie("some"), tie("some"), fc.constantFrom("lin", "noBar", "skw")).map(([a, b, type]) => fraction(a, b, set("type", type))),
        fc.tuple(tie("some"), tie("some")).map(([a, b]) => m("rad", m("deg", a) + e(b))),
        fc.tuple(tie("some"), tie("some"), tie("some"), fc.constantFrom("sSubSup", "sPre", "nary")).map(([a, b, c, name]) => m(name, m("sub", a) + m("sup", b) + e(c))),
        fc.tuple(tie("some"), tie("some"), fc.constantFrom("limLow", "limUpp")).map(([a, b, name]) => m(name, e(a) + m("lim", b))),
        fc.tuple(tie("some"), tie("some")).map(([a, b]) => m("func", m("fName", a) + e(b))),
        fc.tuple(tie("some"), tie("some"), fc.constantFrom("", "(", "[", "{", "|"), fc.constantFrom("", ")", "]", "}", "|")).map(([a, b, open, close]) => fenced(e(a) + e(b), open, close)),
        fc.tuple(tie("some"), tie("some"), fc.boolean()).map(([a, b, isMatrix]) => (isMatrix ? matrix([[a, b]]) : m("eqArr", e(a) + e(b)))),
        fc.tuple(tie("some"), fc.constantFrom("acc", "bar", "groupChr", "borderBox", "box")).map(([a, name]) => m(name, e(a))),
        fc.tuple(tie("some"), fc.uniqueArray(fc.constantFrom("hideTop", "hideBot", "hideLeft", "hideRight", "strikeBLTR"))).map(([a, on]) => m("borderBox", m("borderBoxPr", on.map((name) => set(name, "1")).join("")) + e(a))),
        tie("some").map((a) => `<w:fldSimple>${a}</w:fldSimple>`),
      ),
    })).some;
    /** Letters and digits, as plain ones. */
    const lettersOf = (value: string) => [...value.replace(/<[^>]*>/g, "").replace(/&[a-z]+;/g, "").normalize("NFKC")].filter((char) => /[a-zA-Z0-9αβΓ∑→≤]/.test(char)).sort().join("");
    let read = 0;
    fc.assert(
      fc.property(equation, (inner) => {
        const tex = texOfEquation(inner);
        if (tex === null) return;
        read++;
        const drawn = readTex(tex);
        if (!drawn.ok) throw new Error(drawn.problem);
        const markup = mathMarkup(drawn.math, "", true);
        // What an integral sign adds is no letter.
        expect(lettersOf(markup)).toBe(lettersOf(inner));
      }),
      { numRuns: propertyRuns() },
    );
    // The rest is empty, or has alignment marks where TeX takes none.
    expect(read).toBeGreaterThan(propertyRuns() / 3);
  });

  it.each<[string, string]>([
    ["many letters", t("ab".repeat(150_000))],
    ["many short runs", t("a", upright).repeat(10_000)],
    ["many letters just within the limit", t("x".repeat(9_900), set("sty", "b"))],
    ["many commands", t("α".repeat(1_900))],
    ["deep fractions", "<m:f><m:num>".repeat(30_000) + t("x") + "</m:num></m:f>".repeat(30_000)],
    ["deep brackets around much text", "<m:d><m:e>".repeat(28) + t("x+".repeat(4_000)) + "</m:e></m:d>".repeat(28)],
    ["deep elements that say nothing", "<m:box><m:e>".repeat(120) + t("+").repeat(9_000) + "</m:e></m:box>".repeat(120)],
    ["many cells", m("m", m("mr", e("").repeat(80_000)))],
    ["many rows", m("eqArr", e(t("&amp;")).repeat(20_000))],
    ["many brackets that never close", t("[{(\\".repeat(2_000))],
    ["many numbers and points", t("1.".repeat(5_000))],
  ])("reads %s in bounded time", (_name, equation) => {
    const root = parseTall(equation);
    const { ms } = timeFastest(() => equationTex(root));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

it.each<[string, (i: number) => string, RegExp]>([
  ["letters and signs", (i) => t("a+".repeat(4_500) + i), /(?:a\+)+/g],
  ["short runs", (i) => t("b").repeat(500) + t(` ${i}`), /b+/g],
])("reads a file of many large equations in bounded time, the last ones as text with nothing lost: %s", async (_name, inner, repeated) => {
  const [count, each] = _name === "short runs" ? [60, 500] : [400, 9_000];
  const file = buildDocx({ body: Array.from({ length: count }, (_, i) => `<w:p><m:oMath>${inner(i)}</m:oMath></w:p>`).join("") });
  const { ms, value } = await timeFastestAsync(() => importDocx(file));
  expect(ms).toBeLessThan(timeBudgetMs());
  const read = value.blocks.filter(({ content }) => content?.length).map(({ content }) => content!.map((inline) => ("text" in inline ? inline.text : String(inline.attrs?.tex))).join(""));
  expect(read).toHaveLength(count);
  read.forEach((shown, i) => {
    expect(shown.match(repeated)!.join("")).toHaveLength(each);
    expect(shown.endsWith(String(i))).toBe(true);
  });
  const asMath = value.blocks.filter(({ content }) => content?.some((inline) => !("text" in inline) && inline.type === "math")).length;
  expect(asMath).toBe(Math.min(count, Math.floor(maxEquationText / inner(0).replace(/<[^>]*>/g, "").length)));
});

/** The equation parsed; built by hand where it nests deeper than the parser takes. */
function parseTall(inner: string) {
  const levels = /^(?:<m:f><m:num>)+/.exec(inner)?.[0].length ?? 0;
  if (levels < 1_000) return parseXml(`<m:oMath xmlns:m="${math}">${inner}</m:oMath>`);
  let element: XmlElement = parseXml(`<m:oMath xmlns:m="${math}">${t("x")}</m:oMath>`);
  for (let i = 0; i < levels / 12; i++) element = { name: "m:f", attrs: {}, children: [{ name: "m:num", attrs: {}, children: [element] }] };
  return element;
}

describe("equations in a Word document", () => {
  const namespaces = `${wordNamespaces} xmlns:m="${math}"`;
  const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const squared = m("oMath", m("sSup", e(t("x")) + m("sup", t("2"))));
  const blocksOf = async (body: string) => withoutIds(await importDocx(buildDocx({ body, namespaces })));
  const inline = { type: "math", attrs: { tex: "x^2" } };
  const block = { type: "math_block", attrs: { tex: "x^2" } };

  it("is in the line where it is in a line, and a block where it has a line of its own", async () => {
    expect(await blocksOf(`<w:p>${run("So ")}${squared}${run(".")}</w:p><w:p>${m("oMathPara", squared)}</w:p><w:p>${squared}</w:p>${m("oMathPara", squared + squared)}`)).toEqual([
      { type: "paragraph", content: [{ text: "So " }, inline, { text: "." }] },
      block,
      { type: "paragraph", content: [inline] },
      block,
      block,
    ]);
  });

  it("stays in the line in a heading, a list item and beside text", async () => {
    expect(await blocksOf(`<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr>${m("oMathPara", squared)}</w:p><w:p>${run("a")}${m("oMathPara", squared)}</w:p>`)).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [inline] },
      { type: "paragraph", content: [{ text: "a" }, inline] },
    ]);
  });

  it("keeps the suggestion a whole equation is part of", async () => {
    const by = `w:id="1" w:author="Jane" w:date="2026-01-02T03:04:05Z"`;
    const { doc } = await importDocxWithReview(buildDocx({ namespaces, body: `<w:p>${run("a")}<w:ins ${by}>${squared}</w:ins></w:p><w:p><w:ins ${by}>${m("oMathPara", squared)}</w:ins></w:p>` }));
    for (const { type, content } of doc.blocks) {
      expect(type).toBe("paragraph");
      expect(content!.at(-1)).toMatchObject({ type: "math", marks: [{ type: "insertion" }] });
    }
  });

  it.each(["del", "ins"])("is never lost when a paragraph beside it is joined or split (%s)", async (change) => {
    const mark = `<w:pPr><w:rPr><w:${change} w:id="1" w:author="Jane" w:date="2026-01-02T03:04:05Z"/></w:rPr></w:pPr>`;
    const equation = m("oMathPara", squared);
    for (const body of [`<w:p>${mark}${run("a")}</w:p><w:p>${equation}</w:p>`, `<w:p>${mark}${equation}</w:p><w:p>${run("a")}</w:p>`]) {
      const { doc, suggestions } = await importDocxWithReview(buildDocx({ namespaces, body }));
      expect(suggestions).toHaveLength(1);
      for (const command of ["acceptSuggestions", "rejectSuggestions"] as const) {
        const editor = createEditor({ doc, actor: { kind: "user", id: "ana" } });
        expect(editor.command(command, { suggestions: [suggestions[0]!.suggestion] })).toMatchObject({ ok: true });
        const text = JSON.stringify(editor.doc);
        expect(text).toContain('"tex":"x^2"');
        expect(text).toContain('"text":"a"');
      }
    }
  });

  it("is math in a footnote when the text has none", async () => {
    const file = buildDocx({
      body: `<w:p>${run("a")}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
      rels: { rIdF: ["footnotes", "footnotes.xml"] },
      media: { "word/footnotes.xml": strToU8(`<w:footnotes ${namespaces}><w:footnote w:id="1"><w:p>${squared}</w:p></w:footnote></w:footnotes>`) },
    });
    expect((await importDocx(file)).blocks.at(-1)).toMatchObject({ type: "paragraph", content: [{ text: "[1] " }, inline] });
  });
});
