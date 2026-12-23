// Worst-case inputs (AGENTS.md, "Untrusted input"): each finishes within the time budget and fails, if at all,
// with the package's own error. Errors are matched by name and code so these tests also run against older code.
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { Block, Inline } from "@molat/engine";
import { timeBudgetMs, timeFastestAsync, timeFastestComputing } from "../../../test-support/time-budget.ts";
import { exportPdf, maxImages, type SkippedImage } from "../src/index.ts";
import { parseFont } from "../src/fonts/opentype.ts";
import { decodeImage, fromDataUrl, imageWork, imageWorkPerImage, maxPngChunks, readImageHeader } from "../src/image.ts";
import { softMask } from "../src/pdf/document.ts";
import { asciiGlyphs, buildTestFont } from "./font-builder.ts";
import { jpegBytes } from "./images.ts";
import { doc, image, li, p, quote, text, ul } from "./kit.ts";
import { pageContents } from "./read-pdf.ts";

/** Runs once to warm up, then times the fastest of three runs. Errors are returned, not thrown. */
async function timed<T>(run: () => Promise<T> | T): Promise<{ ms: number; result: T | unknown }> {
  const attempt = async () => {
    try {
      return await run();
    } catch (error) {
      return error;
    }
  };
  await attempt();
  const { ms, value: result } = await timeFastestAsync(attempt);
  return { ms, result };
}

const nestedQuotes = (levels: number): Block => {
  let block: Block = p(text("deep"));
  for (let i = 0; i < levels; i++) block = quote(block);
  return block;
};

const nestedLists = (levels: number): Block => {
  let block: Block = p(text("deep"));
  for (let i = 0; i < levels; i++) block = ul(li(block));
  return block;
};

/** A PNG file with the given header fields and IDAT bytes as they are, and a tRNS chunk (color key or palette alpha) if given. */
function pngFile(width: number, height: number, colorType: number, depth: number, idat: Uint8Array, interlace = 0, transparency?: Uint8Array): Uint8Array {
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
  const palette = colorType === 3 ? [chunk("PLTE", new Uint8Array(768).map((_, i) => i))] : [];
  const trns = transparency ? [chunk("tRNS", transparency)] : [];
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk("IHDR", ihdr), ...palette, ...trns, chunk("IDAT", idat), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A 1 × 1 gray PNG with `count` empty chunks of `type` between its IHDR and its one real IDAT: 12 bytes each. */
function paddedPng(type: string, count: number): Uint8Array {
  const plain = pngFile(1, 1, 0, 8, new Uint8Array(deflateSync(Uint8Array.from([0, 128]))));
  const afterHeader = 8 + 12 + 13;
  const out = new Uint8Array(plain.length + count * 12);
  out.set(plain.subarray(0, afterHeader));
  for (let i = 0; i < count; i++) for (let j = 0; j < 4; j++) out[afterHeader + i * 12 + 4 + j] = type.charCodeAt(j);
  out.set(plain.subarray(afterHeader), afterHeader + count * 12);
  return out;
}

/** A PNG whose `rows` bytes of image data are all zero: each row filter 0, all black. Compresses about 1,000 times. */
const zeroPng = (width: number, height: number, colorType: number, depth: number, rows: number, interlace = 0) =>
  pngFile(width, height, colorType, depth, new Uint8Array(deflateSync(new Uint8Array(rows))), interlace);

const channelsOf = (colorType: number) => ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[colorType as 0 | 2 | 3 | 4 | 6];

const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

/** Each pass's (or the one image's) row stride and row count in the inflated data. */
function rowRuns(width: number, height: number, bitsPerPixel: number, interlace: number): { stride: number; count: number }[] {
  if (interlace === 0) return [{ stride: 1 + Math.ceil((width * bitsPerPixel) / 8), count: height }];
  const runs: { stride: number; count: number }[] = [];
  for (const [x0, y0, dx, dy] of adam7) {
    const passWidth = Math.ceil((width - x0) / dx);
    const passHeight = Math.ceil((height - y0) / dy);
    if (passWidth > 0 && passHeight > 0) runs.push({ stride: 1 + Math.ceil((passWidth * bitsPerPixel) / 8), count: passHeight });
  }
  return runs;
}

const rowBytes = (width: number, height: number, bitsPerPixel: number, interlace: number) =>
  rowRuns(width, height, bitsPerPixel, interlace).reduce((sum, run) => sum + run.stride * run.count, 0);

/**
 * A PNG whose image data is zero except one varying byte in 64, with every filter byte kept 0 so it decodes.
 * It compresses about 50 times, as a screenshot does, so the expansion limit lets it through.
 */
function screenshotPng(width: number, height: number, colorType: number, depth: number, interlace = 0, transparency?: Uint8Array): Uint8Array {
  const bitsPerPixel = channelsOf(colorType) * depth;
  const raw = new Uint8Array(rowBytes(width, height, bitsPerPixel, interlace));
  let x = 1;
  for (let i = 1; i < raw.length; i += 64) {
    x = (x * 1103515245 + 12345) >>> 0;
    raw[i] = x >>> 24;
  }
  let at = 0;
  for (const run of rowRuns(width, height, bitsPerPixel, interlace)) {
    for (let row = 0; row < run.count; row++, at += run.stride) raw[at] = 0;
  }
  return pngFile(width, height, colorType, depth, new Uint8Array(deflateSync(raw)), interlace, transparency);
}

describe("worst-case input", () => {
  it("lays out 300 KB of text with no break opportunity", async () => {
    const { ms, result } = await timed(() => exportPdf(doc(p(text("x".repeat(300_000))))));
    expect(result).toBeInstanceOf(Uint8Array);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses 20,000 nested quotes and 1,500 nested lists with a typed error, not a stack overflow", async () => {
    for (const block of [nestedQuotes(20_000), nestedLists(1_500)]) {
      const { ms, result } = await timed(() => exportPdf(doc(block)));
      expect(result).toMatchObject({ name: "PdfExportError", code: "too_deep" });
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });

  it("lays out 20 × 99 nested quotes in linear time: indents and bars stop after 8 levels", async () => {
    const { ms, result } = await timed(() => exportPdf(doc(...Array.from({ length: 20 }, () => nestedQuotes(99)))));
    expect(ms).toBeLessThan(timeBudgetMs());
    const content = pageContents(result as Uint8Array)[0]!;
    const firstLine = content.slice(0, content.indexOf(" Tj"));
    expect(firstLine.match(/ 2\.5 w /g)).toHaveLength(8);
    const [, x] = /1 0 0 1 ([\d.]+) [\d.]+ Tm/.exec(content)!;
    expect(Number(x)).toBeCloseTo(54 + 8 * 14.3, 1);
  });

  it("counts each block and line break toward the size limit, so empty blocks and hard breaks can't run on unbounded", async () => {
    // 100,001 blocks at 20 each pass the 2,000,000 limit; so do 100,001 hard breaks in one paragraph.
    const emptyBlocks = Array.from({ length: 100_001 }, () => p());
    await expect(exportPdf(doc(...emptyBlocks))).rejects.toMatchObject({ name: "PdfExportError", code: "too_large" });
    const breaks = Array.from({ length: 100_001 }, () => ({ type: "hard_break" }) as unknown as Inline);
    await expect(exportPdf(doc(p(...breaks)))).rejects.toMatchObject({ name: "PdfExportError", code: "too_large" });
    const newlines = { id: "code", type: "code_block", content: [text("\n".repeat(100_001))] } as unknown as Block;
    await expect(exportPdf(doc(newlines))).rejects.toMatchObject({ name: "PdfExportError", code: "too_large" });
    // Alt text is drawn in a placeholder, so it counts too.
    await expect(exportPdf(doc(image("https://img.example/a.png", "a".repeat(2_000_001))))).rejects.toMatchObject({ name: "PdfExportError", code: "too_large" });
  });

  // empty-blocks-growth.test.ts checks that the steps grow linearly. They don't show the work inside
  // built-ins, such as copying the list of blocks for each block, which this does.
  it("lays out 32,000 empty blocks within the time budget", async () => {
    const large = doc(...Array.from({ length: 32_000 }, () => p()));
    await exportPdf(large);
    const { ms } = await timeFastestComputing(() => exportPdf(large));
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses a document with too much text", async () => {
    const big = Array.from({ length: 21 }, () => p(text("y".repeat(100_000))));
    await expect(exportPdf(doc(...big))).rejects.toMatchObject({ name: "PdfExportError", code: "too_large" });
    // Text carried in atom labels counts too.
    const mention = { type: "mention", attrs: { id: "u", label: "z".repeat(2_100_000) } } as unknown as Inline;
    await expect(exportPdf(doc(p(mention)))).rejects.toMatchObject({ name: "PdfExportError", code: "too_large" });
  });

  it("stops inflating a small PNG whose data is far larger than its header says", async () => {
    // 1 × 1 pixel, but about 200 KB of IDAT that inflates to 200 MB.
    const bomb = zeroPng(1, 1, 2, 8, 200 * 1024 * 1024);
    expect(bomb.length).toBeLessThan(300_000);
    const { ms, result } = await timed(() => decodeImage(bomb));
    expect(result).toBeNull();
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("decodes PNG data at a steady rate: 4 MiB of rows within the time budget", async () => {
    // A throughput check: decoding is linear in the rows, so the product limit (maxPixels) needn't fit the budget.
    const png = screenshotPng(1024, 1024, 6, 8);
    const { ms, result } = await timed(() => decodeImage(png));
    expect(result).toMatchObject({ width: 1024, height: 1024 });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("decodes a 5K RGBA screenshot, and draws a reported placeholder for a PNG over maxPixels", async () => {
    // 5120 × 2880 RGBA: 59 MB of rows, under maxPixels (2^24).
    const decoded = await decodeImage(screenshotPng(5120, 2880, 6, 8));
    expect(decoded && { width: decoded.width, height: decoded.height }).toEqual({ width: 5120, height: 2880 });
    // 4097 × 4097, just over 2^24 pixels, is a placeholder; only its header is read.
    const skipped: SkippedImage[] = [];
    await exportPdf(doc(image("https://img.example/huge.png", "Huge")), {
      loadImage: () => ({ bytes: pngFile(4097, 4097, 6, 8, new Uint8Array(100_000)), mime: "image/png" }),
      onImageSkipped: (image) => skipped.push(image),
    });
    expect(skipped).toEqual([{ src: "https://img.example/huge.png", alt: "Huge", reason: "too_large" }]);
  });

  it("measures an interlaced PNG's data exactly, so large interlaced images within the limit still decode", async () => {
    // 3000 × 2000 RGBA, Adam7: 24 MB of rows across the seven passes.
    const decoded = await decodeImage(screenshotPng(3000, 2000, 6, 8, 1));
    expect(decoded && { width: decoded.width, height: decoded.height }).toEqual({ width: 3000, height: 2000 });
  });

  it("decodes a PNG only at the size its first chunk declared, so a second IHDR can't slip past the work budget", async () => {
    const small = zeroPng(1, 1, 0, 8, 2);
    const large = screenshotPng(2048, 2048, 0, 8);
    // The 1 × 1 file's IHDR, then the large file's chunks (its own IHDR, IDAT, IEND).
    const sneaky = new Uint8Array([...small.subarray(0, 33), ...large.subarray(8)]);
    // Compare sizes only: printing a decoded image's samples in a failure message would take minutes.
    const decoded = await decodeImage(sneaky);
    expect(decoded && { width: decoded.width, height: decoded.height }).toBeNull();
    expect(await decodeImage(small)).toMatchObject({ width: 1, height: 1 });
  });

  it("charges each PNG its inflated rows (twice for Adam7), the bytes it writes (four times) or copies, and a fixed cost", () => {
    // The re-review's costliest formats, scaled down: 16-bit RGBA with and without Adam7, 1-bit palette, a 1 × 1.
    // Alpha costs 2 units a pixel (spread, checked, packed), plus four for each byte it's written as; sub-byte Adam7
    // 2 units a pixel.
    const written = 512 * 512 * (3 + 1);
    const alphaCheck = 512 * 512 * 2;
    expect(readImageHeader(screenshotPng(512, 512, 6, 16))?.work).toBe(rowBytes(512, 512, 64, 0) + written * 4 + alphaCheck + imageWorkPerImage);
    expect(readImageHeader(screenshotPng(512, 512, 6, 16, 1))?.work).toBe(rowBytes(512, 512, 64, 1) * 2 + written * 4 + alphaCheck + imageWorkPerImage);
    // An interlaced palette image is decoded and written packed, as 1-bit indices: 64 bytes a row.
    expect(readImageHeader(screenshotPng(512, 512, 3, 1, 1))?.work).toBe(rowBytes(512, 512, 1, 1) * 2 + 512 * 64 * 4 + 512 * 512 * 2 + imageWorkPerImage);
    // An opaque, non-interlaced one is only inflated to check it, and its compressed data copied.
    const copied = screenshotPng(512, 512, 2, 8);
    const idat = copied.length - 33 - 12 - 12; // signature and IHDR, the IDAT chunk's framing, IEND
    expect(readImageHeader(copied)?.work).toBe(rowBytes(512, 512, 24, 0) + idat + imageWorkPerImage);
    expect(readImageHeader(screenshotPng(1, 1, 6, 8))?.work).toBe(5 + 4 * 4 + 2 + imageWorkPerImage);
    // A color key, or a palette whose entries are only clear or opaque, gives alpha written one bit a pixel.
    const header = { width: 512, height: 512, depth: 8, interlace: 0, dataBytes: 0 };
    expect(imageWork({ ...header, colorType: 2, transparency: new Uint8Array(6) })).toBe(rowBytes(512, 512, 24, 0) + (512 * 512 * 3 + 512 * 64) * 4 + alphaCheck + imageWorkPerImage);
    expect(imageWork({ ...header, colorType: 3, transparency: Uint8Array.of(0, 255) })).toBe(512 * 513 + (512 * 512 + 512 * 64) * 4 + alphaCheck + imageWorkPerImage);
    expect(imageWork({ ...header, colorType: 3, transparency: Uint8Array.of(0, 128) })).toBe(512 * 513 + 512 * 512 * 2 * 4 + alphaCheck + imageWorkPerImage);
  });

  it("writes alpha that is only clear or opaque as a one-bit soft mask", () => {
    expect(softMask(Uint8Array.of(255, 0, 0, 255, 255, 255, 255, 255, 0, 255), 5, 2)).toEqual({ bits: 1, bytes: Uint8Array.of(0b10011000, 0b11101000) });
    const partial = Uint8Array.of(255, 128);
    expect(softMask(partial, 2, 1)).toEqual({ bits: 8, bytes: partial });
  });

  it("decodes the costliest formats, scaled down, within the time budget", async () => {
    // 16-bit RGBA Adam7 and 1-bit palette Adam7 were the slowest per pixel (Adam7 copied pixel by pixel): at
    // 1024 × 1024 they took seconds. Per unit charged they now cost what other formats do (perf.test.ts reports that; it asserts nothing).
    for (const png of [screenshotPng(1024, 1024, 6, 16, 1), screenshotPng(2048, 2048, 3, 1, 1)]) {
      const { ms, result } = await timed(() => decodeImage(png));
      expect(result).not.toBeNull();
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });

  // The paths that spread transparency into one alpha byte a pixel: the color-key loop and the palette-alpha loop.
  it.each([
    ["an RGB8 color key", () => screenshotPng(1024, 1024, 2, 8, 0, new Uint8Array(6))], // key (0, 0, 0): most of the black image is clear
    ["an 8-bit palette with alpha", () => screenshotPng(1024, 1024, 3, 8, 0, Uint8Array.from({ length: 256 }, (_, i) => (i === 0 ? 0 : 128)))], // index 0 clear, the rest half
    ["a 1-bit Adam7 palette with alpha", () => screenshotPng(2048, 2048, 3, 1, 1, Uint8Array.of(0, 255))], // index 0 clear, index 1 opaque
  ])("decodes %s within the time budget", async (_, makePng) => {
    const png = makePng();
    const { ms, result } = await timed(() => decodeImage(png));
    // Compare the alpha's contents, not the image: printing a decoded image's samples in a failure message takes minutes.
    const alpha = (result as { alpha?: Uint8Array | null } | null)?.alpha;
    expect(alpha instanceof Uint8Array && alpha.includes(0)).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("exports a large RGBA image with partial alpha within the time budget", async () => {
    const png = screenshotPng(1024, 1024, 6, 8);
    const decoded = (await decodeImage(png)) as { alpha: Uint8Array | null };
    expect(decoded.alpha && softMask(decoded.alpha, 1024, 1024).bits).toBe(8); // partial alpha, so an 8-bit soft mask
    // Drawn, not a placeholder, which would take no time at all.
    const skipped: SkippedImage[] = [];
    const { ms, result } = await timed(() => exportPdf(doc(image("https://img.example/alpha.png", null)), { loadImage: () => ({ bytes: png, mime: "image/png" }), onImageSkipped: (image) => skipped.push(image) }));
    expect(result).toBeInstanceOf(Uint8Array);
    expect(skipped).toEqual([]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("draws placeholders for PNGs past the work budget, and for images past the image count, without failing", async () => {
    // Four PNGs claiming 4096 × 4096 RGBA (369.4 million units each); the 600-million-unit budget takes one.
    // Their data is bytes that fail to inflate at once, so the one taken is found unreadable while writing.
    const junk = new Uint8Array(70_000).map((_, i) => (Math.imul(i, 2654435761) >>> 24) | 1);
    const png = pngFile(4096, 4096, 6, 8, junk);
    expect(readImageHeader(png)?.work).toBe(4096 * (1 + 4096 * 4) + 4096 * 4096 * 4 * 4 + 4096 * 4096 * 2 + imageWorkPerImage);
    const sources = Array.from({ length: 4 }, (_, i) => `https://img.example/${i}.png`);
    const skipped: SkippedImage[] = [];
    const { ms, result } = await timed(() => {
      skipped.length = 0; // each run reports its own skipped images
      return exportPdf(doc(...sources.map((src) => image(src, null))), { loadImage: () => ({ bytes: png, mime: "image/png" }), onImageSkipped: (image) => skipped.push(image) });
    });
    expect(result).toBeInstanceOf(Uint8Array);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(skipped.filter((image) => image.reason === "over_budget").map((image) => image.src)).toEqual(sources.slice(1));
    expect(skipped.filter((image) => image.reason === "unreadable")).toHaveLength(1);

    // 2,001 images: the last is over the 2,000-image cap. JPEGs keep this quick; tiny PNGs count the same.
    skipped.length = 0;
    const many = Array.from({ length: maxImages + 1 }, (_, i) => `https://img.example/${i}.jpg`);
    await exportPdf(doc(...many.map((src) => image(src, null))), {
      loadImage: () => ({ bytes: jpegBytes, mime: "image/jpeg" }),
      onImageSkipped: (image) => skipped.push(image),
    });
    expect(skipped).toEqual([{ src: many[maxImages], alt: undefined, reason: "over_budget" }]);
  });

  it("draws a placeholder for a PNG that expands more than 1,000 times, without inflating it", async () => {
    // 4096 × 4096 RGBA of zeros: 64 MiB of rows from a file of about 65 KB.
    const flat = zeroPng(4096, 4096, 6, 8, 4096 * (1 + 4096 * 4));
    const skipped: SkippedImage[] = [];
    const { ms } = await timed(() => {
      skipped.length = 0; // each run reports its own skipped images
      return exportPdf(doc(image("https://img.example/flat.png", null)), { loadImage: () => ({ bytes: flat, mime: "image/png" }), onImageSkipped: (image) => skipped.push(image) });
    });
    expect(skipped.map((image) => image.reason)).toEqual(["too_large"]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("draws a placeholder for a JPEG with no image data, or one claiming more than 2^26 pixels", async () => {
    // A frame header for 65535 × 65535 and nothing after it, like the re-review's 23-byte JPEG.
    const frame = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0xff, 0xff, 0xff, 0xff, 0x01, 0x01, 0x11, 0x00];
    const headerOnly = Uint8Array.from([...frame, 0xff, 0xd9]);
    // The same frame with a scan and a byte of data: readable, but too large.
    const withScan = Uint8Array.from([...frame, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x55, 0xff, 0xd9]);
    const skipped: SkippedImage[] = [];
    await exportPdf(doc(image("https://img.example/empty.jpg", null), image("https://img.example/huge.jpg", null)), {
      loadImage: (src) => ({ bytes: src.endsWith("empty.jpg") ? headerOnly : withScan, mime: "image/jpeg" }),
      onImageSkipped: (image) => skipped.push(image),
    });
    expect(skipped.map((image) => image.reason)).toEqual(["unsupported", "too_large"]);
  });

  it("refuses a document whose image files add up to more bytes than one export loads", async () => {
    const shared = new Uint8Array(17 * 1024 * 1024);
    const sources = Array.from({ length: 8 }, (_, i) => `https://img.example/${i}.png`);
    await expect(exportPdf(doc(...sources.map((src) => image(src, null))), { loadImage: () => ({ bytes: shared, mime: "image/png" }) })).rejects.toMatchObject({
      name: "PdfExportError",
      code: "too_large",
    });
  });

  it("reads a PNG padded with empty chunks in bounded time, and refuses one with more than maxPngChunks (65,536) chunks", async () => {
    for (const type of ["IDAT", "tEXt"]) {
      const underCap = paddedPng(type, 25_000);
      const { ms, result } = await timed(async () => [readImageHeader(underCap), await decodeImage(underCap, true)] as const);
      expect(result).toMatchObject([{ kind: "png", width: 1, height: 1 }, { kind: "pixels", width: 1, height: 1 }]);
      expect(ms).toBeLessThan(timeBudgetMs());

      const overCap = paddedPng(type, maxPngChunks);
      const skipped: SkippedImage[] = [];
      const exported = await timed(() => {
        skipped.length = 0; // each run reports its own skipped images
        return exportPdf(doc(image("https://img.example/padded.png", null)), { loadImage: () => ({ bytes: overCap, mime: "image/png" }), onImageSkipped: (skip) => skipped.push(skip) });
      });
      expect(exported.result).toBeInstanceOf(Uint8Array);
      expect(exported.ms).toBeLessThan(timeBudgetMs());
      expect(readImageHeader(overCap)).toBeNull();
      expect(await decodeImage(overCap)).toBeNull();
      expect(skipped.map((skip) => skip.reason)).toEqual(["unsupported"]);
    }
  });

  it("reads a JPEG made of 300 KB of empty segments", async () => {
    const segments = new Uint8Array(2 + 75_000 * 4);
    segments.set([0xff, 0xd8]);
    for (let i = 0; i < 75_000; i++) segments.set([0xff, 0xe1, 0x00, 0x02], 2 + i * 4);
    const { ms, result } = await timed(() => decodeImage(segments));
    expect(result).toBeNull();
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("reads a 300 KB data URL with no comma", async () => {
    const { ms, result } = await timed(() => fromDataUrl(`data:${";a=b".repeat(75_000)}`));
    expect(result).toBeNull();
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses a font whose character map overlaps itself, quickly", async () => {
    const groups = Array.from({ length: 20_000 }, () => [0, 0x10ffff, 1] as const);
    const font = buildTestFont({ name: "Overlap", glyphs: asciiGlyphs(), cmapGroups: groups });
    const { ms, result } = await timed(() => parseFont(font, "fonts.regular"));
    expect(result).toMatchObject({ name: "PdfFontError" });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses a font whose loca points far outside glyf, or whose head is too short, before any allocation", async () => {
    const font = buildTestFont({ name: "Bogus", glyphs: asciiGlyphs() });
    const farLoca = patchTable(font, "loca", (view) => view.setUint32(5 * 4, 0xfffffff0));
    await expect(exportPdf(doc(p(text("abc"))), { fonts: { regular: farLoca } })).rejects.toMatchObject({ name: "PdfFontError" });
    const shortHead = patchDirectory(font, "head", 40);
    await expect(exportPdf(doc(p(text("abc"))), { fonts: { regular: shortHead } })).rejects.toMatchObject({ name: "PdfFontError" });
  });
});

/** A copy of the font with one table's bytes changed. */
function patchTable(font: Uint8Array, tag: string, change: (view: DataView) => void): Uint8Array {
  const copy = font.slice();
  const { offset, length } = tableEntry(copy, tag);
  change(new DataView(copy.buffer, offset, length));
  return copy;
}

/** A copy of the font whose directory gives a table a different length. */
function patchDirectory(font: Uint8Array, tag: string, length: number): Uint8Array {
  const copy = font.slice();
  new DataView(copy.buffer).setUint32(tableEntry(copy, tag).at + 12, length);
  return copy;
}

function tableEntry(font: Uint8Array, tag: string): { at: number; offset: number; length: number } {
  const view = new DataView(font.buffer);
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16;
    if (String.fromCharCode(...font.subarray(at, at + 4)) === tag) return { at, offset: view.getUint32(at + 8), length: view.getUint32(at + 12) };
  }
  throw new Error(`no ${tag}`);
}
