// Counts the steps of laying out many empty blocks, in its own file because the counter has to load
// the exporter itself (test-support/step-count.ts). Comparing two times failed at random: the small
// document takes about 5 ms, so one pause during the large one was enough.
// untrusted.test.ts holds the time of a larger one against the budget.
import { describe, expect, it } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowthAsync } from "../../../test-support/step-count.ts";
import { doc, p } from "./kit.ts";

const { exportPdf } = await loadCounted(() => import("../src/index.ts"));

const emptyBlocks = (count: number) => doc(...Array.from({ length: count }, () => p()));

describe("a document of empty blocks", () => {
  it("is laid out in steps that grow linearly with the blocks", async () => {
    const [small, large] = [emptyBlocks(1_000), emptyBlocks(8_000)];
    const growth = await measureGrowthAsync(() => exportPdf(small), () => exportPdf(large));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});
