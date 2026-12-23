// Flat documents with more blocks than one call takes arguments (#624), and more review spans than stand-ins (#531).
import { describe, expect, test } from "vitest";
import { defaultSchemaSpec as schema } from "@molat/engine";
import { createMarkdownStreamReader, fromHTML, fromMarkdown, toMarkdown } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { unwrap } from "./docs.ts";

const count = 150_000;
const noLimit = { maxLength: 1e8, maxWork: Number.POSITIVE_INFINITY };

describe(`${count} blocks side by side`, () => {
  test("Markdown paragraphs read and are written", () => {
    const doc = unwrap(fromMarkdown("a\n\n".repeat(count), schema, noLimit));
    expect(doc.blocks).toHaveLength(count);
    expect(toMarkdown(doc)).toBe(`${"a\n\n".repeat(count - 1)}a\n`);
  });

  test("Markdown list items read, also when the list is inside another", () => {
    for (const [text, isInner] of [["- a\n".repeat(count), false], [`- a\n${"  - b\n".repeat(count)}`, true]] as const) {
      const [list] = unwrap(fromMarkdown(text, schema, noLimit)).blocks;
      expect((isInner ? list!.children![0]!.children![1]! : list!).children).toHaveLength(count);
    }
  });

  test.each([
    ["paragraphs", "<p>a</p>".repeat(count)],
    ["paragraphs after one, in an element", `<p>a</p><div>${"<p>a</p>".repeat(count - 1)}</div>`],
    ["blocks that nothing may hold, taken apart", `<p>a</p><section>${"<p>a</p>".repeat(count - 1)}</section>`],
  ])("HTML %s read", (_name, html) => {
    expect(unwrap(fromHTML(html, schema, noLimit)).blocks).toHaveLength(count);
  });

  test("a streamed list reads", () => {
    const reader = createMarkdownStreamReader(schema, { maxPendingLength: 1e8, maxBlocks: 1e8 });
    expect(reader.push("- a\n".repeat(count)).ok).toBe(true);
    const end = reader.finish();
    expect(end.ok && end.value[0]!.children).toHaveLength(count);
  });
});

test("review spans past the stand-ins there are stay in the text as written, within the time budget", () => {
  const span = "{++a++}{>>s:s1 a:user:a<<}";
  // Every character a stand-in could use but four: two spans' worth. The rest would be unclosed comments to a reader that lost track.
  const taken: string[] = [];
  for (let code = 0xf0004; code <= 0x10fffd; code++) if ((code & 0xfffe) !== 0xfffe) taken.push(String.fromCodePoint(code));
  const text = `${span}<!-- *a `.repeat(4_000).trimEnd();
  const read = () => unwrap(fromMarkdown(`${taken.join("")}\n\n${text}`, schema, { ...noLimit, keepReviewMarks: true }));
  read();
  const { ms, value } = timeFastest(read);
  expect(ms).toBeLessThan(timeBudgetMs());
  const content = value.blocks[1]!.content!;
  expect(content.filter((inline) => inline.marks?.some((mark) => mark.type === "insertion"))).toHaveLength(2);
  expect(content.map((inline) => ("text" in inline ? inline.text : "")).join("")).toBe(text.replace(span, "a").replace(span, "a"));
});
