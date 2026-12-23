import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { Block } from "@molat/engine";
import { exportPdf, maxImageWork } from "../src/index.ts";
import { deflate, inflate } from "../src/flate.ts";
import { readImageHeader } from "../src/image.ts";
import { asciiGlyphs, buildTestFont } from "./font-builder.ts";
import { bold, codeBlock, doc, h, image, li, link, p, quote, task, tasks, text, ul } from "./kit.ts";
import { readPdf } from "./read-pdf.ts";

const font = buildTestFont({ name: "PerfSans", glyphs: asciiGlyphs() });
const sentence = "Molat lays out every block itself and writes the file without a browser. ";

/** About 200 blocks: headings, paragraphs with marks and links, lists, tasks, quotes and code. */
function twoHundredBlocks(): Block[] {
  const blocks: Block[] = [];
  for (let section = 0; blocks.length < 200; section++) {
    blocks.push(h(2, text(`Section ${section + 1}`)));
    blocks.push(p(text(sentence.repeat(3)), text("bold part", bold), text(" and "), text("a link", link("https://example.com/"))));
    blocks.push(ul(li(p(text(sentence))), li(p(text(sentence)))));
    blocks.push(tasks(task(true, p(text("Done"))), task(false, p(text("Open")))));
    blocks.push(quote(p(text(sentence.repeat(2)))));
    blocks.push(codeBlock("for (const block of doc.blocks) {\n  layout(block);\n}"));
    blocks.push(p(text(sentence.repeat(5))));
  }
  return blocks;
}

/**
 * A PNG whose samples are pseudo-random (each row filter 0): the costliest content to inflate and deflate again.
 * Palette images get a full 256-color palette; `transparency` adds a tRNS chunk.
 */
function noisyPng(width: number, height: number, colorType: 0 | 2 | 3 | 6, depth: 1 | 8 | 16, interlace: 0 | 1, transparency = false, seed = 1): Uint8Array {
  const channels = { 0: 1, 2: 3, 3: 1, 6: 4 }[colorType];
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  const runs = passes
    .map(([x0, y0, dx, dy]) => ({ stride: 1 + Math.ceil((Math.ceil((width - x0!) / dx!) * channels * depth) / 8), count: Math.ceil((height - y0!) / dy!) }))
    .filter((run) => run.stride > 1 && run.count > 0);
  const raw = new Uint8Array(runs.reduce((sum, run) => sum + run.stride * run.count, 0));
  let x = seed;
  for (let i = 0; i < raw.length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    raw[i] = x >>> 24;
  }
  let at = 0;
  for (const run of runs) for (let row = 0; row < run.count; row++, at += run.stride) raw[at] = 0;
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([depth, colorType, 0, 0, interlace], 8);
  return Buffer.concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10),
    chunk("IHDR", ihdr),
    ...(colorType === 3 ? [chunk("PLTE", new Uint8Array(768).map((_, i) => i * 7))] : []),
    ...(transparency ? [chunk("tRNS", colorType === 3 ? new Uint8Array(256).map((_, i) => (i % 2 ? 0 : 255)) : new Uint8Array(colorType === 2 ? 6 : 2))] : []),
    chunk("IDAT", new Uint8Array(deflateSync(raw))),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** Pseudo-random bytes, the same every run. */
function noise(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0, x = seed; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    bytes[i] = x >>> 24;
  }
  return bytes;
}

/** Deflates and inflates `bytes` the way an export does, then reads every byte once, as decoding pixels does. */
async function referenceWork(bytes: Uint8Array): Promise<number> {
  const back = (await inflate(await deflate(bytes), bytes.length))!;
  let sum = 0;
  for (let i = 0; i < back.length; i++) sum = (Math.imul(sum, 31) + back[i]!) | 0;
  return sum;
}

/**
 * The reference's ns a byte on the slowest CI runner on record, derived rather than measured: the slowest format read
 * 15.6 ns a unit there (#213, no reference was timed on that run), and takes about 0.22 references a unit by the method
 * below (#231), so 15.6 ÷ 0.22 = 71. The report scales the slowest format to it. Nothing asserts this (#326); it is the
 * figure the log line reports.
 */
const slowRunnerReferenceNs = 71;

describe("performance", () => {
  it("reports how long maxImageWork units of the slowest format, or of a mix, would take (10 s is the target; not asserted)", async () => {
    // The costliest content (noise) in each costly format, plus many tiny images for the fixed cost per image.
    const pngs = [
      noisyPng(384, 384, 6, 8, 0),
      noisyPng(384, 384, 6, 16, 1),
      noisyPng(384, 384, 2, 8, 0, true),
      noisyPng(384, 384, 3, 8, 0, true),
      noisyPng(384, 384, 2, 8, 0),
      noisyPng(768, 768, 0, 1, 1),
      noisyPng(768, 768, 3, 1, 1, true),
      ...Array.from({ length: 60 }, (_, i) => noisyPng(1, 1, 6, 8, 0, false, i + 2)),
    ];
    const units = pngs.reduce((sum, png) => sum + readImageHeader(png)!.work, 0);
    const blocks = pngs.map((_, i) => image(`https://img.example/${i}.png`, null));
    // A picture that is not drawn takes no time, and the report would not show it.
    const skipped: unknown[] = [];
    const onImageSkipped = (entry: unknown) => skipped.push(entry);
    const options = { onImageSkipped, loadImage: (src: string) => ({ bytes: pngs[Number(/(\d+)\.png$/.exec(src)![1])]!, mime: "image/png" }) };
    // Each format alone too, as one image (about 15 ms on CI), so the weights in imageWork can be checked against the machine.
    const names = ["rgba8", "rgba16 adam7", "rgb8 trns", "pal8 trns", "rgb8 copied", "gray1 adam7", "pal1 trns adam7"];
    const oneImage = doc(image("https://img.example/same.png", null));
    const runs: { units: number; run: () => Promise<unknown> }[] = [
      { units, run: () => exportPdf(doc(...blocks), options) },
      ...(process.env.CI ? names : []).map((_, index) => ({
        units: readImageHeader(pngs[index]!)!.work,
        run: () => exportPdf(oneImage, { onImageSkipped, loadImage: () => ({ bytes: pngs[index]!, mime: "image/png" }) }),
      })),
    ];
    // The reference: a fixed amount of the work an export does most of (deflate, inflate, a pass over each byte),
    // timed in turn with each run, so the check can tell a slow decoder from a slow runner.
    const referenceBytes = noise(1 << 18);
    const timed = async (run: () => Promise<unknown>) => {
      const start = performance.now();
      const before = process.cpuUsage();
      await run();
      const { user, system } = process.cpuUsage(before);
      return { ms: performance.now() - start, cpuMs: (user + system) / 1000 };
    };
    // One untimed pass over everything first, so no format is timed while the code it runs is still being compiled.
    // Then several rounds, each timing every run in a shuffled order (seeded, so every run of the
    // test uses the same orders): a burst of load on a shared CI runner (another test file on the other worker) then
    // slows some samples of each format, not every sample of one, and no run always follows the same one.
    const fastest = runs.map(() => Infinity);
    let fastestReference = Infinity;
    // Per round, the least processor time a run took for a unit over the least the reference took for a byte, from samples
    // of the two in turn (one of the mixed document, which takes longest). Real time also counts waiting for a busy
    // processor, which moved the ratio up to 5x between rounds on CI (#231). The least, because Node's own threads
    // (memory being cleared up) add a lot to some samples, more so in Node 24.
    const samplesOf = (index: number) => (process.env.CI && index > 0 ? 3 : 1);
    const ratios: number[][] = runs.map(() => []);
    const order = runs.map((_, index) => index);
    let seed = 213;
    for (let round = 0; round <= (process.env.CI ? 5 : 1); round++) {
      for (let i = order.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        const j = seed % (i + 1);
        [order[i], order[j]] = [order[j]!, order[i]!];
      }
      for (const index of order) {
        let cpuMs = Infinity;
        let referenceCpuMs = Infinity;
        // Untimed: clearing up the memory of the run before would count here.
        await referenceWork(referenceBytes);
        for (let sample = 0; sample < samplesOf(index); sample++) {
          const reference = await timed(() => referenceWork(referenceBytes));
          const run = await timed(runs[index]!.run);
          if (round === 0) continue;
          referenceCpuMs = Math.min(referenceCpuMs, reference.cpuMs);
          cpuMs = Math.min(cpuMs, run.cpuMs);
          fastestReference = Math.min(fastestReference, reference.ms);
          fastest[index] = Math.min(fastest[index]!, run.ms);
        }
        if (round > 0) ratios[index]!.push(cpuMs / runs[index]!.units / (referenceCpuMs / referenceBytes.length));
      }
    }
    const median = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      const middle = sorted.length >> 1;
      return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    };
    const nsPerRun = runs.map((run, index) => (fastest[index]! * 1e6) / run.units);
    const referenceNs = (fastestReference * 1e6) / referenceBytes.length;
    const [nsPerUnit = Infinity, ...formats] = nsPerRun;
    const perFormat = formats.map((ns, index) => `${names[index]} ${ns.toFixed(1)}`);
    console.log(`image work per format, ns a unit: ${perFormat.join(", ")}`);
    console.log(`image work: ${(units / 1e6).toFixed(1)} million units in ${fastest[0]!.toFixed(0)} ms, ${nsPerUnit.toFixed(2)} ns a unit; maxImageWork would take ${((maxImageWork * nsPerUnit) / 1e9).toFixed(1)} s`);
    // The slowest format against the reference (the median over rounds of the ratio within each round), then at the
    // reference's speed on the slowest runner on record: the runner's own speed drops out, and the figure is
    // seconds of real time on that runner. A regression in flate.ts would slow the reference and the formats
    // together and partly cancel here; flate.ts is a thin wrapper over the platform's zlib, so that risk is low.
    // One sample a round is too few to judge the mixed document by, so it counts only where the formats aren't timed.
    const judged = ratios.length > 1 ? ratios.slice(1) : ratios;
    const medianRatios = judged.map(median);
    const slowestRatio = Math.max(...medianRatios);
    const perRound = judged[medianRatios.indexOf(slowestRatio)]!.map((ratio) => ratio.toFixed(3)).join(" ");
    const slowestOnSlowRunner = slowestRatio * slowRunnerReferenceNs;
    console.log(`reference: ${referenceNs.toFixed(2)} ns a byte (fastest round); slowest format, median of per-round ratios: ${slowestRatio.toFixed(3)} references a unit (rounds: ${perRound}); ${slowestOnSlowRunner.toFixed(1)} ns a unit on the slow runner, so maxImageWork would take ${((maxImageWork * slowestOnSlowRunner) / 1e9).toFixed(1)} s there`);
    // Report-only (#326): runner noise moved this estimate by 3x between clean CI runs (8.4 s to 16.4 s), so no bound
    // on it held without failing clean PRs. The "worst-case input" tests in untrusted.test.ts time the decode and write
    // paths and fail on a quadratic step; a constant-factor slowdown (say 2x) shows only in the log lines above.
    expect(skipped).toEqual([]);
    expect(slowestOnSlowRunner).toBeGreaterThan(0);
  });

  it("exports a 200-block document with embedded fonts quickly", async () => {
    const blocks = twoHundredBlocks();
    const options = { fonts: { regular: font, mono: font }, footer: "{page} / {pages}" };
    await exportPdf(doc(...blocks.slice(0, 5)), options); // warm up
    const runs: number[] = [];
    let bytes: Uint8Array = new Uint8Array();
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      bytes = await exportPdf(doc(...blocks), options);
      runs.push(performance.now() - start);
    }
    const best = Math.min(...runs);
    const pdf = await readPdf(bytes);
    console.log(`200-block export: ${blocks.length} blocks, ${pdf.pageCount} pages, ${(bytes.length / 1024).toFixed(0)} KiB, best of 3: ${best.toFixed(0)} ms`);
    expect(pdf.pageCount).toBeGreaterThan(10);
    // A loose ceiling so a slow CI machine doesn't fail; the number above is what matters.
    expect(best).toBeLessThan(5000);
  });
});
