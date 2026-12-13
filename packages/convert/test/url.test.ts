import { describe, expect, it } from "vitest";
import { isExportableHref, isExportableImageSrc } from "../src/url.ts";
import { isSafeHref, isSafeSrc } from "@molat/engine";

describe("isExportableHref and isExportableImageSrc", () => {
  it("decode the named references that can spell a scheme", () => {
    expect(isExportableHref("a&plus;b:x")).toBe(false);
    expect(isExportableHref("a&period;b:x")).toBe(false);
    expect(isExportableImageSrc("a&PLUS;b:x")).toBe(false);
    expect(isExportableImageSrc("a&period;b:x")).toBe(false);
  });

  it("keep ordinary targets", () => {
    expect(isExportableHref("https://example.com/a+b.c")).toBe(true);
    expect(isExportableHref("mailto:a@example.com")).toBe(true);
    expect(isExportableHref("#section")).toBe(true);
    expect(isExportableImageSrc("https://example.com/a.png")).toBe(true);
  });
});

describe("the same character references as every other package", () => {
  // Readers, writers and renderers in @molat/format and @molat/view take the engine's isSafeHref /
  // isSafeSrc, so a document's links are kept or dropped alike whichever way it is exported.
  const urls = [
    "foo&colon=bar", // `&colon` needs its `;`, as in a browser: a relative URL
    "javascript&#58;alert(1)",
    "&#106;avascript:alert(1)",
    "javascript&colon;alert(1)",
    "a&plus;b:x",
    "https://example.com/?a=1&amp;b=2",
    "https://example.com/&#169;.png",
    "data&#58;image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data&#58;image/png;base64,AAAA",
  ];

  it.each(urls)("%j", (url) => {
    expect(isExportableHref(url)).toBe(isSafeHref(url));
    expect(isExportableImageSrc(url)).toBe(isSafeSrc(url));
  });

  it.each(["//host/share", "\\\\host\\share", "&sol;&sol;host/share", "&#47;/host/share", "&bsol;&bsol;host&bsol;share"])("refuses the network path %j, as the engine's check does (#239)", (url) => {
    expect(isSafeHref(url)).toBe(false);
    expect(isSafeSrc(url)).toBe(false);
    expect(isExportableHref(url)).toBe(false);
    expect(isExportableImageSrc(url)).toBe(false);
  });
});
