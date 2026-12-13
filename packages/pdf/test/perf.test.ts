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
    return [...out];
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([depth, colorType, 0, 0, interlace], 8);
  return Uint8Array.from([
    ...[0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10],
    ...chunk("IHDR", ihdr),
    ...(colorType === 3 ? chunk("PLTE", new Uint8Array(768).map((_, i) => i * 7)) : []),
    ...(transparency ? chunk("tRNS", colorType === 3 ? new Uint8Array(256).map((_, i) => (i % 2 ? 0 : 255)) : new Uint8Array(colorType === 2 ? 6 : 2)) : []),
    ...chunk("IDAT", new Uint8Array(deflateSync(raw))),
    ...chunk("IEND", new Uint8Array()),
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
 * 15.6 ns a unit there (#213, no reference was timed on that run), and read at most 0.28 references a unit on CI
 * (#218, fastest-of-rounds method), so 15.6 ÷ 0.28 = 56. The test scales the slowest format to it, by the same
 * fastest-of-rounds ratio, to estimate how long maxImageWork would take on that runner.
 */
const slowRunnerReferenceNs = 56;

/**
 * maxImageWork is calibrated to about 10 seconds on the slowest runner on record, but how fast one runner does this work
 * against another varies by 20% or more (memory, clock speed), so CI fails only at 15 seconds: a format that got twice
 * as slow fails, runner-to-runner variation doesn't.
 */
const maxImageSecondsOnSlowRunner = 15;

/** The costly formats: name, then noisyPng's arguments after width and height. */
const formats: [name: string, side: number, colorType: 0 | 2 | 3 | 6, depth: 1 | 8 | 16, interlace: 0 | 1, transparency: boolean][] = [
  ["rgba8", 384, 6, 8, 0, false],
  ["rgba16 adam7", 384, 6, 16, 1, false],
  ["rgb8 trns", 384, 2, 8, 0, true],
  ["pal8 trns", 384, 3, 8, 0, true],
  ["rgb8 copied", 384, 2, 8, 0, false],
  ["gray1 adam7", 768, 0, 1, 1, false],
  ["pal1 trns adam7", 768, 3, 1, 1, true],
];

describe("performance", () => {
  it("spends time in proportion to image work on CI, and about 10 seconds or less on maxImageWork units", async () => {
    // The costliest content (noise) in each costly format, plus many tiny images for the fixed cost per image.
    const pngs = [
      ...formats.map(([, side, colorType, depth, interlace, transparency]) => noisyPng(side, side, colorType, depth, interlace, transparency)),
      ...Array.from({ length: 60 }, (_, i) => noisyPng(1, 1, 6, 8, 0, false, i + 2)),
    ];
    // Each format again at half the side (a quarter of the work), to check that work per unit doesn't grow with size.
    const smallPngs = formats.map(([, side, colorType, depth, interlace, transparency]) => noisyPng(side / 2, side / 2, colorType, depth, interlace, transparency));
    const units = pngs.reduce((sum, png) => sum + readImageHeader(png)!.work, 0);
    const blocks = pngs.map((_, i) => image(`https://img.example/${i}.png`, null));
    const options = { loadImage: (src: string) => ({ bytes: pngs[Number(/(\d+)\.png$/.exec(src)![1])]!, mime: "image/png" }) };
    // Each format alone too, as 4 distinct images (about 50 ms on CI: a single small image is too short to time reliably),
    // so the weights in imageWork can be checked against the machine.
    const names = formats.map(([name]) => name);
    const copies = 4;
    const sameBlocks = Array.from({ length: copies }, (_, i) => image(`https://img.example/same-${i}.png`, null));
    const formatRun = (png: Uint8Array) => ({
      units: copies * readImageHeader(png)!.work,
      run: () => exportPdf(doc(...sameBlocks), { loadImage: () => ({ bytes: png, mime: "image/png" }) }),
    });
    const formatCount = process.env.CI ? formats.length : 0;
    const runs: { units: number; run: () => Promise<unknown> }[] = [
      { units, run: () => exportPdf(doc(...blocks), options) },
      ...pngs.slice(0, formatCount).map(formatRun),
      ...smallPngs.slice(0, formatCount).map(formatRun),
    ];
    // The reference: a fixed amount of the work an export does most of (deflate, inflate, a pass over each byte),
    // timed in the same rounds, so the check can tell a slow decoder from a slow runner.
    const referenceBytes = noise(1 << 20);
    runs.push({ units: referenceBytes.length, run: () => referenceWork(referenceBytes) });
    // One untimed pass over everything first, so no format is timed while the code it runs is still being compiled.
    // Then several rounds, each timing every run once in a shuffled order (seeded, so every run of the test uses the
    // same orders), so no run always follows the same one and is charged for collecting its garbage. Each run's time is
    // this process's CPU time (zlib's threads included), not wall-clock time, which also counts other processes (another
    // test file on the other worker); the fastest round counts, so a garbage collection in one round doesn't decide it.
    const fastest = runs.map(() => Infinity);
    const order = runs.map((_, index) => index);
    let seed = 213;
    for (let round = 0; round <= (process.env.CI ? 5 : 1); round++) {
      for (let i = order.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        const j = seed % (i + 1);
        [order[i], order[j]] = [order[j]!, order[i]!];
      }
      for (const index of order) {
        const start = process.cpuUsage();
        await runs[index]!.run();
        const spent = process.cpuUsage(start);
        if (round > 0) fastest[index] = Math.min(fastest[index]!, (spent.user + spent.system) / 1000);
      }
    }
    const nsPerRun = runs.map((run, index) => (fastest[index]! * 1e6) / run.units);
    const referenceNs = nsPerRun.pop()!;
    const [nsPerUnit = Infinity, ...formatNs] = nsPerRun;
    const largeNs = formatNs.slice(0, formatCount);
    const smallNs = formatNs.slice(formatCount);
    // Work per unit at four times the pixels over work per unit at the smaller size: 0.95 to 1.35 locally when the time
    // is linear (memory caches favour the smaller images), about 4 when it is quadratic in the image's size.
    const growth = largeNs.map((ns, index) => ns / smallNs[index]!);
    const perFormat = largeNs.map((ns, index) => `${names[index]} ${ns.toFixed(1)} (${growth[index]!.toFixed(2)}x the small size)`);
    console.log(`image work per format, ns a unit: ${perFormat.join(", ")}`);
    console.log(`image work: ${(units / 1e6).toFixed(1)} million units in ${fastest[0]!.toFixed(0)} ms, ${nsPerUnit.toFixed(2)} ns a unit; maxImageWork would take ${((maxImageWork * nsPerUnit) / 1e9).toFixed(1)} s`);
    // The slowest format (or the mix) against the reference, then at the reference's speed on the slowest runner on
    // record: the runner's own speed drops out. A regression in flate.ts would slow the reference and the formats
    // together and partly cancel here; flate.ts is a thin wrapper over the platform's zlib, so that risk is low.
    const slowestRatio = Math.max(nsPerUnit, ...largeNs) / referenceNs;
    const seconds = (maxImageWork * slowestRatio * slowRunnerReferenceNs) / 1e9;
    console.log(`reference: ${referenceNs.toFixed(2)} ns a byte; slowest format: ${slowestRatio.toFixed(3)} references a unit, fastest round of CPU time each; maxImageWork would take ${seconds.toFixed(1)} s of CPU time on the slowest runner on record`);
    // Checked on CI, where maxImageWork is calibrated; a shared local machine only reports the numbers.
    if (!process.env.CI) return;
    for (const [index, ratio] of growth.entries()) expect(ratio, names[index]).toBeLessThan(2.5);
    expect(seconds).toBeLessThan(maxImageSecondsOnSlowRunner);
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
