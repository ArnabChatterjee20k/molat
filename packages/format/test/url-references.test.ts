// Every place a format reader takes a link href or image src checks it with character references
// decoded: the HTML tokenizer decodes attributes and the Markdown parser decodes link destinations before the
// engine's check sees them. Writers keep any reference that is left in a URL literal (`&` is
// escaped), so no later HTML or Markdown consumer can decode it into a scheme.
import { describe, expect, test } from "vitest";
import { isSafeImageUrl, isSafeLinkUrl } from "@molat/engine";
import type { Block, Doc, Inline } from "@molat/engine";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { countingIds, schema } from "./schema.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

/** `javascript:alert(1)` and `file:///etc/passwd` with their schemes spelled through character references. */
const encodedSchemes = [
  "&#106;avascript:alert(1)",
  "&#0000106;avascript:alert(1)",
  "&#x6A;avascript:alert(1)",
  "&#X6a;AvAsCrIpT:alert(1)",
  "&#106avascript:alert(1)",
  "&#x66ile:///etc/passwd",
  "javascript&#58;alert(1)",
  "javascript&#x3A;alert(1)",
  "file&#x3A///etc/passwd",
  "javascript&colon;alert(1)",
  "JaVaScRiPt&colon;alert(1)",
  "java&Tab;script:alert(1)",
  "java&NewLine;script:alert(1)",
  "&#32;javascript:alert(1)",
  "file&colon;&sol;&sol;&sol;etc/passwd",
  "file&#58;///etc/passwd",
  "&#x66;ile:///etc/passwd",
  "&#102ile:///etc/passwd",
  "fi&#x6C;e&colon;&#47;&#x2F;/etc&period;d&plus;",
];

/** Character references as a browser decodes them in an attribute, numeric ones without a `;` included. */
function decodeLikeBrowser(text: string): string {
  const named = new Map([["colon", ":"], ["sol", "/"], ["tab", "\t"], ["newline", "\n"], ["plus", "+"], ["period", "."], ["amp", "&"]]);
  return text.replace(/&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));?/g, (whole, hex?: string, decimal?: string, name?: string) => {
    if (name) return named.get(name.toLowerCase()) ?? whole;
    const code = parseInt(hex ?? decimal!, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "�";
  });
}

/** Every href and src in the document, with the check each must pass. */
function urlsOf(blocks: readonly Block[]): { url: string; isSafe: (url: string) => boolean }[] {
  const found: { url: string; isSafe: (url: string) => boolean }[] = [];
  const visitAttrs = (attrs: Readonly<Record<string, unknown>> | undefined): void => {
    if (typeof attrs?.href === "string") found.push({ url: attrs.href, isSafe: isSafeLinkUrl });
    if (typeof attrs?.url === "string") found.push({ url: attrs.url, isSafe: isSafeLinkUrl });
    if (typeof attrs?.src === "string") found.push({ url: attrs.src, isSafe: isSafeImageUrl });
  };
  const visit = (block: Block): void => {
    visitAttrs(block.attrs);
    block.children?.forEach(visit);
    block.content?.forEach((inline: Inline) => {
      if (!("text" in inline)) visitAttrs(inline.attrs);
      inline.marks?.forEach((m) => visitAttrs(m.attrs));
    });
  };
  blocks.forEach(visit);
  return found;
}

function expectOnlySafeUrls(doc: Doc): void {
  for (const { url, isSafe } of urlsOf(doc.blocks)) {
    expect.soft(isSafe(url), url).toBe(true);
    expect.soft(isSafe(decodeLikeBrowser(url)), `${url} decoded`).toBe(true);
  }
}

const readMarkdown = (text: string): Doc => {
  const result = fromMarkdown(text, schema, { createId: countingIds(), maxWork: Number.POSITIVE_INFINITY });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const readHTML = (text: string): Doc => {
  const result = fromHTML(text, schema, { createId: countingIds() });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const attr = (value: string): string => value.replace(/"/g, "&quot;");
const json = (value: string): string => JSON.stringify(value).slice(1, -1).replace(/'/g, "&#39;");

/** Each reader sink, as a document that puts `url` there. */
const markdownSinks: [string, (url: string) => string][] = [
  ["inline link", (url) => `[x](${url})\n`],
  ["inline link in <>", (url) => `[x](<${url}>)\n`],
  ["inline image", (url) => `![i](${url})\n`],
  ["reference link", (url) => `[x][r]\n\n[r]: ${url}\n`],
  ["reference image", (url) => `![i][r]\n\n[r]: ${url}\n`],
  ["inline <a>", (url) => `<a href="${attr(url)}">x</a> y\n`],
  ["inline <img>", (url) => `x <img src="${attr(url)}">\n`],
  ["data-mark link", (url) => `<span data-mark="link" data-attrs='{"href":"${json(url)}"}'>x</span> y\n`],
  ["block comment embed", (url) => `<!-- block:embed {"url":"${JSON.stringify(url).slice(1, -1)}"} /-->\n`],
  ["block comment image", (url) => `<!-- block:image {"src":"${JSON.stringify(url).slice(1, -1)}"} /-->\n`],
];
const htmlSinks: [string, (url: string) => string][] = [
  ["<a href>", (url) => `<p><a href="${attr(url)}">x</a></p>`],
  ["<a href> unquoted", (url) => `<p><a href=${url.replace(/[\s>"'=<`]/g, "")}>x</a></p>`],
  ["<img src>", (url) => `<p><img src="${attr(url)}"></p>`],
  ["block <img src>", (url) => `<img src="${attr(url)}">`],
  ["data-mark link", (url) => `<p><span data-mark="link" data-attrs='{"href":"${json(url)}"}'>x</span></p>`],
  ["data-attrs embed", (url) => `<div data-type="embed" data-attrs='{"url":"${json(url)}"}'></div>`],
];

describe("readers check hrefs and srcs with character references decoded", () => {
  describe.each(markdownSinks)("Markdown %s", (_, write) => {
    test.each(encodedSchemes)("%s", (url) => {
      expectOnlySafeUrls(readMarkdown(write(url)));
    });
  });
  describe.each(htmlSinks)("HTML %s", (_, write) => {
    test.each(encodedSchemes)("%s", (url) => {
      expectOnlySafeUrls(readHTML(write(url)));
    });
  });
});

describe("writers drop a URL whose decoded form is unsafe", () => {
  // A document can arrive as JSON (an agent, operations, sync) with references still in its URLs.
  const withReferences = (url: string): Doc => ({
    blocks: [
      { id: "a", type: "paragraph", content: [{ text: "x", marks: [{ type: "link", attrs: { href: url } }] }] },
      { id: "b", type: "image", attrs: { src: url } },
      { id: "c", type: "embed", attrs: { url } },
    ],
  });
  test.each(encodedSchemes)("%s", (url) => {
    const doc = withReferences(url);
    expect(urlsOf(readHTML(toHTML(doc)).blocks)).toEqual([]);
    for (const ids of [true, false]) expect(urlsOf(readMarkdown(toMarkdown(doc, { ids })).blocks)).toEqual([]);
  });
});

describe("safe links and images still read", () => {
  const safe = ["https://molat.dev/a?b=1&c=2", "mailto:ann@molat.dev", "/docs/a", "#top", "../up", "page&#46;html", "data:image/png;base64,iVBORw0KGgo="];
  // `mailto:` is a link scheme only and `data:` an image scheme only, so the other side gets a path.
  const linkOf = (url: string): string => (url.startsWith("data:") ? "/x" : url);
  const imageOf = (url: string): string => (url.startsWith("mailto:") ? "/i.png" : url);
  test.each(safe)("Markdown %s", (url) => {
    const links = urlsOf(readMarkdown(`[x](${linkOf(url)}) ![i](${imageOf(url)})\n`).blocks);
    expect(links.map((found) => found.url)).toEqual([decodeLikeBrowser(linkOf(url)), decodeLikeBrowser(imageOf(url))]);
  });
  test.each(safe)("HTML %s", (url) => {
    const links = urlsOf(readHTML(`<p><a href="${linkOf(url)}">x</a> <img src="${imageOf(url)}"></p>`).blocks);
    expect(links.map((found) => found.url)).toEqual([decodeLikeBrowser(linkOf(url)), decodeLikeBrowser(imageOf(url))]);
  });
});

describe("named references need a `;`, except the legacy `&amp`", () => {
  // Browsers decode a named reference without `;` only for legacy names such as `amp`, so these are
  // relative URLs, not schemes.
  const relative = ["foo&colon=bar", "a&numbers", "x&colonel/y", "p&solx", "q&tab=1"];
  test.each(relative)("Markdown %s stays a link and an image", (url) => {
    const links = urlsOf(readMarkdown(`[x](${url}) ![i](${url})\n`).blocks);
    expect(links.map((found) => found.url)).toEqual([url, url]);
  });
  test.each(relative)("JSON %s survives the writers", (url) => {
    const doc: Doc = { blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", marks: [{ type: "link", attrs: { href: url } }] }] }] };
    expect(urlsOf(readHTML(toHTML(doc)).blocks).map((found) => found.url)).toEqual([url]);
  });
});

describe("worst-case character references", () => {
  // The Markdown parser itself takes about 1.5 µs per byte on `&`-dense text (as on main, before
  // these checks), so Markdown cases use 30 KB to leave the budget for the checks; the others use
  // 240 KB. Each shape either never matches the decoder (`&#`) or matches it at every step.
  const shapes: [string, (bytes: number) => string][] = [
    ["`&#`", (bytes) => "&#".repeat(bytes / 2)],
    ["`&#1`", (bytes) => "&#1".repeat(bytes / 3)],
    ["`&#` and zeros", (bytes) => `&#${"0".repeat(bytes)}106;`],
    ["`&colon;`", (bytes) => "&colon;".repeat(Math.floor(bytes / 7))],
    ["`&amp`", (bytes) => "&amp".repeat(bytes / 4)],
  ];
  const markdown = 30_000;
  const other = 240_000;
  const sinks: [string, (shape: (bytes: number) => string) => () => unknown][] = [
    ["Markdown link", (shape) => { const url = shape(markdown); return () => readMarkdown(`[x](${url})\n`); }],
    ["Markdown block comment", (shape) => { const url = shape(markdown); return () => readMarkdown(`<!-- block:image {"src":"${url}"} /-->\n`); }],
    ["HTML href", (shape) => { const url = shape(other); return () => readHTML(`<p><a href="${url}">x</a></p>`); }],
    ["HTML src", (shape) => { const url = shape(other); return () => readHTML(`<img src="${url}#x;&#1;&colon">`); }],
    ["toHTML", (shape) => { const url = shape(other); return () => toHTML({ blocks: [{ id: "b", type: "image", attrs: { src: url } }] }); }],
  ];
  describe.each(sinks)("%s", (_, sink) => {
    test.each(shapes)("%s runs within budget", (_, shape) => {
      const read = sink(shape);
      read();
      expect(timeFastest(read).ms).toBeLessThan(timeBudgetMs());
    });
  });
});
