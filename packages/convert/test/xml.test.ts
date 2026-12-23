import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { el, escapeAttr, escapeText, parseXml, textOf, type XmlElement, XmlSyntaxError } from "../src/xml.ts";

describe("XML reader", () => {
  it("rewrites element and attribute prefixes to the canonical one for their namespace", () => {
    const root = parseXml(
      `<?xml version="1.0"?><!-- c --><q:document xmlns:q="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:z="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><q:hyperlink z:id="r1" plain="x"/></q:document>`,
    );
    expect(root.name).toBe("w:document");
    expect(root.children[0]).toEqual({ name: "w:hyperlink", attrs: { "r:id": "r1", plain: "x" }, children: [] });
  });

  it("decodes entities, character references and CDATA", () => {
    const root = parseXml(`<a t="&quot;x&quot; &#65;&#x42;">&lt;b&gt; &amp; <![CDATA[<raw>]]>&#x1F600;</a>`);
    expect(root.attrs.t).toBe('"x" AB');
    expect(textOf(root)).toBe("<b> & <raw>\u{1F600}");
  });

  it("never resolves entity names, namespaces or attributes to built-in object properties", () => {
    const root = parseXml(`<r xmlns:p="constructor" constructor="c"><p:x/>&constructor;&toString;</r>`);
    expect(textOf(root)).toBe("&constructor;&toString;");
    expect(root.children[0]).toMatchObject({ name: "p:x" });
    expect(root.attrs.constructor).toBe("c");
    expect(root.attrs.toString).toBeUndefined();
  });

  it("keeps namespace declarations scoped to their element", () => {
    const root = parseXml(`<r><x:a xmlns:x="http://schemas.openxmlformats.org/drawingml/2006/main"/><x:b/></r>`);
    expect(root.children.map((child) => (typeof child === "string" ? child : child.name))).toEqual(["a:a", "x:b"]);
  });

  it("gives a prefix back what it stood for around the element that declares it again", () => {
    const [main, drawing] = ["wordprocessingml", "drawingml"].map((name) => `http://schemas.openxmlformats.org/${name}/2006/main`);
    const names = (element: XmlElement): unknown[] => [element.name, ...element.children.map((child) => (typeof child === "string" ? child : names(child)))];
    const root = parseXml(`<x:r xmlns:x="${main}" xmlns="${main}"><b xmlns="${drawing}"><x:c xmlns:x="${drawing}" xmlns:x="${main}"/><x:d xmlns:x="${drawing}"><c/></x:d></b><x:e/><f/><b xmlns=""/></x:r>`);
    expect(names(root)).toEqual(["w:r", ["a:b", ["w:c"], ["a:d", ["a:c"]]], ["w:e"], ["w:f"], ["b"]]);
  });

  it("reads tens of thousands of namespace declarations in linear time", () => {
    const declare = (count: number, from = 0) => Array.from({ length: count }, (_, i) => ` xmlns:n${from + i}="u${i}"`).join("");
    const onChildren = `<r${declare(20_000)}>${Array.from({ length: 20_000 }, (_, i) => `<n${i}:c${declare(1, i)} n${i}:a=""/>`).join("")}</r>`;
    const nested = `<r${declare(20_000)}>${Array.from({ length: 200 }, (_, i) => `<c${declare(100, i * 100)}>`).join("")}${`</c>`.repeat(200)}</r>`;
    const sameOnChildren = `<r${declare(20_000)}>${`<c xmlns:other="u"/>`.repeat(40_000)}</r>`;
    for (const [name, source] of Object.entries({ onChildren, sameOnChildren, nested })) {
      const { ms } = timeFastest(() => parseXml(source));
      expect(ms, name).toBeLessThan(timeBudgetMs());
    }
  });

  it("reports mismatched and unclosed tags", () => {
    expect(() => parseXml("<a><b></a>")).toThrow(XmlSyntaxError);
    expect(() => parseXml("<a>")).toThrow(XmlSyntaxError);
    expect(() => parseXml("<a b=c/>")).toThrow(XmlSyntaxError);
  });
});

describe("XML writer", () => {
  it("escapes attribute values, keeps whitespace and leaves out undefined attributes", () => {
    expect(el("x", { a: 'q"<&\n', b: undefined, c: 1 })).toBe('<x a="q&quot;&lt;&amp;&#10;" c="1"/>');
    expect(escapeAttr("\ttab")).toBe("&#9;tab");
    // Each character that is escaped or left out, alone among plain ones: text without any is written as it is.
    for (const [char, inText, inAttr] of [["&", "&amp;", "&amp;"], ["<", "&lt;", "&lt;"], [">", "&gt;", "&gt;"], ['"', '"', "&quot;"], ["\n", "\n", "&#10;"], ["\r", "\r", "&#13;"], ["\t", "\t", "&#9;"], ["\0", "", ""], ["\b", "", ""], ["\v", "", ""], ["\f", "", ""], ["\x1f", "", ""], ["\ufffe", "", ""], ["\uffff", "", ""], ["\ud800", "", ""], ["\udfff", "", ""], ["😀", "😀", "😀"], ["é\u2028", "é\u2028", "é\u2028"]] as const) {
      expect(escapeText(`a${char}b`), JSON.stringify(char)).toBe(`a${inText}b`);
      expect(escapeAttr(`a${char}b`), JSON.stringify(char)).toBe(`a${inAttr}b`);
    }
    expect(parseXml(el("x", { a: " two\nlines\t" })).attrs.a).toBe(" two\nlines\t");
  });
});

describe("runtime", () => {
  it("imports nothing from Node, so it runs in web workers", () => {
    const dir = join(import.meta.dirname, "..", "src");
    const files = readdirSync(dir, { recursive: true }).filter((name): name is string => typeof name === "string" && name.endsWith(".ts"));
    for (const file of files) {
      const source = readFileSync(join(dir, file), "utf8");
      const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
      for (const specifier of imports) expect(specifier, `${file} imports ${specifier}`).toMatch(/^(\.{1,2}\/|fflate$|@molat\/charts$|@molat\/engine(\/math)?$|@molat\/present$)/);
      expect(source, file).not.toMatch(/\b(Buffer|process|require)\b/);
    }
  });
});
