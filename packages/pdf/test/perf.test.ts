import { describe, expect, it } from "vitest";
import type { Block } from "@molat/engine";
import { exportPdf } from "../src/index.ts";
import { asciiGlyphs, buildTestFont } from "./font-builder.ts";
import { bold, codeBlock, doc, h, li, link, p, quote, task, tasks, text, ul } from "./kit.ts";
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

describe("performance", () => {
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
