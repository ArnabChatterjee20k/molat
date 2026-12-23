// Paragraphs of very many short pieces: written and read back in time, whatever their number (#1085).
import { describe, expect, test } from "vitest";
import { defaultSchemaSpec } from "@molat/engine";
import type { Block, Doc, Inline, Mark } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { unwrap, withoutIds } from "./docs.ts";

const lineBreak: Inline = { type: "hard_break" };
const paragraphOf = (length: number, inlineAt: (i: number) => Inline): Doc => ({ blocks: [{ id: "p", type: "paragraph", content: Array.from({ length }, (_, i) => inlineAt(i)) } as Block] });
/** Limits for a reader of trusted text: these documents are far over the ones for a paste. */
const unlimited = { maxLength: 10_000_000, maxWork: Number.POSITIVE_INFINITY };

describe("a paragraph of 150,000 line breaks", () => {
  // A break at the very end would be written another way, so text ends it.
  const doc = paragraphOf(150_001, (i) => (i < 150_000 ? lineBreak : { text: "end" }));

  test.each([
    ["Markdown", toMarkdown, fromMarkdown],
    ["HTML", toHTML, fromHTML],
  ])("is written as %s and read back the same, or refused as too large", (_format, write, read) => {
    const written = write(doc);
    expect(withoutIds(unwrap(read(written, defaultSchemaSpec, unlimited)))).toEqual(withoutIds(doc));
    const refused = read(written, defaultSchemaSpec);
    expect(refused.ok ? "ok" : refused.error.code).toBe("too_large");
  });
});

describe("a paragraph of 30,000 short pieces or 100,000 lines is written as Markdown within the time budget", () => {
  const highlight = (i: number): Mark => ({ type: "highlight", attrs: { color: `c${i}` } });
  const every = (...marks: Mark[]) => (i: number): Inline => (i % 2 ? { text: "a", marks } : { text: "a" });
  test.each<[string, number, (i: number) => Inline]>([
    ["letters and line breaks", 100_000, (i) => (i % 2 ? lineBreak : { text: "a" })],
    ["lines in one run", 1, () => ({ text: "a\n".repeat(100_000) })],
    ["every other letter bold", 30_000, every({ type: "bold" })],
    ["every other letter code", 30_000, every({ type: "code" })],
    ["every other letter a link", 30_000, every({ type: "link", attrs: { href: "a" } })],
    ["bold all through, every other letter italic", 30_000, (i) => ({ text: "a", marks: i % 2 ? [{ type: "bold" }, { type: "italic" }] : [{ type: "bold" }] })],
    ["marks that each start where the last ends", 30_000, (i) => ({ text: "a", marks: [highlight(i)] })],
    ["40 marks at a time, each starting one letter later", 1_500, (i) => ({ text: "a", marks: Array.from({ length: 40 }, (_, k) => highlight(i + k)) })],
  ])("%s", (_name, length, inlineAt) => {
    const doc = paragraphOf(length, inlineAt);
    toMarkdown(doc);
    expect(timeFastest(() => toMarkdown(doc)).ms).toBeLessThan(timeBudgetMs());
  });
});
