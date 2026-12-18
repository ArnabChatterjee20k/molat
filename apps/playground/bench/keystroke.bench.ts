// Keystroke latency on a 200,000-word document (#50, #181).
//
// For typing a character, Enter, Backspace and Backspace at the start of a block (joining), each in the
// middle and near the end of the document, this measures the JavaScript time from the input event to the
// end of the render, then prints p50/p95 and the document's first-render time. The page that carries the
// timing hooks is src/bench.ts. Results go to bench-results/ and to the GitHub job summary.
//
// The target (the plan's) is under 8 ms at p95. The test fails only above a generous ceiling, so runner noise
// doesn't flake CI: 3x the target by default, MOLAT_BENCH_CEILING_MS to change it.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";

const TARGET_MS = 8;
const CEILING_MS = Number(process.env.MOLAT_BENCH_CEILING_MS ?? TARGET_MS * 3);
const WORDS = 200_000;
const WARM_UP = 5;
const MOUNT_RUNS = 3;
// First render of a document of one-word paragraphs (#181). Before #515 drew only the blocks near the viewport first,
// CI measured create editor + mount view at about 0.8 s and first paint at about 1.7 s after navigation start.
// The first-paint target is now under 1 s (#515); the ceilings leave room for runner noise.
const MANY_BLOCKS = 100_000;
const FIRST_RENDER_CEILING_MS = Number(process.env.MOLAT_BENCH_FIRST_RENDER_CEILING_MS ?? 1600);
const FIRST_PAINT_CEILING_MS = Number(process.env.MOLAT_BENCH_FIRST_PAINT_CEILING_MS ?? 1000);
const firstRenders: { inputMode: string; blocks: number; domElements: number; mounts: Mount[] }[] = [];

interface Mount {
  readonly buildDoc: number;
  readonly createEditor: number;
  readonly mountView: number;
  readonly paintedAt: number;
  readonly blocksDrawnAtPaint: number;
}
interface Scenario {
  readonly name: string;
  readonly position: "middle" | "end";
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly count: number;
}
interface ModeResult {
  readonly inputMode: string;
  readonly words: number;
  readonly blocks: number;
  readonly domElements: number;
  readonly mounts: readonly Mount[];
  readonly scenarios: Scenario[];
}

const results: ModeResult[] = [];

/** Nearest-rank percentile of a sorted list. */
function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}
const round = (n: number): number => Math.round(n * 100) / 100;

async function takeSamples(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const taken = window.bench.samples.slice();
    window.bench.clearSamples();
    return taken;
  });
}

async function nextFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function open(page: Page, inputMode: string): Promise<void> {
  await page.goto(`/bench.html?input=${inputMode}&words=${WORDS}`);
  await page.waitForFunction(() => !!window.bench && window.bench.mount.paintedAt > 0, undefined, { timeout: 120_000 });
}

for (const inputMode of ["editcontext", "contenteditable"] as const) {
  test(`keystroke latency on ${WORDS} words (${inputMode})`, async ({ page }) => {
    const mounts: Mount[] = [];
    for (let run = 0; run < MOUNT_RUNS; run++) {
      await open(page, inputMode);
      mounts.push(await page.evaluate(() => ({ ...window.bench.mount })));
    }
    const facts = await page.evaluate(() => ({
      mode: window.bench.view.inputMode,
      words: window.bench.wordCount,
      blocks: window.bench.blockCount,
      domElements: document.getElementById("editor")!.getElementsByTagName("*").length,
    }));
    expect(facts.mode).toBe(inputMode);
    expect(facts.words).toBeGreaterThanOrEqual(WORDS);
    const result: ModeResult = { inputMode, words: facts.words, blocks: facts.blocks, domElements: facts.domElements, mounts, scenarios: [] };
    results.push(result);

    for (const position of ["middle", "end"] as const) {
      const blockId = await page.evaluate((where) => (where === "middle" ? window.bench.middleParagraphId : window.bench.endParagraphId), position);
      await page.evaluate((id) => window.bench.placeCaret(id), blockId);
      const steps: { name: string; key: string; presses: number }[] = [
        { name: "type a character", key: "a", presses: 100 },
        { name: "Backspace", key: "Backspace", presses: 100 },
        { name: "Enter", key: "Enter", presses: 50 },
        // The caret is at the start of the last block Enter made, so this joins it to the empty one before it.
        { name: "Backspace at block start", key: "Backspace", presses: 50 },
      ];
      for (const step of steps) {
        const presses = step.presses + WARM_UP;
        for (let i = 0; i < presses; i++) {
          // People type a key every 50 ms or more, so the browser has drawn the last edit before the next. Without
          // this wait, keys sent back to back would make each one pay for the layout work the one before left.
          await nextFrame(page);
          await page.keyboard.press(step.key);
        }
        const taken = await takeSamples(page);
        // A key that makes no sample means the timing hooks or the edit didn't run, and the numbers would mean nothing.
        expect(taken.length, `${step.name} (${position}) made one sample per key`).toBe(presses);
        const sorted = taken.slice(WARM_UP).sort((a, b) => a - b);
        result.scenarios.push({
          name: step.name,
          position,
          p50: round(percentile(sorted, 50)),
          p95: round(percentile(sorted, 95)),
          max: round(sorted[sorted.length - 1]!),
          count: sorted.length,
        });
      }
    }

    for (const scenario of result.scenarios) {
      expect(scenario.p95, `${scenario.name} (${scenario.position}, ${inputMode}) p95 ms, ceiling ${CEILING_MS}`).toBeLessThan(CEILING_MS);
    }
  });
}

for (const inputMode of ["editcontext", "contenteditable"] as const) {
  test(`first render of ${MANY_BLOCKS} blocks (${inputMode})`, async ({ page }) => {
    const mounts: Mount[] = [];
    for (let run = 0; run < MOUNT_RUNS; run++) {
      await page.goto(`/bench.html?input=${inputMode}&blocks=${MANY_BLOCKS}`);
      await page.waitForFunction(() => !!window.bench && window.bench.mount.paintedAt > 0, undefined, { timeout: 120_000 });
      mounts.push(await page.evaluate(() => ({ ...window.bench.mount })));
    }
    const facts = await page.evaluate(() => ({
      mode: window.bench.view.inputMode,
      blocks: window.bench.blockCount,
      domElements: document.getElementById("editor")!.getElementsByTagName("*").length,
    }));
    expect(facts.mode).toBe(inputMode);
    expect(facts.blocks).toBe(MANY_BLOCKS);
    firstRenders.push({ inputMode, blocks: facts.blocks, domElements: facts.domElements, mounts });
    const worst = Math.max(...mounts.map((m) => m.createEditor + m.mountView));
    expect(worst, `create editor + mount view ms for ${MANY_BLOCKS} blocks (${inputMode}), ceiling ${FIRST_RENDER_CEILING_MS}`).toBeLessThan(FIRST_RENDER_CEILING_MS);
    const slowestPaint = Math.max(...mounts.map((m) => m.paintedAt));
    expect(slowestPaint, `first paint ms for ${MANY_BLOCKS} blocks (${inputMode}), ceiling ${FIRST_PAINT_CEILING_MS}`).toBeLessThan(FIRST_PAINT_CEILING_MS);
  });
}

test.afterAll(() => {
  mkdirSync("bench-results", { recursive: true });
  writeFileSync("bench-results/keystroke.json", JSON.stringify({ targetMs: TARGET_MS, ceilingMs: CEILING_MS, firstRenderCeilingMs: FIRST_RENDER_CEILING_MS, firstPaintCeilingMs: FIRST_PAINT_CEILING_MS, results, firstRenders }, null, 2));
  const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
  const lines = [`## Keystroke benchmark (${WORDS.toLocaleString("en")} words, Chromium)`, "", `Target: p95 under ${TARGET_MS} ms per keystroke. CI fails above ${CEILING_MS} ms. Milliseconds of JavaScript from the input event to the end of the render.`, ""];
  for (const r of results) {
    const field = (key: keyof Mount) => round(median(r.mounts.map((m) => m[key])));
    lines.push(
      `### ${r.inputMode}`,
      "",
      `${r.words.toLocaleString("en")} words, ${r.blocks.toLocaleString("en")} blocks, ${r.domElements.toLocaleString("en")} DOM elements.`,
      `First render (median of ${r.mounts.length} loads): create editor ${field("createEditor")} ms, mount view ${field("mountView")} ms, first paint ${field("paintedAt")} ms after navigation start.`,
      "",
      "| Input | Position | p50 | p95 | max | n |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
      ...r.scenarios.map((s) => `| ${s.name} | ${s.position} | ${s.p50} | ${s.p95}${s.p95 >= TARGET_MS ? " (over target)" : ""} | ${s.max} | ${s.count} |`),
      "",
    );
  }
  const mid = (values: readonly number[]): number => round(median(values));
  lines.push(`## First render of ${MANY_BLOCKS.toLocaleString("en")} one-word blocks (Chromium)`, "", `CI fails if, in any load, create editor + mount view is at or above ${FIRST_RENDER_CEILING_MS} ms or first paint is at or above ${FIRST_PAINT_CEILING_MS} ms.`, "");
  for (const r of firstRenders) {
    lines.push(
      `- ${r.inputMode}: ${r.blocks.toLocaleString("en")} blocks, ${r.domElements.toLocaleString("en")} DOM elements; median of ${r.mounts.length} loads: build document ${mid(r.mounts.map((m) => m.buildDoc))} ms, create editor ${mid(r.mounts.map((m) => m.createEditor))} ms, mount view ${mid(r.mounts.map((m) => m.mountView))} ms, first paint ${mid(r.mounts.map((m) => m.paintedAt))} ms after navigation start with ${mid(r.mounts.map((m) => m.blocksDrawnAtPaint)).toLocaleString("en")} blocks drawn.`,
    );
  }
  lines.push("");
  const markdown = lines.join("\n");
  writeFileSync("bench-results/keystroke.md", markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + "\n");
  console.log(markdown);
});
