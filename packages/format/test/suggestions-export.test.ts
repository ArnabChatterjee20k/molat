// Pending suggestions of every kind in Markdown and HTML (#541): "original" is the document before them, "accepted" the one after.
import { expect, describe, test } from "vitest";
import type { Doc } from "@molat/engine";
import { plainDoc, suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { toHTML, toMarkdown } from "../src/index.ts";

const withoutIds = (html: string): string => html.replace(/ data-block-id="[^"]*"| data-attrs='[^']*'/g, "");
const inHTML = (doc: Doc, suggestions?: "original" | "accepted"): string => withoutIds(toHTML(doc, suggestions ? { suggestions } : {}));

describe.each(suggestedEdits)("%s", (_name, suggested, direct) => {
  test("is left out by default", () => {
    expect(suggested).not.toEqual(plainDoc);
    expect(toMarkdown(suggested)).toBe(toMarkdown(plainDoc));
    // Every block keeps its id, too.
    expect(toMarkdown(suggested, { ids: true, suggestions: "original" })).toBe(toMarkdown(plainDoc, { ids: true }));
    expect(toHTML(suggested)).toBe(toHTML(plainDoc));
  });

  test("is made with \"accepted\"", () => {
    expect(toMarkdown(suggested, { suggestions: "accepted" })).toBe(toMarkdown(direct));
    expect(inHTML(suggested, "accepted")).toBe(inHTML(direct));
  });
});

test("markup in HTML keeps both texts", () => {
  const [, suggested] = suggestedEdits.find(([name]) => name === "new and removed text")!;
  const html = toHTML(suggested, { suggestions: "markup" });
  expect(html).toContain(">new </ins>");
  expect(html).toContain(">Text </del>");
});
