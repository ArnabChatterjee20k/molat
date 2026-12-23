import { expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { leadingPartOf } from "../src/front-matter.ts";

test("front matter ends at --- or ..., with spaces, tabs or a CR after it", () => {
  for (const end of ["---", "...", "--- \t", "---\r"]) expect(leadingPartOf(`---\ntitle: a\n${end}\nBody\n`), end).toBe(`---\ntitle: a\n${end}\n`);
  for (const end of ["----", " ---", "--- a", ""]) expect(leadingPartOf(`---\ntitle: a\n${end}\nBody\n`), end).toBe("");
});

test("a front matter line with 250 KB of spaces reads within budget", () => {
  const text = `---\ntitle:${" ".repeat(250_000)}x\n---\nBody\n`;
  leadingPartOf(text);
  expect(timeFastest(() => leadingPartOf(text)).ms).toBeLessThan(timeBudgetMs());
});
