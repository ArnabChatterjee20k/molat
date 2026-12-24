// A picture that can't be written still leaves its alt text, so the reader knows one was there.
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { Block, Doc } from "@molat/engine";
import { exportDocx, exportEpub, exportOdt, importDocx } from "../src/index.ts";
import { parseXml, textOf, type XmlElement } from "../src/xml.ts";
import { doc, image, li, p, pngDataUrl, quote, text, ul, unzipText } from "./kit.ts";
import { resolvedInWord, trackedChangeProblems } from "./word-review.ts";

const exporters = { docx: exportDocx, epub: exportEpub, odt: exportOdt } as const;
const textPart = { docx: "word/document.xml", epub: "EPUB/chapter-1.xhtml", odt: "content.xml" } as const;
const body = async (format: keyof typeof exporters, input: Doc) => parseXml(strFromU8(unzipSync(await exporters[format](input))[textPart[format]]!));

describe.each(["docx", "epub", "odt"] as const)("a picture left out of %s", (format) => {
  it("leaves its alt text, or the word Image, where it stood", async () => {
    const written = textOf(await body(format, doc(p(text("before ")), image("./hills.svg", "Green\n hills", 10, 10), p(text(" between ")), image("javascript:alert(1)", " ", 10, 10), p(text(" after")))));
    expect(written).toMatch(/before\s*Green hills\s*between\s*Image\s*after/);
  });

  it("leaves it in lists and quotes too, and not for a picture that is written", async () => {
    const written = textOf(await body(format, doc(ul(li(p(text("item")), image("a.png", "IN-ITEM", 10, 10))), quote(image("b.png", "IN-QUOTE", 10, 10)), image("", null, 10, 10))));
    expect(written).toContain("IN-ITEM");
    expect(written).toContain("IN-QUOTE");
    expect(written).not.toContain("Image");
    // In ODT the description of a picture is text of its frame.
    if (format !== "odt") expect(textOf(await body(format, doc(p(text("x")), image(pngDataUrl, "SHOWN", 10, 10))))).not.toContain("SHOWN");
  });
});

it("tracks the alt text of a left-out picture in Word as the picture would be", async () => {
  const author = { kind: "user", id: "ann" } as const;
  const suggested = (kind: "insert" | "remove", alt: string): Block => ({ ...image("./a.png", alt, 10, 10), suggestion: { kind, suggestion: alt, author } });
  const file = await exportDocx(doc(p(text("start")), suggested("insert", "NEW"), p(text("middle")), suggested("remove", "GONE"), p(text("end"))), { suggestionsAs: "markup" });
  expect(trackedChangeProblems(file)).toEqual([]);
  const linesIn = async (isAccepting: boolean) => (await importDocx(resolvedInWord(file, isAccepting))).blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));
  expect(await linesIn(true)).toEqual(["start", "NEW", "middle", "end"]);
  expect(await linesIn(false)).toEqual(["start", "middle", "GONE", "end"]);
});

it("puts a picture and its caption in ODT where the document has them", async () => {
  const placed = (align: string | null, src: string): Block => ({ id: `i-${align}`, type: "image", attrs: { src, alt: "alt", width: 10, height: 10, caption: `caption ${align}`, align } });
  const root = await body("odt", doc(placed("center", pngDataUrl), placed("right", "./gone.png"), placed(null, pngDataUrl)));
  const all: XmlElement[] = [];
  const visit = (element: XmlElement) => {
    all.push(element);
    for (const child of element.children) if (typeof child !== "string") visit(child);
  };
  visit(root);
  const alignOf = (style: string | undefined) => {
    const found = all.find(({ name, attrs }) => name === "style:style" && attrs["style:name"] === style);
    return found?.children.map((child) => (typeof child === "string" ? undefined : child.attrs["fo:text-align"]))[0];
  };
  expect(all.filter(({ name }) => name === "text:p").map(({ attrs }) => alignOf(attrs["text:style-name"]))).toEqual(["center", "center", "right", "right", undefined, undefined]);
});

it("keeps the caption of a left-out picture in Word where the picture was, as a caption", async () => {
  const picture: Block = { id: "i", type: "image", attrs: { src: "./gone.png", alt: "ALT", width: 10, height: 10, caption: "CAPTION", align: "center" } };
  const xml = unzipText(await exportDocx(doc(picture)))["word/document.xml"]!;
  const paragraphWith = (text: string) => xml.split("<w:p>").find((paragraph) => paragraph.includes(text))!;
  expect(paragraphWith("ALT")).toContain('<w:jc w:val="center"/>');
  expect(paragraphWith("CAPTION")).toContain('<w:jc w:val="center"/>');
  expect(paragraphWith("CAPTION")).toContain('<w:pStyle w:val="Caption"/>');
});
