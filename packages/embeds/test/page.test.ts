import { describe, expect, it } from "vitest";
import { widgetDocument, x } from "../src/index.ts";
import { readPageMeta, readPostMarkup } from "../src/server/page.ts";
import fc from "fast-check";
import { htmlTokens, textOfHtml } from "../src/text.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

const MB = 1_000_000;
const base = new URL("https://example.com/a");

/** Runs `run` once to warm up, then again, and returns how long the second run took, in ms. */
function timed(run: () => unknown): number {
  run();
  const started = performance.now();
  run();
  return performance.now() - started;
}

// Inputs that repeat an opening without its close. A rescan from every start makes these quadratic.
const hostile: ReadonlyArray<readonly [string, string]> = [
  ["comment openings", "<!--".repeat(MB / 4)],
  ["meta openings", "<meta ".repeat(MB / 6)],
  ["an unterminated meta attribute", `<meta content="${"x".repeat(MB)}`],
  ["title openings", "<title>".repeat(MB / 7)],
  ["link openings", "<link rel=alternate ".repeat(MB / 20)],
  ["bare angle brackets", "<".repeat(MB)],
  ["script openings", "<script>".repeat(MB / 8)],
  ["paragraph openings", "<p>".repeat(MB / 3)],
  ["anchor openings", "<a href=x>".repeat(MB / 10)],
];

describe("HTML reading stays within the time budget on 1 MB of unclosed openings", () => {
  it.each(hostile)("readPageMeta: %s", (_name, html) => {
    expect(timed(() => readPageMeta(html, base))).toBeLessThan(timeBudgetMs());
  });

  it.each(hostile)("textOfHtml: %s", (_name, html) => {
    expect(timed(() => textOfHtml(html))).toBeLessThan(timeBudgetMs());
  });

  it.each(hostile)("readPostMarkup: %s", (_name, html) => {
    expect(timed(() => readPostMarkup(html))).toBeLessThan(timeBudgetMs());
  });

  it.each(hostile)("widgetDocument: %s", (_name, html) => {
    expect(timed(() => widgetDocument(html, x))).toBeLessThan(timeBudgetMs());
  });
});

describe("readPageMeta", () => {
  it("reads OpenGraph, Twitter Card, title and oEmbed discovery from the head", () => {
    const meta = readPageMeta(
      `<!doctype html><html><head>
        <!-- <meta property="og:title" content="commented out"> -->
        <TITLE>Fallback &amp; title</TITLE>
        <meta property="og:title" content="Real &quot;title&quot;">
        <meta name=description content='Has > inside'>
        <meta property="og:image" content="/img.png">
        <meta name="twitter:card" content="summary">
        <link rel="alternate" type="application/json+oembed" href="/oembed?u=1&amp;f=json">
      </head><body><meta property="og:site_name" content="in the body"></body></html>`,
      base,
    );
    expect(meta).toEqual({
      title: 'Real "title"',
      description: "Has > inside",
      image: "https://example.com/img.png",
      cardType: "summary",
      oembed: "https://example.com/oembed?u=1&f=json",
    });
  });

  it("falls back to <title> and stops at <body>", () => {
    expect(readPageMeta("<head><title>Only <b>title</title></head><body><title>no</title>", base)).toEqual({ title: "Only <b>title" });
    expect(readPageMeta('<meta property="og:title" content="no head tags">', base)).toEqual({ title: "no head tags" });
  });

  it("ignores everything after an unclosed comment or tag", () => {
    expect(readPageMeta('<meta property="og:title" content="kept"><!-- <meta property="og:description" content="hidden">', base)).toEqual({ title: "kept" });
    expect(readPageMeta('<meta property="og:title" content="kept"><meta property="og:description" content="open', base)).toEqual({ title: "kept" });
  });

  it("reads only the first 256 KB", () => {
    const late = `${" ".repeat(300_000)}<meta property="og:title" content="late">`;
    expect(readPageMeta(late, base)).toEqual({});
  });
});

describe("textOfHtml", () => {
  it("keeps text, drops tags, scripts and styles, decodes entities", () => {
    expect(textOfHtml('<p>Hello <a href="x">#world</a> &amp; <b>friends</b><script>alert("<p>")</script><style>p{}</style><br>bye</p>')).toBe("Hello #world & friends bye");
  });

  it("treats a lone < as text and stops at an unclosed tag", () => {
    expect(textOfHtml("1 < 2 and <b>bold</b> <i class='x")).toBe("1 < 2 and bold");
  });
});

describe("readPostMarkup", () => {
  it("reads the post text and the date from the last link", () => {
    expect(readPostMarkup('<blockquote><p lang="en">Hello <a href="/x">#world</a> &amp; friends</p>&mdash; Poster <a href="/p/1">May 5, 2014</a></blockquote><script async src="w.js"></script>')).toEqual({
      description: "Hello #world & friends",
      published: "May 5, 2014",
    });
  });

  it("returns nothing it can't find", () => {
    expect(readPostMarkup("<blockquote>no paragraph <a>no date</a></blockquote>")).toEqual({});
  });
});

describe("widgetDocument", () => {
  it("drops meta and base tags but keeps scripts and text as written", () => {
    const html = widgetDocument('<blockquote>Hi &amp; bye</blockquote><META http-equiv="refresh" content="0;url=https://elsewhere.test"><base href="https://elsewhere.test/"><script>var a = "<meta>";</script>', x)!;
    expect(html).toContain("<blockquote>Hi &amp; bye</blockquote>");
    expect(html).toContain('<script>var a = "<meta>";</script>');
    expect(html).not.toContain("elsewhere.test");
  });
});

// "İ" (U+0130) lowercases to two UTF-16 units, so any index found in a lowercased copy is off by one in the original.
describe("text whose lowercase form is longer does not shift what is read after it", () => {
  const dotted = "İ";

  it("reads meta tags after it", () => {
    expect(readPageMeta(`<head><title>${dotted}stanbul</title><meta property="og:title" content="Istanbul"><meta property="og:description" content="Guide"></head>`, base)).toEqual({
      title: "Istanbul",
      description: "Guide",
    });
  });

  it("reads attributes that contain it, and tags after them", () => {
    expect(readPageMeta(`<meta property="og:title" content="${dotted.repeat(3)}zmir"><meta property="og:image" content="/i.png">`, base)).toEqual({
      title: `${dotted.repeat(3)}zmir`,
      image: "https://example.com/i.png",
    });
  });

  it("reads a post whose paragraph contains it", () => {
    expect(readPostMarkup(`<blockquote><p lang="tr">${dotted}yi günler <a href="/t">#test</a></p>&mdash; Poster <a href="/p/1">May 5, 2014</a></blockquote>`)).toEqual({
      description: `${dotted}yi günler #test`,
      published: "May 5, 2014",
    });
  });

  it("never reads script text when it comes before a script", () => {
    expect(textOfHtml(`${dotted.repeat(3)}<script>secret()</script>visible`)).toBe(`${dotted.repeat(3)} visible`);
  });

  it("still drops meta tags from widget markup after it", () => {
    const html = widgetDocument(`<p>${dotted}</p><meta http-equiv="refresh" content="0;url=https://elsewhere.test">`, x)!;
    expect(html).not.toContain("elsewhere.test");
  });

  it("reads the same tags after any non-ASCII text as without it", () => {
    const nonAscii = fc
      .array(
        fc.oneof(
          fc.constantFrom("İ", "ẞ", "Ω", "K", "ﬃ", "ŉ", "ΐ"),
          fc.integer({ min: 0x80, max: 0x10ffff }).filter((code) => code < 0xd800 || code > 0xdfff).map((code) => String.fromCodePoint(code)),
        ),
        { minLength: 1, maxLength: 20 },
      )
      .map((parts) => parts.join(""));
    const rest = '<head><meta property="og:title" content="T"><script>secret()</script><STYLE>p{}</STYLE><title>x</title></head><p>visible</p>';
    const tokensOf = (html: string, shift: number) => [...htmlTokens(html)].map((token) => ({ ...token, start: token.start - shift, end: token.end - shift }));
    fc.assert(
      fc.property(nonAscii, (prefix) => {
        const [first, ...after] = tokensOf(prefix + rest, prefix.length);
        expect(first).toEqual({ kind: "text", text: prefix, start: -prefix.length, end: 0 });
        expect(after).toEqual(tokensOf(rest, 0));
        expect(readPageMeta(prefix + rest, base)).toEqual(readPageMeta(rest, base));
        expect(textOfHtml(prefix + rest)).not.toContain("secret");
      }),
      { numRuns: propertyRuns() },
    );
  });
});
