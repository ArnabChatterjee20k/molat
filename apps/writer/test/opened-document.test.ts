import { defaultSchema } from "@molat/engine";
import { expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { readOpenedDocument } from "../src/opened-document.ts";

const read = (text: string) => readOpenedDocument(text, defaultSchema.spec);

test("a Markdown file becomes blocks, and a file with no text or that is not text is refused", () => {
  const opened = read("\uFEFF# Plan\r\n\r\n- One\r\n- Two\r\n");
  expect(opened.ok && opened.value.map((block) => block.type)).toEqual(["heading", "bullet_list"]);
  for (const [source, code] of [["  \n", "empty"], ["%PDF\u0000\u0001", "not_text"]] as const) {
    const refused = read(source);
    expect(!refused.ok && refused.error.code).toBe(code);
  }
});

test("hostile files are read or refused within the time budget", () => {
  for (const hostile of ["<!--".repeat(60_000), "*".repeat(250_000), "[".repeat(250_000), "> ".repeat(100_000) + "x", "| ".repeat(120_000), "x\n\n".repeat(300_000)]) {
    read(hostile);
    expect(timeFastest(() => read(hostile)).ms).toBeLessThan(timeBudgetMs());
  }
});
