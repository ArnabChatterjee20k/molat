import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { decodeCharacterReferences, isSafeHref, isSafeImageUrl, isSafeLinkUrl, isSafeSrc } from "../src/index.ts";

describe("isSafeLinkUrl", () => {
  it.each([
    "https://molat.dev",
    "HTTP://molat.dev",
    "mailto:a@b.c",
    "tel:+15551234",
    "/docs/intro",
    "docs/intro",
    "#heading",
    "?q=1",
    "//molat.dev/x",
    "path/with:colon",
    "",
  ])("accepts %j", (url) => expect(isSafeLinkUrl(url)).toBe(true));

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "\u0000javascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "data:image/png;base64,AAAA",
    "file:///etc/passwd",
    "blob:https://molat.dev/1",
    "ftp://molat.dev",
  ])("refuses %j", (url) => expect(isSafeLinkUrl(url)).toBe(false));
});

describe("isSafeImageUrl", () => {
  it.each([
    "https://molat.dev/a.png",
    "/a.png",
    "blob:https://molat.dev/1",
    "data:image/png;base64,iVBORw0KGgo=",
    "data:image/jpeg;base64,/9j/4AAQ",
    "DATA:IMAGE/WEBP;BASE64,UklGRg==",
  ])("accepts %j", (url) => expect(isSafeImageUrl(url)).toBe(true));

  it.each([
    "javascript:alert(1)",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/svg+xml,<svg onload=alert(1)>",
    "data:text/html;base64,PHNjcmlwdD4=",
    "data:image/png,notbase64",
    "data:image/png;base64,AA AA<script>",
    "file:///a.png",
    "mailto:a@b.c",
  ])("refuses %j", (url) => expect(isSafeImageUrl(url)).toBe(false));
});

describe("agreement with the WHATWG URL parser", () => {
  const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);
  const IMAGE_PROTOCOLS = new Set(["http:", "https:", "blob:", "data:"]);
  const pieces = [
    "javascript", "java", "script", "vbscript", "data", "blob", "file", "http", "https", "mailto", "tel",
    ":", "/", "\\", "%3A", "&#58;", "&colon;", "image/png", ";base64,", "AAAA", "alert(1)", "evil.com",
    "\t", "\n", "\r", " ", "\u0000", "\u0001", "\u001f", "\u007f", "\u00a0", "\u200b", "\ufeff", "\uff1a",
    "ſ", "\u212a", "J", "S", "?", "#", "@",
  ];

  // A small deterministic generator, so a failure names a seed that reproduces it.
  function stringFrom(seed: number): string {
    let state = seed >>> 0 || 1;
    const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    let text = "";
    for (let length = next() % 8; length >= 0; length--) text += pieces[next() % pieces.length];
    return text;
  }

  function protocolOf(url: string): string {
    try {
      return new URL(url, "https://base.example/").protocol;
    } catch {
      return "unparseable";
    }
  }

  it("never accepts a URL the browser would give a scheme outside the allow-list", () => {
    const runs = propertyRuns(100) * 50;
    for (let seed = 1; seed <= runs; seed++) {
      const url = stringFrom(seed);
      const protocol = protocolOf(url);
      if (isSafeLinkUrl(url) && protocol !== "unparseable") {
        expect(LINK_PROTOCOLS.has(protocol), `seed ${seed}: ${JSON.stringify(url)} → ${protocol}`).toBe(true);
      }
      if (isSafeImageUrl(url) && protocol !== "unparseable") {
        expect(IMAGE_PROTOCOLS.has(protocol), `seed ${seed}: ${JSON.stringify(url)} → ${protocol}`).toBe(true);
      }
    }
  });

  it.each(["\u0001javascript:alert(1)", "\u001fjavascript:alert(1)", "\t\njavascript:alert(1)"])(
    "refuses %j, which the browser reads as javascript:",
    (url) => {
      expect(protocolOf(url)).toBe("javascript:");
      expect(isSafeLinkUrl(url)).toBe(false);
      expect(isSafeImageUrl(url)).toBe(false);
    },
  );

  it("refuses DEL inside a scheme, though the browser reads it as relative (stricter is fine)", () => {
    expect(protocolOf("javas\u007fcript:alert(1)")).toBe("https:");
    expect(isSafeLinkUrl("javas\u007fcript:alert(1)")).toBe(false);
  });

  it.each(["\u200bjavascript:alert(1)", "\ufeffjavascript:alert(1)", "javascript\uff1aalert(1)"])(
    "accepts %j, which the browser reads as a relative path",
    (url) => {
      expect(protocolOf(url)).toBe("https:");
      expect(isSafeLinkUrl(url)).toBe(true);
    },
  );
});

describe("isSafeHref and isSafeSrc: a URL that may still hold character references", () => {
  const hiddenSchemes = ["javascript&#58;alert(1)", "&#106;avascript:alert(1)", "&#x6A;avascript:alert(1)", "javascript&colon;alert(1)", "java&Tab;script:alert(1)", "&#0000106avascript:alert(1)"];

  it.each(hiddenSchemes)("refuses %j as a link and as an image", (url) => {
    expect(isSafeLinkUrl(url)).toBe(true); // as written it reads as a relative URL
    expect(isSafeHref(url)).toBe(false);
    expect(isSafeSrc(url)).toBe(false);
  });

  it("refuses an SVG data URL whose colon is a reference", () => {
    expect(isSafeSrc("data&#58;image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(false);
  });

  it.each(["https://molat.dev/a?b=1&amp;c=2", "cat.png", "foo&colon=bar", "https://example.com/&#169;.png"])("keeps %j", (url) => {
    expect(isSafeHref(url)).toBe(true);
    expect(isSafeSrc(url)).toBe(true);
  });
});

describe("decodeCharacterReferences", () => {
  it.each([
    ["javascript&#58;x", "javascript:x"],
    ["&#x6A;s", "js"],
    ["&#0000106;", "j"],
    ["a&colon;b", "a:b"],
    ["foo&colon=bar", "foo&colon=bar"],
    ["a&amp;b&ampc", "a&b&c"],
    ["&#0;&#xD800;&#99999999;", "���"],
  ])("%j decodes to %j", (text, decoded) => {
    expect(decodeCharacterReferences(text)).toBe(decoded);
  });
});
