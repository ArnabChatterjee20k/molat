import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { Block } from "@molat/engine";
import { exportPdf, maxImageWork } from "../src/index.ts";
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

describe("performance", () => {
  it("spends no more than 10 seconds on CI on maxImageWork units of the slowest format, or of a mix", async () => {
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
    const options = { loadImage: (src: string) => ({ bytes: pngs[Number(/(\d+)\.png$/.exec(src)![1])]!, mime: "image/png" }) };
    let best = Infinity;
    // Best of three on CI; one run on a shared local machine, which only reports the numbers.
    for (let run = 0; run < (process.env.CI ? 3 : 1); run++) {
      const start = performance.now();
      await exportPdf(doc(...blocks), options);
      best = Math.min(best, performance.now() - start);
    }
    const nsPerUnit = (best * 1e6) / units;
    // Each format alone too, so the weights in imageWork can be checked against the machine.
    const names = ["rgba8", "rgba16 adam7", "rgb8 trns", "pal8 trns", "rgb8 copied", "gray1 adam7", "pal1 trns adam7"];
    const perFormat: string[] = [];
    let slowest = nsPerUnit;
    // Each format as 8 distinct images (about 100 ms), best of 3: a single small image is too short to time reliably.
    const copies = 8;
    for (const [index, name] of (process.env.CI ? names : []).entries()) {
      const same = { loadImage: () => ({ bytes: pngs[index]!, mime: "image/png" }) };
      const sameBlocks = Array.from({ length: copies }, (_, i) => image(`https://img.example/same-${i}.png`, null));
      let fastest = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        await exportPdf(doc(...sameBlocks), same);
        fastest = Math.min(fastest, performance.now() - start);
      }
      const ns = (fastest * 1e6) / (copies * readImageHeader(pngs[index]!)!.work);
      slowest = Math.max(slowest, ns);
      perFormat.push(`${name} ${ns.toFixed(1)}`);
    }
    console.log(`image work per format, ns a unit: ${perFormat.join(", ")}`);
    console.log(`image work: ${(units / 1e6).toFixed(1)} million units in ${best.toFixed(0)} ms, ${nsPerUnit.toFixed(2)} ns a unit; maxImageWork would take ${((maxImageWork * nsPerUnit) / 1e9).toFixed(1)} s`);
    // Checked on CI, where maxImageWork is calibrated; a shared local machine only reports the numbers.
    if (process.env.CI) expect((maxImageWork * slowest) / 1e9).toBeLessThan(10);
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
