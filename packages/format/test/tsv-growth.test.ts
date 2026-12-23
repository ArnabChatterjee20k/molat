// Reading many small tables takes work in proportion to their number, counted in steps (test-support/step-count.ts).
import { expect, test } from "vitest";
import { defaultSchemaSpec } from "@molat/engine";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { fromTSV } = await loadCounted(() => import("../src/index.ts"));

test("tables of two rows, as many as one read takes", () => {
  const read = (tables: number) => () => {
    const result = fromTSV("a\tb\na\tb\n\n".repeat(tables), defaultSchemaSpec);
    if (!result.ok) throw new Error(result.error.message);
  };
  const growth = measureGrowth(read(825), read(6_600));
  expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
});
