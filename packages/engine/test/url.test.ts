import { describe, expect, it } from "vitest";
import { isSafeImageUrl, isSafeLinkUrl } from "../src/index.ts";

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
