import { describe, expect, it } from "vitest";
import { isExportableHref, isExportableImageSrc } from "../src/url.ts";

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
