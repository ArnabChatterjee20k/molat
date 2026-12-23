// A table of contents in Word, PowerPoint, EPUB and ODT files: the headings as a list, as they are when the file is made.
import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import type { Block } from "@molat/engine";
import { exportDocx, exportEpub, exportOdt, exportPptx, importDocx } from "../src/index.ts";
import { doc, h, p, text, unzipText } from "./kit.ts";

const toc: Block = { id: "toc", type: "table_of_contents" };
const input = doc(toc, h(1, text("One")), p(text("body")), h(2, text("Two")), h(4, text("Deep")));
const textsIn = (xml: string): string[] => [...xml.matchAll(/<(?:a|w):t(?: [^>]*)?>([^<]*)</g)].map((match) => match[1]!);

it("is a bullet list in Word, which reads back as one", async () => {
  const file = await exportDocx(input);
  const xml = unzipText(file)["word/document.xml"]!;
  expect(textsIn(xml)).toEqual(["One", "Two", "One", "body", "Two", "Deep"]);
  expect(xml).not.toContain("w:hyperlink");
  const back = await importDocx(file);
  expect(back.blocks.map((block) => block.type)).toEqual(["bullet_list", "heading", "paragraph", "heading", "heading"]);
});

it("is a list on its slide in PowerPoint", async () => {
  const parts = unzipText(await exportPptx(doc(h(1, text("Agenda")), toc, h(1, text("Next")))));
  expect(textsIn(parts["ppt/slides/slide1.xml"]!)).toEqual(["Agenda", "Agenda", "Next"]);
});

it("is a list of working links in an e-book", async () => {
  const files = unzipSync(await exportEpub(input));
  const page = (name: string): string => strFromU8(files[`EPUB/${name}`]!);
  // The first heading starts a page of its own, after the list.
  const targets = [...page("chapter-1.xhtml").matchAll(/<a href="([^"#]+)#([^"]+)"/g)];
  expect(targets).toHaveLength(2);
  for (const [, name, id] of targets) expect(page(name!)).toMatch(new RegExp(`<h[12] id="${id}"`));
});

it("is a list of links in an ODT file", async () => {
  const xml = unzipText(await exportOdt(input))["content.xml"]!;
  const items = [...xml.matchAll(/<text:list-item>.*?<text:a [^>]*xlink:href="#([^"]+)"[^>]*>(.*?)<\/text:a>/g)];
  expect(items.map(([, , inner]) => inner!.replace(/<[^>]+>/g, ""))).toEqual(["One", "Two"]);
  for (const [, id] of items) expect(xml).toContain(`<text:bookmark text:name="${id}"`);
});
