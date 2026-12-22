import { defaultSchemaSpec, type Inline } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML } from "../src/index.ts";

const contentOf = (html: string): (readonly Inline[] | undefined)[] => {
  const read = fromHTML(html, defaultSchemaSpec);
  if (!read.ok) throw new Error(read.error.message);
  return read.value.blocks.map((block) => block.content);
};

describe("HTML as Chrome copies part of a line", () => {
  test("keeps the spaces of an element whose style keeps white space, and collapses the others", () => {
    expect(contentOf(`<span style="color: red; white-space: pre-wrap;"> two  spaces </span>`)).toEqual([[{ text: " two  spaces " }]]);
    expect(contentOf(`<span style="white-space: pre-wrap">a <span style="white-space: normal">b  c</span> </span>`)).toEqual([[{ text: "a b c " }]]);
    expect(contentOf(`<span> two  spaces </span>`)).toEqual([[{ text: "two spaces" }]]);
  });

  test("leaves out the line break Chrome adds", () => {
    const added = `<br class="Apple-interchange-newline">`;
    expect(contentOf(`<pre><code>${added}a\nb</code></pre>${added}`)).toEqual([[{ text: "a\nb" }]]);
    expect(contentOf(`<p data-block-id="p">a<br>b</p>${added}`)).toEqual([[{ text: "a" }, { type: "hard_break" }, { text: "b" }]]);
  });
});

test("reads text inside deeply nested elements named like blocks within the time budget", () => {
  for (const name of [`figure data-type="image"`, `div data-type="image" data-attrs='{"src":"https://example.com/a.png"}'`, `div data-type="horizontal_rule"`, `span style="white-space: pre-wrap"`]) {
    const tag = name.split(" ")[0]!;
    const html = `<${name}>`.repeat(150) + "<p>a</p>".repeat(15_000) + `</${tag}>`.repeat(150);
    const { ms, value } = timeFastest(() => fromHTML(html, defaultSchemaSpec));
    expect(value.ok, name).toBe(true);
    expect(ms, name).toBeLessThan(timeBudgetMs());
  }
});
