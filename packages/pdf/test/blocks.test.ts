import { describe, expect, it } from "vitest";
import type { Block, Inline } from "@molat/engine";
import { exportPdf, type SkippedImage } from "../src/index.ts";
import { createFontSet } from "../src/fonts/faces.ts";
import { layoutLines } from "../src/layout/lines.ts";
import { colors } from "../src/layout/paint.ts";
import { encodePng, jpegBytes } from "./images.ts";
import {
  bold,
  code,
  codeBlock,
  doc,
  h,
  hardBreak,
  highlight,
  hr,
  image,
  italic,
  li,
  link,
  ol,
  p,
  pngDataUrl,
  quote,
  strike,
  sub,
  sup,
  task,
  tasks,
  text,
  ul,
  underline,
} from "./kit.ts";
import { imageObjects, pageContents, rawObjects, readPdf } from "./read-pdf.ts";

/** Resource name (e.g. F2) → base font name, from the shared resources dictionary. */
function fontResources(bytes: Uint8Array): Map<string, string> {
  const objects = rawObjects(bytes);
  const resources = objects.find((object) => object.dict.startsWith("<< /Font") || object.dict.startsWith("<< /XObject"))!;
  const map = new Map<string, string>();
  for (const [, resource, id] of resources.dict.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const font = objects.find((object) => object.id === Number(id))!;
    map.set(resource!, /\/BaseFont \/(\S+)/.exec(font.dict)![1]!);
  }
  return map;
}

/** Each text-showing operation of page 1: base font, size and the bytes shown (standard fonts: WinAnsi). */
function shownText(bytes: Uint8Array): { font: string; size: number; text: string }[] {
  const fonts = fontResources(bytes);
  return [...pageContents(bytes)[0]!.matchAll(/\/(F\d+) ([\d.]+) Tf .*? <([0-9a-f]*)> Tj/g)].map(([, resource, size, hex]) => ({
    font: fonts.get(resource!)!,
    size: Number(size),
    text: hex!.replace(/../g, (pair) => String.fromCharCode(parseInt(pair, 16))),
  }));
}

const lines = async (bytes: Uint8Array) => (await readPdf(bytes)).pageTexts[0]!.split("\n");

describe("paragraphs and marks", () => {
  it("sets each mark with its font, size, color or decoration", async () => {
    const bytes = await exportPdf(
      doc(
        p(
          text("plain "),
          text("bold", bold),
          text(" "),
          text("italic", italic),
          text(" "),
          text("both", bold, italic),
          text(" "),
          text("code", code),
          text(" H"),
          text("2", sub),
          text("O x"),
          text("2", sup),
          text(" "),
          text("under", underline),
          text(" "),
          text("struck", strike),
          text(" "),
          text("marked", highlight("#00ff00")),
          text(" "),
          text("site", link("https://example.com/")),
        ),
      ),
    );
    const shown = shownText(bytes);
    const find = (value: string) => shown.find((run) => run.text === value)!;
    expect(find("plain ")).toMatchObject({ font: "Helvetica", size: 11 });
    expect(find("bold")).toMatchObject({ font: "Helvetica-Bold" });
    expect(find("italic")).toMatchObject({ font: "Helvetica-Oblique" });
    expect(find("both")).toMatchObject({ font: "Helvetica-BoldOblique" });
    expect(find("code")).toMatchObject({ font: "Courier" });
    expect(shown.filter((run) => run.text === "2").map((run) => run.size)).toEqual([7.7, 7.7]);

    const content = pageContents(bytes)[0]!;
    // Highlight: a filled green box behind the text.
    expect(content).toMatch(/0 1 0 rg [\d.]+ [\d.]+ [\d.]+ [\d.]+ re f/);
    // Underline, strike-through and the link's underline are lines drawn in the text color.
    expect(content.match(/ l S Q/g)!.length).toBe(3);
    expect(await lines(bytes)).toEqual(["plain bold italic both code H2O x2 under struck marked site"]);
    expect((await readPdf(bytes)).links.map((l) => l.url)).toEqual(["https://example.com/"]);
  });

  it("wraps long paragraphs at spaces, within the text column", async () => {
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
    const bytes = await exportPdf(doc(p(text(words))), { margins: 72 });
    const read = await lines(bytes);
    expect(read.length).toBeGreaterThan(5);
    expect(read.join(" ")).toBe(words);
    // No text starts left of the margin or runs past the right one (A4 is 595.28 wide).
    for (const [, x] of pageContents(bytes)[0]!.matchAll(/1 0 0 1 ([\d.]+) [\d.]+ Tm/g)) expect(Number(x)).toBeGreaterThanOrEqual(72);
  });

  it("breaks a line at a hard break and at a newline inside text", async () => {
    const bytes = await exportPdf(doc(p(text("one"), hardBreak, text("two\nthree"))));
    expect(await lines(bytes)).toEqual(["one", "two", "three"]);
  });

  it("draws nothing for default-ignorable characters, and a soft hyphen only where a line breaks", async () => {
    const bytes = await exportPdf(doc(p(text("Heart \u2764\uFE0F, zw\u200Dj, \uFEFFbom, soft\u00ADhyphen"))));
    const shown = shownText(bytes).map((run) => run.text).join("");
    expect(shown).toBe("Heart \u2764, zwj, bom, softhyphen".replace("\u2764", "?"));
    // A long run of soft-hyphenated words wraps at the soft hyphens and shows a hyphen at each break.
    const word = "ex\u00ADtra\u00ADor\u00ADdi\u00ADnary";
    const wrapped = await exportPdf(doc(p(text(Array.from({ length: 12 }, () => word).join("")))), { margins: 200 });
    const lines = shownText(wrapped).map((run) => run.text);
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.slice(0, -1).every((line) => line.endsWith("-"))).toBe(true);
    expect(lines.join("").replace(/-/g, "")).toBe("extraordinary".repeat(12));
  });

  it("breaks at a soft hyphen only where the hyphen it shows still fits", () => {
    const fonts = createFontSet();
    const style = { size: 11, lineHeight: 1.4, bold: false, italic: false, mono: false, color: colors.text, wrap: "words" } as const;
    const content = [text("ex\u00ADtra\u00ADor\u00ADdi\u00ADnary".repeat(6))];
    for (let width = 40; width <= 200; width += 0.25) {
      for (const line of layoutLines(content, style, 0, width, fonts)) expect(line.width).toBeLessThanOrEqual(width + 0.001);
    }
  });

  it("writes mentions and other labelled atoms as text", async () => {
    const atoms: Block = { id: "a", type: "paragraph", content: [{ type: "mention", attrs: { label: "ana" } }, { text: " " }, { type: "emoji", attrs: { text: "*" } }, { type: "widget" }] };
    expect(await lines(await exportPdf(doc(atoms)))).toEqual(["@ana *"]);
  });
});

describe("headings", () => {
  it("sizes each level, tags it H1–H6 and adds it to the outline", async () => {
    const bytes = await exportPdf(doc(...[1, 2, 3, 4, 5, 6].map((level) => h(level, text(`Level ${level}`)))));
    const sizes = shownText(bytes).map((run) => [run.text, run.font, run.size]);
    expect(sizes).toEqual([
      ["Level 1", "Helvetica-Bold", 22],
      ["Level 2", "Helvetica-Bold", 17.6],
      ["Level 3", "Helvetica-Bold", 14.85],
      ["Level 4", "Helvetica-Bold", 12.65],
      ["Level 5", "Helvetica-Bold", 11.55],
      ["Level 6", "Helvetica-Bold", 11],
    ]);
    const pdf = await readPdf(bytes);
    expect(pdf.structRoles[0]).toEqual(["Document", "H1", "H2", "H3", "H4", "H5", "H6"]);
    const flat: string[] = [];
    const walk = (items: typeof pdf.outline, depth: number) => items.forEach((item) => (flat.push(`${depth}:${item.title}`), walk(item.items, depth + 1)));
    walk(pdf.outline, 0);
    expect(flat).toEqual(["0:Level 1", "1:Level 2", "2:Level 3", "3:Level 4", "4:Level 5", "5:Level 6"]);
  });
});

describe("lists", () => {
  it("numbers ordered lists from their start, nests lists and tags them L, LI, Lbl and LBody", async () => {
    const list: Block = { ...ol(li(p(text("three"))), li(p(text("four")), ul(li(p(text("nested")))))), attrs: { start: 3 } };
    const bytes = await exportPdf(doc(list, ul(li(p(text("bullet"))))));
    expect(await lines(bytes)).toEqual(["3. three", "4. four", "nested", "bullet"]);
    const pdf = await readPdf(bytes);
    expect(pdf.structRoles[0]!.slice(0, 6)).toEqual(["Document", "L", "LI", "Lbl", "LBody", "P"]);
    // Bullets are drawn as shapes: a filled disc for the first level, a circle for the second.
    const content = pageContents(bytes)[0]!;
    expect(content.match(/ c f/g)!.length).toBe(1);
    expect(content.match(/ c S Q/g)!.length).toBe(1);
  });

  it("draws task items as checkboxes, ticked when checked", async () => {
    const bytes = await exportPdf(doc(tasks(task(true, p(text("done"))), task(false, p(text("open"))))));
    expect(await lines(bytes)).toEqual(["done", "open"]);
    const content = pageContents(bytes)[0]!;
    expect(content.match(/ re S Q/g)!.length).toBe(2);
    expect(content.match(/1 J 1 j/g)!.length).toBe(1);
  });

  it("indents nested items and keeps an empty item's marker", async () => {
    const bytes = await exportPdf(doc(ul(li(p(text("outer")), ul(li(p(text("inner"))))), li())));
    const content = pageContents(bytes)[0]!;
    const x = (word: string) => {
      const shown = shownText(bytes).findIndex((run) => run.text === word);
      return Number([...content.matchAll(/1 0 0 1 ([\d.]+) [\d.]+ Tm/g)][shown]![1]);
    };
    expect(x("inner") - x("outer")).toBeCloseTo(18.7, 1);
    expect(content.match(/ c f| c S Q| re f/g)!.length).toBe(3);
  });
});

describe("quotes, code and rules", () => {
  it("indents a quote, draws its bar and tags it BlockQuote", async () => {
    const bytes = await exportPdf(doc(quote(p(text("quoted")), quote(p(text("deeper"))))));
    expect(await lines(bytes)).toEqual(["quoted", "deeper"]);
    const pdf = await readPdf(bytes);
    expect(pdf.structRoles[0]).toEqual(["Document", "BlockQuote", "P", "BlockQuote", "P"]);
    const bars = [...pageContents(bytes)[0]!.matchAll(/2\.5 w ([\d.]+) [\d.]+ m/g)].map((match) => Number(match[1]));
    expect(new Set(bars)).toEqual(new Set([55.5, 69.8]));
  });

  it("writes a callout as its tone in words above its blocks, beside a bar in the tone's color", async () => {
    const callout = (tone: string, ...children: Block[]): Block => ({ id: `callout-${tone}`, type: "callout", attrs: { tone }, children });
    const bytes = await exportPdf(doc(callout("warning", p(text("Mind the gap")), ul(li(p(text("twice"))))), callout("unheard_of"), p(text("after"))));
    expect(await lines(bytes)).toEqual(["Warning", "Mind the gap", "twice", "Note", "after"]);
    expect(shownText(bytes).find((run) => run.text === "Warning")!.font).toContain("Bold");
    const pdf = await readPdf(bytes);
    expect(pdf.structRoles[0]!.slice(0, 4)).toEqual(["Document", "Div", "P", "P"]);
    const barColors = [...pageContents(bytes)[0]!.matchAll(/([\d.]+ [\d.]+ [\d.]+) RG 2\.5 w/g)].map((match) => match[1]);
    expect(new Set(barColors)).toEqual(new Set(["0.541 0.341 0", "0.043 0.384 0.769"]));
  });

  it("draws the bar of a callout in a table cell in the tone's color", async () => {
    const callout: Block = { id: "c", type: "callout", attrs: { tone: "warning" }, children: [p(text("Mind the gap"))] };
    const table: Block = { id: "t", type: "table", children: [{ id: "k", type: "table_column" }, { id: "r", type: "table_row", children: [{ id: "x", type: "table_cell", attrs: { column: "k" }, children: [callout] }] }] };
    const barColors = [...pageContents(await exportPdf(doc(table)))[0]!.matchAll(/([\d.]+ [\d.]+ [\d.]+) RG 2\.5 w/g)].map((match) => match[1]);
    expect(new Set(barColors)).toEqual(new Set(["0.541 0.341 0"]));
  });

  it("keeps a callout's label on the page of its first line", async () => {
    for (let count = 30; count < 45; count++) {
      const pages = (await readPdf(await exportPdf(doc(...Array.from({ length: count }, () => p(text("x"))), { id: "c", type: "callout", children: [p(text("inside"))] })))).pageTexts;
      const labelPage = pages.findIndex((page) => page.split("\n").includes("Note"));
      expect(pages[labelPage]!.split("\n"), String(count)).toContain("inside");
    }
  });

  it("writes a toggle open, its title in bold and the rest set in", async () => {
    const bytes = await exportPdf(doc({ id: "t", type: "toggle", children: [p(text("Title")), p(text("Hidden")), ul(li(p(text("listed"))))] }, p(text("after"))));
    expect(await lines(bytes)).toEqual(["Title", "Hidden", "listed", "after"]);
    const shown = shownText(bytes);
    expect(shown.find((run) => run.text === "Title")!.font).toContain("Bold");
    expect(shown.find((run) => run.text === "Hidden")!.font).not.toContain("Bold");
  });

  it("sets code in monospace on a background, keeps every space, and breaks long lines at any character", async () => {
    const long = "x".repeat(150);
    const bytes = await exportPdf(doc(codeBlock(`  indented\n${long}\n\ttab`)));
    const shown = shownText(bytes);
    expect(shown.every((run) => run.font === "Courier")).toBe(true);
    // The column is 487.28 pt less 2 × 7.7 pt padding; Courier at 9.68 pt is 5.808 pt a character: 81 fit.
    expect(shown.map((run) => run.text)).toEqual(["  indented", "x".repeat(81), "x".repeat(69), "    tab"]);
    expect(pageContents(bytes)[0]!).toMatch(/\/Artifact BMC\n0\.953 0\.957 0\.965 rg/);
    expect((await readPdf(bytes)).structRoles[0]).toEqual(["Document", "Code"]);
  });

  it("writes math as its TeX in monospace", async () => {
    const math: Inline = { type: "math", attrs: { tex: "x^2" } };
    const bytes = await exportPdf(doc(p(text("so "), math), { id: "m", type: "math_block", attrs: { tex: "a < b" } }));
    expect(await lines(bytes)).toEqual(["so x^2", "a < b"]);
    for (const tex of ["x^2", "a < b"]) expect(shownText(bytes).find((run) => run.text === tex)?.font).toBe("Courier");
    expect((await readPdf(bytes)).structRoles[0]).toEqual(["Document", "P", "Code"]);
  });

  it("draws a horizontal rule across the column as decoration", async () => {
    const bytes = await exportPdf(doc(p(text("above")), hr(), p(text("below"))));
    expect(pageContents(bytes)[0]!).toMatch(/\/Artifact BMC\nq [\d. ]+ RG 0\.75 w 54 [\d.]+ m 541\.28 [\d.]+ l S Q\nEMC/);
    expect((await readPdf(bytes)).structRoles[0]).toEqual(["Document", "P", "P"]);
  });

  it("keeps the text of unknown block types", async () => {
    const custom: Block = { id: "c", type: "panel", children: [p(text("inside"))] };
    const textual: Block = { id: "t", type: "note", content: [{ text: "note text" }] };
    expect(await lines(await exportPdf(doc(custom, textual)))).toEqual(["inside", "note text"]);
  });
});

describe("videos, sounds and files", () => {
  it("are a line with their name, linked, and their caption", async () => {
    const bytes = await exportPdf(doc({ id: "v", type: "video_player", attrs: { src: "https://a.b/clip.mp4", caption: "Take two" } }, { id: "f", type: "file_download", attrs: { src: "blob:https://a.b/1", name: "a.pdf", size: 2_000_000 } }));
    const words = JSON.stringify(await readPdf(bytes));
    for (const part of ["clip.mp4", "Take two", "a.pdf", "2 MB"]) expect(words).toContain(part);
    expect(words).toContain("https://a.b/clip.mp4");
    expect(words).not.toContain("blob:");
  });
});

describe("images", () => {
  const png = encodePng({ width: 400, height: 200, colorType: 6, depth: 8, samples: (x, y) => [x & 0xff, y, 90, 200] });
  const pngUrl = `data:image/png;base64,${Buffer.from(png).toString("base64")}`;

  it("embeds a PNG with an alpha mask, at its CSS size in points, tagged as a figure with alt text", async () => {
    const bytes = await exportPdf(doc(image(pngUrl, "A chart", 200, 100)));
    const [color, mask] = [imageObjects(bytes).find((dict) => dict.includes("/SMask"))!, imageObjects(bytes).find((dict) => dict.includes("/DeviceGray"))!];
    expect(color).toMatch(/\/Width 400 \/Height 200 .*\/ColorSpace \/DeviceRGB/);
    expect(mask).toMatch(/\/Width 400 \/Height 200/);
    expect(pageContents(bytes)[0]!).toMatch(/q 150 0 0 75 54 [\d.]+ cm \/Im1 Do Q/);
    expect((await readPdf(bytes)).figureAlts).toEqual(["A chart"]);
  });

  it("scales a wide image down to the column width, keeping its aspect ratio", async () => {
    const bytes = await exportPdf(doc(image(pngUrl, null)), { margins: 72 });
    // 400×200 px is 300×150 pt; the A4 column with 1-inch margins is 451.28 pt, so it fits as is.
    expect(pageContents(bytes)[0]!).toMatch(/q 300 0 0 150 72 /);
    const wide = await exportPdf(doc(image(pngUrl, null, 2000)), { margins: 72 });
    expect(pageContents(wide)[0]!).toMatch(/q 451\.28 0 0 225\.64 72 /);
  });

  it("puts an image at its place in the column, with its caption under it", async () => {
    const placed = (attrs: Record<string, string>): Block => {
      const block = image(pngUrl, "Hills", 200, 100);
      return { ...block, attrs: { ...block.attrs, ...attrs } };
    };
    // 200 px is 150 pt, in a column 451.28 pt wide that starts at 72.
    const lefts = await Promise.all(["left", "center", "right", "wide"].map(async (align) => Number(/q 150 0 0 75 ([\d.]+) /.exec(pageContents(await exportPdf(doc(placed({ align })), { margins: 72 }))[0]!)?.[1])));
    expect(lefts).toEqual([72, expect.closeTo(222.64, 1), expect.closeTo(373.28, 1), 72]);
    const read = await readPdf(await exportPdf(doc(placed({ caption: "A low sun" }), p(text("after")))));
    expect(JSON.stringify(read)).toMatch(/A low sun.*after/);
  });

  it("passes JPEG through, loads sources with loadImage, and draws a reported placeholder for what can't be drawn", async () => {
    const loaded: string[] = [];
    const skipped: SkippedImage[] = [];
    const bytes = await exportPdf(
      doc(
        image("https://cdn.example/photo.jpg", "Photo"),
        image("https://cdn.example/missing.png", "Gone"),
        image("https://cdn.example/broken.png", null),
        image("data:image/gif;base64,R0lGODlh", "Gif"),
        image(pngDataUrl, "Pixel"),
      ),
      {
        loadImage: async (src) => {
          loaded.push(src);
          if (src.endsWith("photo.jpg")) return { bytes: jpegBytes, mime: "image/jpeg" };
          if (src.endsWith("broken.png")) throw new Error("network down");
          if (src.startsWith("data:")) return { bytes: Uint8Array.from(atob(src.split(",")[1]!), (c) => c.charCodeAt(0)), mime: "image/png" };
          return null;
        },
        onImageSkipped: (image) => skipped.push(image),
      },
    );
    expect(loaded).toHaveLength(5);
    expect(skipped).toEqual([
      { src: "https://cdn.example/missing.png", alt: "Gone", reason: "not_loaded" },
      { src: "https://cdn.example/broken.png", alt: undefined, reason: "not_loaded" },
      { src: "data:image/gif;base64,R0lGODlh", alt: "Gif", reason: "unsupported" },
    ]);
    const images = imageObjects(bytes);
    expect(images.filter((dict) => dict.includes("/DCTDecode"))).toEqual([expect.stringMatching(/\/Width 32 \/Height 16 .*\/DeviceRGB/)]);
    const pdf = await readPdf(bytes);
    // Each placeholder is a Figure whose alt is the image's alt text, or what happened to it; the same text shows in the box.
    expect(pdf.figureAlts).toEqual(["Photo", "Gone", "Image not available", "Gif", "Pixel"]);
    expect(pdf.pageTexts[0]!.split("\n")).toEqual(["Gone", "Image not available", "Gif"]);

    // Sources the shared image URL check refuses never reach loadImage; they are reported too.
    skipped.length = 0;
    await exportPdf(doc(image("file:///etc/passwd", null), image("data:image/svg+xml;base64,PHN2Zy8+", null), image("", "Empty")), {
      loadImage: (src) => (loaded.push(src), null),
      onImageSkipped: (image) => skipped.push(image),
    });
    expect(loaded).toHaveLength(5);
    expect(skipped.map((image) => image.reason)).toEqual(["unsafe_url", "unsafe_url", "unsafe_url"]);
  });

  it("keeps a skipped image's size from its header, or from the block, for the placeholder", async () => {
    // A PNG header for 5000 × 4000 pixels (20 million, over maxPixels): never decoded, so the data can be anything.
    const header = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x13, 0x88, 0, 0, 0x0f, 0xa0, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
    const skipped: SkippedImage[] = [];
    const bytes = await exportPdf(doc(image("https://cdn.example/huge.png", "Huge"), image("https://cdn.example/gone.png", null, 300, 150)), {
      loadImage: (src) => (src.endsWith("huge.png") ? { bytes: header, mime: "image/png" } : null),
      onImageSkipped: (image) => skipped.push(image),
    });
    expect(skipped.map((image) => image.reason)).toEqual(["too_large", "not_loaded"]);
    const content = pageContents(bytes)[0]!;
    // 5000 × 4000 at ¾ point a pixel, fitted to the 487.28-point column: 487.28 × 389.82. The block's 300 × 150 is 225 × 112.5.
    const boxes = [...content.matchAll(/([\d.]+) ([\d.]+) re S/g)].map(([, width, height]) => [Number(width), Number(height)]);
    expect(boxes).toEqual([
      [487.28, 389.824],
      [225, 112.5],
    ]);
    expect(imageObjects(bytes)).toEqual([]);
  });
});

describe("empty documents", () => {
  it("still have one page", async () => {
    const pdf = await readPdf(await exportPdf(doc()));
    expect(pdf.pageCount).toBe(1);
    expect(pdf.text).toBe("");
  });
});
