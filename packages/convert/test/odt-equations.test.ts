import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import type { Block, Inline } from "@molat/engine";
import { bold, doc, h, li, link, p, text, unzipText } from "./kit.ts";
import { exportOdt, importOdt } from "../src/index.ts";
import { starMath } from "../src/odt/equation.ts";
import { readTex } from "@molat/engine/math";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";

const math = (tex: string, marks?: Inline["marks"]): Inline => ({ type: "math", attrs: { tex }, ...(marks ? { marks } : {}) });
const equation = (tex: string, id = "m"): Block => ({ id, type: "math_block", attrs: { tex } });
const shape = (blocks: readonly Block[]): unknown => JSON.parse(JSON.stringify(blocks, (key, value: unknown) => (key === "id" ? undefined : value)));
const notationOf = (tex: string): string => {
  const reading = readTex(tex);
  if (!reading.ok) throw new Error(reading.problem);
  return starMath(reading.math);
};

/** The file as LibreOffice saves it again: it keeps each description and the StarMath, but not the TeX in the formula. */
async function savedAgain(blocks: readonly Block[], edit: (xml: string, path: string) => string = (xml) => xml): Promise<Uint8Array> {
  const files = unzipText(await exportOdt(doc(...blocks)));
  return zipSync(Object.fromEntries(Object.entries(files).map(([path, xml]) => [path, strToU8(edit(xml.replace(/<annotation encoding="application\/x-tex">[^<]*<\/annotation>/, ""), path))])));
}

const documents: [string, Block[]][] = [
  ["in a line, with marks", [p(text("so "), math("x^2", [bold]), text(" and "), math("\\frac{a}{b}", [link("https://a.b/")]), text("."))]],
  ["alone in a line", [p(math("a < b"))]],
  ["on their own", [equation("a < b\n+ c"), p(text("after"))]],
  ["in a heading, a list and a quote", [h(2, text("On "), math("\\pi")), { id: "l", type: "bullet_list", children: [li(p(text("one "), math("x"))), li(p(text("two")), equation("y"))] }, { id: "q", type: "blockquote", children: [equation("z"), p(math("z"))] }]],
];

describe("equations in .odt files", () => {
  it.each(documents)("come back as they were %s", async (_name, blocks) => {
    expect(shape((await importOdt(await exportOdt(doc(...blocks)))).blocks)).toEqual(shape(blocks));
    expect(shape((await importOdt(await savedAgain(blocks))).blocks)).toEqual(shape(blocks));
  });

  it("are formula objects that the manifest names", async () => {
    const files = unzipText(await exportOdt(doc(p(math("x^2")), equation("y"))));
    expect(files["content.xml"]).toContain('xlink:href="./Equation 1"');
    expect(files["Equation 1/content.xml"]).toContain('<annotation encoding="application/x-tex">x^2</annotation><annotation encoding="StarMath 5.0">{ x } ^ { 2 }</annotation>');
    expect(files["Equation 2/content.xml"]).toContain('display="block"');
    expect(files["META-INF/manifest.xml"]).toContain('manifest:full-path="Equation 2/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.formula"');
  });

  it("stay code when their TeX can't be drawn", async () => {
    const back = await importOdt(await exportOdt(doc(p(text("so "), math("\\foo")), equation("\\foo"))));
    expect(shape(back.blocks)).toEqual([{ type: "paragraph", content: [{ text: "so " }, { text: "\\foo", marks: [{ type: "code" }] }] }, { type: "code_block", attrs: { language: null }, content: [{ text: "\\foo" }] }]);
  });

  it("tell what they say now when someone changed them in LibreOffice", async () => {
    const file = await savedAgain([p(text("so "), math("x^2"))], (xml) => xml.replace("{ x } ^ { 2 }", "{ x } ^ { 3 }"));
    expect(shape((await importOdt(file)).blocks)).toEqual([{ type: "paragraph", content: [{ text: "so " }, { text: "{ x } ^ { 3 }", marks: [{ type: "code" }] }] }]);
  });

  it("from other programs keep their TeX, their notation or their characters, and never cost the document", async () => {
    const read = async (content: string) => {
      const file = await savedAgain([p(text("a "), math("x"), text(" b"))], (xml, path) => (path.startsWith("Equation") ? content : xml.replace(/<svg:desc>.*?<\/svg:desc>/, "")));
      return (shape((await importOdt(file)).blocks) as Block[])[0]!.content;
    };
    const around = (inline: Inline): Inline[] => [text("a "), inline, text(" b")];
    const code = (value: string): Inline => ({ text: value, marks: [{ type: "code" }] });
    const ns = 'xmlns:m="http://www.w3.org/1998/Math/MathML"';
    expect(await read(`<!DOCTYPE m:math SYSTEM "math.dtd"><m:math ${ns}><m:semantics><m:mi>y</m:mi><m:annotation encoding="StarMath 5.0">y over 2</m:annotation></m:semantics></m:math>`)).toEqual(around(code("y over 2")));
    expect(await read(`<m:math ${ns}><m:semantics><m:mi>y</m:mi><m:annotation encoding="application/x-tex">y_1</m:annotation></m:semantics></m:math>`)).toEqual(around(math("y_1")));
    expect(await read(`<m:math ${ns}><m:mi>y</m:mi><m:mo>+</m:mo><m:mn>1</m:mn></m:math>`)).toEqual(around(code("y+1")));
    for (const broken of [`<m:math ${ns}><m:mi>`, "<office:document-content/>", "", `<m:math ${ns}/>`]) expect(await read(broken), broken).toEqual([text("a b")]);
  });

  it("are read from hostile files in bounded time", async () => {
    const ns = 'xmlns="http://www.w3.org/1998/Math/MathML"';
    const contents = ["<math ".repeat(40_000), `<math ${ns}>${"<mrow>".repeat(100_000)}`, `<math ${ns}>${"<mi>x</mi>".repeat(60_000)}</math>`, `<math ${ns}><semantics><mi>x</mi>${"<annotation encoding='x'>a</annotation>".repeat(20_000)}</semantics></math>`];
    for (const content of contents) {
      const file = await savedAgain([p(math("x"))], (xml, path) => (path.startsWith("Equation") ? content : xml));
      expect((await timeFastestAsync(async () => void (await importOdt(file)))).ms).toBeLessThan(timeBudgetMs());
    }
    // One formula shown many times may not make a document of many times its length.
    const file = await savedAgain([p(math("x"))], (xml, path) =>
      path.startsWith("Equation") ? `<math ${ns}><semantics><mi>x</mi><annotation encoding="application/x-tex">${"y".repeat(100_000)}</annotation></semantics></math>` : xml.replace(/<draw:frame.*<\/draw:frame>/, (frame) => frame.repeat(1_000)),
    );
    await expect(importOdt(file)).rejects.toMatchObject({ code: "too_large" });
  });

  it("past the most a file holds are written as code", async () => {
    const files = unzipText(await exportOdt(doc(p(...Array.from({ length: 5_002 }, () => math("x"))))));
    expect(Object.keys(files).filter((path) => path.startsWith("Equation"))).toHaveLength(5_000);
    expect(files["content.xml"]).toContain('<text:span text:style-name="Source_20_Text">x</text:span>');
  });
});

describe("StarMath", () => {
  it.each([
    ["-a + b = -1", "- a + b = - 1"],
    ["a = = -", 'a "=" "=" "−"'],
    ["\\sum_{i=1}^{n} i^2", "sum from { i = 1 } to { n } { i } ^ { 2 }"],
    ["\\int_0^1 f(x)\\,dx", "int _ { 0 } ^ { 1 } f \\( x \\) ` d x"],
    ["\\sum", "sum {}"],
    ["\\sum - x", "sum {} - x"],
    ["{\\bigcap_a^b}_c", "{ oper ⋂ from { a } to { b } {} } _ { c }"],
    ["\\hat x + \\overline{ab}", "hat { x } + overline { a b }"],
    ["\\underbrace{a}_{n}", "{ { a } underbrace { n } }"],
    ["\\lim_{x \\to 0}", '{ { "lim" } csub { x toward 0 } }'],
    ["\\begin{cases}1 & x\\\\ 0\\end{cases}", "left lbrace matrix { alignl { 1 } # alignl { x } ## alignl { 0 } # {} } right none"],
    ["\\left.\\frac12\\right|", "left none { { 1 } over { 2 } } right rline"],
    ["\\binom{n}{k}", "left ( binom { n } { k } right )"],
    ["a \\backslash b", 'a "∖" b'],
    ["\\text{say \"over\"} \\%", '"say ”over”" "%"'],
  ])("writes %s", (tex, notation) => expect(notationOf(tex)).toBe(notation));
});
