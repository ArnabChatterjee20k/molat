// Counts the steps of writing links on many pages, in its own file because the counter has to load
// the exporter itself (test-support/step-count.ts). Every page looked through the links of all pages,
// so 80,000 links on 4,000 slides took over five seconds (#1074).
import { expect, it } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowthAsync } from "../../../test-support/step-count.ts";
import { doc, h, link, p, text } from "./kit.ts";

const { exportSlidesPdf } = await loadCounted(() => import("../src/index.ts"));

const linkedSlides = (count: number) =>
  doc(...Array.from({ length: count }, (_, i) => [h(1, text(`Slide ${i}`)), p(...Array.from({ length: 10 }, (_, j) => text("a ", link(`https://example.com/${j}`))))]).flat());

it("writes links in steps that grow linearly with the pages", async () => {
  const [small, large] = [linkedSlides(200), linkedSlides(1_600)];
  const growth = await measureGrowthAsync(() => exportSlidesPdf(small), () => exportSlidesPdf(large));
  expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
});
