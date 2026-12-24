import { strToU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { defaultSchema, validateDoc, type Block, type JsonValue } from "@molat/engine";
import { exportOdt, importOdt } from "../src/index.ts";
import { parseXml, type XmlElement } from "../src/xml.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { code, doc, highlight, image, li, link, ol, p, pngDataUrl, prettyXml, quote, text, unzipText, withoutIds } from "./kit.ts";
import { sampleDoc } from "./sample.ts";

const contentXml = async (...args: Parameters<typeof exportOdt>) => unzipText(await exportOdt(...args))["content.xml"]!;

/** Every element of an XML part. */
function elementsOf(xml: string): XmlElement[] {
  const found: XmlElement[] = [];
  const open = [parseXml(xml)];
  while (open.length > 0) {
    const element = open.pop()!;
    found.push(element);
    for (const child of element.children) if (typeof child !== "string") open.push(child);
  }
  return found;
}

describe("ODT export", () => {
  it("starts with the uncompressed mimetype, so the file's first bytes say what it is", async () => {
    const file = await exportOdt(sampleDoc);
    const start = String.fromCharCode(...file.subarray(0, 77));
    expect(start.slice(30)).toBe("mimetypeapplication/vnd.oasis.opendocument.text");
    // No extra field, which ODF forbids here.
    expect([file[28], file[29]]).toEqual([0, 0]);
  });

  it("writes the expected content.xml, styles.xml and manifest", async () => {
    const files = unzipText(await exportOdt(sampleDoc));
    for (const path of ["content.xml", "styles.xml", "META-INF/manifest.xml"]) await expect(prettyXml(files[path]!)).toMatchFileSnapshot(`golden/odt/${path.replace("/", "_")}`);
  });

  it("writes math it can't draw as its TeX in code, which reads back as code", async () => {
    const math = { type: "math", attrs: { tex: "\\foo^2" } };
    const back = await importOdt(await exportOdt(doc(p(text("so "), math), { id: "m", type: "math_block", attrs: { tex: "\\foo < b\nc" } })));
    expect(back.blocks.map(({ type, content }) => ({ type, content }))).toEqual([
      { type: "paragraph", content: [{ text: "so " }, { text: "\\foo^2", marks: [{ type: "code" }] }] },
      { type: "code_block", content: [{ text: "\\foo < b\nc" }] },
    ]);
  });

  it("writes a video, a sound and a file as a line with a link and their caption", async () => {
    const xml = await contentXml(doc(
      { id: "v", type: "video_player", attrs: { src: "https://a.b/clip.mp4", caption: "Take two" } },
      { id: "f", type: "file_download", attrs: { src: "javascript:alert(1)", name: "a.pdf", size: 2000 } },
    ));
    expect(xml).toMatch(/xlink:href="https:\/\/a\.b\/clip\.mp4".*Video: clip\.mp4.*Take two.*File: a\.pdf.* · 2 KB/s);
    expect(xml).not.toContain("javascript:");
  });

  it("lists every file in the manifest, and defines every style the text names", async () => {
    const chart: Block = { id: "c", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Month", y: ["Sales"], title: "Sales" } as JsonValue, csv: "Month,Sales\nJan,1\nFeb,2" } };
    const file = await exportOdt(doc(...sampleDoc.blocks, chart, p(text("late"))));
    const files = unzipText(file);
    const listed = elementsOf(files["META-INF/manifest.xml"]!).flatMap(({ attrs }) => (attrs["manifest:full-path"] && attrs["manifest:full-path"] !== "/" ? [attrs["manifest:full-path"]] : []));
    expect(listed.sort()).toEqual(Object.keys(unzipSync(file)).filter((path) => path !== "mimetype" && path !== "META-INF/manifest.xml").sort());
    const all = [...elementsOf(files["styles.xml"]!), ...elementsOf(files["content.xml"]!)];
    const defined = new Set(all.map(({ attrs }) => attrs["style:name"]));
    const named = all.flatMap(({ attrs }) => Object.entries(attrs).flatMap(([name, value]) => (/^(text|table|draw):style-name$|^style:(parent|next)-style-name$/.test(name) ? [value] : [])));
    expect(named.filter((name) => !defined.has(name))).toEqual([]);
  });

  it("writes a chart as a picture and its data as a table, and reads back the data only", async () => {
    const chart: Block = { id: "c", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Month", y: ["Sales"], title: "Sales" } as JsonValue, csv: "Month,Sales\nJan,1\nFeb,2" } };
    const file = await exportOdt(doc(chart));
    expect(Object.keys(unzipSync(file))).toContain("Pictures/image1.svg");
    const back = await importOdt(file);
    expect(back.blocks.map(({ type }) => type)).toEqual(["table"]);
    expect(JSON.stringify(back)).toContain("Feb");
  });

  it("embeds each picture once, links web pictures that aren't loaded, and leaves unsafe ones out", async () => {
    const asked: string[] = [];
    const input = doc(image("https://a.example/1.png", "one", 10, 10), image("https://a.example/1.png", null, 20, 20), image("https://a.example/2.png", null, 10, 10), image("javascript:alert(1)", "bad", 10, 10), image("https://a.example/3.png", null, 5, 5));
    const file = await exportOdt(input, {
      loadImage: (src) => {
        asked.push(src);
        if (src.endsWith("3.png")) throw new Error("offline");
        return src.endsWith("1.png") ? { bytes: strToU8("one"), mime: "image/png" } : null;
      },
    });
    expect(asked).toEqual(["https://a.example/1.png", "https://a.example/2.png", "https://a.example/3.png"]);
    const hrefs = elementsOf(unzipText(file)["content.xml"]!).filter(({ name }) => name === "draw:image").map(({ attrs }) => attrs["xlink:href"]);
    expect(hrefs.sort()).toEqual(["Pictures/image1.png", "Pictures/image1.png", "https://a.example/2.png", "https://a.example/3.png"]);
  });

  it("fits a picture to the page, keeping its shape", async () => {
    const xml = await contentXml(doc(image(pngDataUrl, null, 1e300, 5e299)));
    expect(xml).toContain('svg:width="6.5in" svg:height="3.25in"');
  });

  it("writes no link a document must not have, and code without other formatting", async () => {
    const xml = await contentXml(doc(p(text("x", link("javascript:alert(1)")), text("y", code, highlight("#ff0000")))));
    expect(xml).not.toContain("xlink:href");
    expect(xml).toContain('<text:span text:style-name="Source_20_Text">y</text:span>');
  });

  it("escapes a language that isn't a plain word, and reads it back", async () => {
    const input = doc({ id: "c", type: "code_block", attrs: { language: `c++ "x" <y>)` }, content: [{ text: "1" }] });
    expect(withoutIds(await importOdt(await exportOdt(input)))).toEqual(withoutIds(input));
  });

  it("writes custom blocks as their text form, and unknown ones as their content", async () => {
    const xml = await contentXml(
      { blocks: [{ id: "e", type: "embed", attrs: { url: "https://e.example/" } }, { id: "u", type: "panel", children: [p(text("inside"))] }] },
      { blocks: [{ type: "embed", spec: { kind: "atom" }, toInlines: (block: Block) => [{ text: String(block.attrs!.url) }] } as never] },
    );
    expect(xml).toContain("https://e.example/");
    expect(xml).toContain("inside");
  });

  it("writes and reads back huge and deep documents in time", async () => {
    let deep: Block = p(text("bottom"));
    for (let depth = 0; depth < 5_000; depth++) deep = depth % 3 === 0 ? quote(deep) : ol(li(deep));
    for (const input of [doc(deep, p(text("after"))), doc(...Array.from({ length: 5_000 }, (_, i) => p(text(`a  ${i}`), text(" b ", link(`#b${i}`))))), doc(p(text(" \t".repeat(50_000))))]) {
      await exportOdt(input);
      const { ms, value } = await timeFastestAsync(() => exportOdt(input));
      expect(ms).toBeLessThan(timeBudgetMs());
      expect(validateDoc(await importOdt(value), defaultSchema)).toEqual({ ok: true });
    }
  });
});
