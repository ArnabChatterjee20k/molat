// Counts the steps of refusing HTML that is too much work, in its own file because the counter has to load the code
// itself (test-support/step-count.ts).
import { expect, test } from "vitest";
import { countSteps, loadCounted } from "../../../test-support/step-count.ts";

const { fromHTML, schema } = await loadCounted(async () => ({ ...(await import("../src/index.ts")), ...(await import("./schema.ts")) }));

test.each([
  ["text", "<p>"],
  ["a list item", "<ul><li>"],
  ["a table cell", "<table><tr><td>"],
])("short runs under many marks in %s are refused before most of them are read", (_, start) => {
  const runs = "<i>x</i>".repeat(20_000);
  const marks = Array.from({ length: 150 }, (_, i) => `<span data-mark="m${i}">`).join("");
  const read = (html: string) => fromHTML(html, schema, { maxWork: 100_000 });
  expect(read(start + runs).ok).toBe(true);
  expect(read(start + marks + runs)).toMatchObject({ ok: false, error: { code: "too_large" } });
  const accepted = countSteps(() => read(start + runs));
  const refused = countSteps(() => read(start + marks + runs));
  expect(refused / accepted).toBeLessThan(1 / 3);
});
