import { describe, expect, it } from "vitest";
import { exportPdf } from "../src/index.ts";
import { doc, h, link, p, text, withId } from "./kit.ts";
import { latin1, pageContents, rawObjects, readPdf } from "./read-pdf.ts";

describe("page setup", () => {
  it("uses Letter, a custom size and custom margins", async () => {
    expect((await readPdf(await exportPdf(doc(p(text("x"))), { pageSize: "Letter" }))).pageSize).toEqual({ width: 612, height: 792 });
    expect((await readPdf(await exportPdf(doc(p(text("x"))), { pageSize: { width: 300, height: 400 } }))).pageSize).toEqual({ width: 300, height: 400 });
    const bytes = await exportPdf(doc(p(text("x"))), { margins: { top: 100, right: 20, bottom: 20, left: 80 } });
    const content = rawObjects(bytes).find((object) => object.stream && latin1(object.stream).includes(" Tj"))!;
    // First baseline: 841.89 − 100 (top margin) − 11.275 (half the leading plus 0.8 of the size).
    expect(latin1(content.stream!)).toMatch(/1 0 0 1 80 730\.615 Tm/);
  });

  it("rejects sizes and margins that leave no room for text", async () => {
    await expect(exportPdf(doc(), { pageSize: { width: 10, height: 400 } })).rejects.toThrow(RangeError);
    await expect(exportPdf(doc(), { pageSize: "A5" as never })).rejects.toThrow(/Unknown page size/);
    await expect(exportPdf(doc(), { margins: 300 })).rejects.toThrow(/less than 72 points/);
    await expect(exportPdf(doc(), { margins: -1 })).rejects.toThrow(RangeError);
    await expect(exportPdf(doc(), { fontSize: 0 })).rejects.toThrow(RangeError);
  });
});

describe("header and footer", () => {
  it("prints page numbers and the page count on every page, outside the structure tree", async () => {
    const blocks = Array.from({ length: 80 }, (_, i) => p(text(`Paragraph ${i + 1}`)));
    const pdf = await readPdf(await exportPdf(doc(...blocks), { header: "Report — draft", footer: "Page {page} of {pages}" }));
    expect(pdf.pageCount).toBe(3);
    pdf.pageTexts.forEach((page, index) => {
      const lines = page.split("\n");
      expect(lines[lines.length - 2]).toBe("Report — draft");
      expect(lines[lines.length - 1]).toBe(`Page ${index + 1} of 3`);
    });
    expect(pdf.structRoles.flat()).not.toContain("Artifact");
    expect(pdf.structRoles[0]!.filter((role) => role === "P")).toHaveLength(pdf.pageTexts[0]!.split("\n").length - 2);
  });

  it("sets a header too wide for the column smaller, so it stays inside the margins", async () => {
    const header = "A very long running header that names the whole report and its many authors at length";
    const bytes = await exportPdf(doc(p(text("x"))), { header, margins: 200 });
    const content = pageContents(bytes)[0]!;
    const [, size, x] = /\/F\d+ ([\d.]+) Tf [\d. ]+ rg 1 0 0 1 ([\d.]+) [\d.]+ Tm <[0-9a-f]+> Tj ET\nEMC$/.exec(content)!;
    expect(Number(size)).toBeLessThan(8.8);
    expect(Number(x)).toBeCloseTo(200, 1);
    expect((await readPdf(bytes)).pageTexts[0]!.split("\n")).toEqual(["x", header]);
  });
});

describe("links", () => {
  it("links to web addresses and to blocks on other pages, and leaves other schemes as plain text", async () => {
    const filler = Array.from({ length: 60 }, (_, i) => p(text(`Filler ${i + 1}`)));
    const bytes = await exportPdf(
      doc(
        p(text("web", link("https://example.com/path?q=1")), text(" mail", link("mailto:someone@example.com"))),
        p(text("jump", link("#target")), text(" missing", link("#nowhere")), text(" script", link("javascript:alert(1)")), text(" relative", link("/docs"))),
        ...filler,
        withId("target", h(2, text("Target"))),
      ),
    );
    const pdf = await readPdf(bytes);
    expect(pdf.links.map(({ page, url, destPage }) => ({ page, url, destPage }))).toEqual([
      { page: 1, url: "https://example.com/path?q=1", destPage: undefined },
      { page: 1, url: "mailto:someone@example.com", destPage: undefined },
      { page: 1, url: undefined, destPage: 2 },
    ]);
    expect(latin1(bytes)).not.toContain("javascript");
    expect(pdf.pageTexts[0]!.split("\n")[1]).toBe("jump missing script relative");
  });

  it("writes a table of contents as links to its headings", async () => {
    const filler = Array.from({ length: 60 }, (_, i) => p(text(`Filler ${i + 1}`)));
    const pdf = await readPdf(await exportPdf(doc({ id: "toc", type: "table_of_contents" }, withId("one", h(1, text("One"))), ...filler, withId("two", h(2, text("Two"))))));
    expect(pdf.links.map(({ destPage }) => destPage)).toEqual([1, 3]);
    expect(pdf.pageTexts[0]!.match(/\b(One|Two)\b/g)).toEqual(["One", "Two", "One"]);
  });

  it("covers a link that wraps onto two lines with one area per line", async () => {
    const words = Array.from({ length: 30 }, (_, i) => `linked${i}`).join(" ");
    const pdf = await readPdf(await exportPdf(doc(p(text(words, link("https://example.com/long"))))));
    expect(pdf.links.length).toBeGreaterThanOrEqual(2);
    expect(new Set(pdf.links.map((l) => l.url))).toEqual(new Set(["https://example.com/long"]));
    const [first, second] = pdf.links;
    expect(second!.rect[1]).toBeLessThan(first!.rect[1]!);
  });
});

describe("metadata and accessibility", () => {
  it("writes title, author, subject, keywords, language and creation date", async () => {
    const bytes = await exportPdf(doc(h(1, text("Ignored when a title is given"))), {
      title: "রিপোর্ট — 报告",
      author: "Ana Ló",
      subject: "Tests",
      keywords: "pdf, molat",
      lang: "bn-BD",
      creationDate: new Date(Date.UTC(2026, 11, 12, 9, 30, 0)),
    });
    const pdf = await readPdf(bytes);
    expect(pdf.info).toMatchObject({ Title: "রিপোর্ট — 报告", Author: "Ana Ló", Subject: "Tests", Keywords: "pdf, molat", Producer: "Molat", CreationDate: "D:20261212093000Z" });
    expect(pdf.lang).toBe("bn-BD");
    const catalog = rawObjects(bytes).find((object) => object.dict.startsWith("<</Type /Catalog"))!.dict;
    expect(catalog).toContain("/MarkInfo <</Marked true>>");
    expect(catalog).toContain("/ViewerPreferences <</DisplayDocTitle true>>");
    expect(catalog).toContain("/PageMode /UseOutlines");
  });

  it("takes the title from the first heading and leaves out dates by default", async () => {
    const bytes = await exportPdf(doc(p(text("intro")), h(2, text("First heading"))));
    const pdf = await readPdf(bytes);
    expect(pdf.info.Title).toBe("First heading");
    expect(pdf.info.CreationDate).toBeUndefined();
  });
});
