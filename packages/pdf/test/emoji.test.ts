import { afterEach, describe, expect, it, vi } from "vitest";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { drawEmoji, emojiTimeoutMs, exportPdf, exportSlidesPdf, maxEmoji, type LoadEmoji } from "../src/index.ts";
import { asciiGlyphs, buildTestFont } from "./font-builder.ts";
import { encodePng, jpegBytes } from "./images.ts";
import { bold, codeBlock, doc, h, link, p, text } from "./kit.ts";
import { imageObjects, pageContents, rawObjects, readPdf } from "./read-pdf.ts";

const picture = (width = 8, height = 8) => ({ bytes: encodePng({ width, height, colorType: 6, depth: 8, samples: (x, y) => [x * 9, y * 9, 200, x === 0 ? 0 : 255] }), mime: "image/png" });

/** Pictures for every emoji, and which were asked for. */
function pictures(): { load: LoadEmoji; asked: string[] } {
  const asked: string[] = [];
  return { asked, load: (emoji) => (asked.push(emoji), picture()) };
}

const family = "👨\u200d👩\u200d👧";
const scotland = "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}";

/** Every pair of flag letters, 676 of them. */
const flags = Array.from({ length: 676 }, (_, i) => String.fromCodePoint(0x1f1e6 + Math.floor(i / 26), 0x1f1e6 + (i % 26)));

describe("emoji in a PDF", () => {
  it("are drawn as pictures and copied as the emoji they are, however many characters each takes", async () => {
    const { load, asked } = pictures();
    const all = ["😀", "👍🏽", family, "👩🏽\u200d💻", "🇧🇩", "🇫🇷", scotland, "1\ufe0f\u20e3", "❤\ufe0f", "❤\ufe0f\u200d🔥"];
    const bytes = await exportPdf(doc(p(text(`Start ${all.join("")} end`)), p(text("Again 😀"))), { loadEmoji: load });
    expect(asked).toEqual(all);
    expect((await readPdf(bytes)).text).toBe(`Start ${all.join("")} end\nAgain 😀`);
    // One picture each, with its transparency; the second 😀 reuses the first.
    expect(imageObjects(bytes)).toHaveLength(all.length * 2);
    expect(pageContents(bytes)[0]).not.toContain("<3f>");
  });

  it("work in headings, links, bold text, code, headers and slides", async () => {
    const { load } = pictures();
    const content = doc(h(1, text("Launch 🚀")), p(text("see 🔗", link("https://example.com")), text(" now 🔥", bold)), codeBlock("log('🐛')"));
    const read = await readPdf(await exportPdf(content, { loadEmoji: load, header: "🎉 {page}" }));
    for (const line of ["Launch 🚀", "see 🔗 now 🔥", "log('🐛')", "🎉 1"]) expect(read.text).toContain(line);
    expect(read.links).toHaveLength(1);
    expect(read.outline[0]!.title).toBe("Launch 🚀");
    expect((await readPdf(await exportSlidesPdf(content, { loadEmoji: load, footer: "🎉" }))).text).toContain("Launch 🚀");
  });

  it("wrap between two emoji, and stay in the column", async () => {
    const { load } = pictures();
    const { pageTexts } = await readPdf(await exportPdf(doc(p(text("😀".repeat(100)))), { loadEmoji: load }));
    const lines = pageTexts[0]!.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("")).toBe("😀".repeat(100));
    // 487 points wide, each picture 11 × 1.15.
    expect(Array.from(lines[0]!)).toHaveLength(38);
  });

  it("more than fit one font get another", async () => {
    const { load } = pictures();
    const many = flags.slice(0, 300).join(" ");
    const bytes = await exportPdf(doc(p(text(many))), { loadEmoji: load });
    expect(rawObjects(bytes).filter((object) => object.dict.includes("/Type3"))).toHaveLength(2);
    expect((await readPdf(bytes)).text.replace(/\s/g, "")).toBe(many.replace(/\s/g, ""));
  });
});

describe("the font of pictures", () => {
  it("has a letter m, from which Poppler works out the text size: without it, readers built on it mix up the text around an emoji", async () => {
    const bytes = await exportPdf(doc(p(text("Launch 🚀 plan"))), { loadEmoji: () => picture() });
    const font = rawObjects(bytes).find((object) => object.dict.includes("/Type3"))!.dict;
    expect(font).toMatch(/\/Differences \[0 \/m 1 \/p1\]/);
    expect(font).toMatch(/\/FirstChar 0 \/LastChar 1 \/Widths \[600 1150\]/);
    expect(font).toMatch(/\/CharProcs <<\s*\/m \d+ 0 R/);
  });
});

describe("which characters get a picture", () => {
  it("leaves what shows as text to the fonts that have it: ©, ™ and digits, but not a bare ❤", async () => {
    const { load, asked } = pictures();
    const read = await readPdf(await exportPdf(doc(p(text("© ™ 1 # * ❤ ✔\ufe0e ©\ufe0f"))), { loadEmoji: load }));
    expect(asked).toEqual(["❤", "✔\ufe0e", "©\ufe0f"]);
    expect(read.text).toBe("© ™ 1 # * ❤ ✔\ufe0e ©\ufe0f");
  });

  it("leaves an emoji to the app's own font, unless the app also gives pictures", async () => {
    const font = buildTestFont({ name: "WithEmoji", glyphs: [...asciiGlyphs(), { chars: "😀", advance: 1000 }] });
    const content = doc(p(text("hi 😀")));
    const fromFont = await exportPdf(content, { fonts: { fallback: [font] } });
    expect(imageObjects(fromFont)).toHaveLength(0);
    expect((await readPdf(fromFont)).text).toBe("hi 😀");
    expect(imageObjects(await exportPdf(content, { fonts: { fallback: [font] }, loadEmoji: pictures().load }))).toHaveLength(2);
  });

  it("draws the last resort when there is no picture: none given, none loaded, not an image, too large or too long", async () => {
    // Node has no canvas to draw on.
    expect(await drawEmoji("😀")).toBeNull();
    const loads: (LoadEmoji | undefined)[] = [
      undefined,
      () => null,
      () => Promise.reject(new Error("offline")),
      () => ({ bytes: Uint8Array.of(1, 2, 3), mime: "image/png" }),
      () => picture(600, 600),
      () => picture(50, 4),
      () => ({ ...picture(), bytes: picture().bytes.slice(0, 60) }),
    ];
    for (const loadEmoji of loads) {
      const bytes = await exportPdf(doc(p(text("a 😀 b"))), loadEmoji ? { loadEmoji } : {});
      expect(imageObjects(bytes)).toHaveLength(0);
      expect((await readPdf(bytes)).text).toBe("a ? b");
    }
  });

  it("asks for nothing when a document has no emoji", async () => {
    const { load, asked } = pictures();
    await exportPdf(doc(p(text("Plain, é, বাংলা, 漢字"))), { loadEmoji: load });
    expect(asked).toEqual([]);
  });
});

describe("emoji in hostile documents", () => {
  it("draws at most maxEmoji different ones, the first in the document", async () => {
    const { load, asked } = pictures();
    await exportPdf(doc(...flags.map((flag) => p(text(flag)))), { loadEmoji: load });
    expect(asked).toEqual(flags.slice(0, maxEmoji));
  });

  it("stops asking for pictures once they have as many pixels as an export takes", async () => {
    // Its header says 512 × 512; a JPEG isn't decoded.
    const bytes = jpegBytes.slice();
    const size = new DataView(bytes.buffer, bytes.findIndex((byte, i) => byte === 0xff && bytes[i + 1] === 0xc0) + 5);
    size.setUint16(0, 512);
    size.setUint16(2, 512);
    const asked: string[] = [];
    const result = await exportPdf(doc(p(text(flags.slice(0, 200).join(" ")))), { loadEmoji: (emoji) => (asked.push(emoji), { bytes, mime: "image/jpeg" }) });
    // 76 pictures of 512 × 512 fit in 20 million pixels, and up to eight are loaded at the same time.
    expect(imageObjects(result)).toHaveLength(76);
    expect(asked.length).toBeLessThanOrEqual(76 + 8);
  });

  it.each([
    ["one emoji over and over", "😀".repeat(100_000)],
    ["endlessly joined emoji", "👨\u200d".repeat(100_000)],
    ["flags without an end", "🏴" + "\u{e0067}".repeat(100_000)],
    ["lone flag halves and selectors", "🇧\ufe0f\u20e3".repeat(60_000)],
    ["black flags that never close", ("🏴" + "\u{e0067}".repeat(16)).repeat(8_000)],
  ])("reads and draws %s within the time budget", async (_, hostile) => {
    const run = () => exportPdf(doc(p(text(hostile))), { loadEmoji: () => picture() });
    await run();
    const { ms } = await timeFastestAsync(run);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("a loader that never answers", () => {
  afterEach(() => void vi.useRealTimers());

  it("costs only its own emoji, not the ones after it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const shown = flags.slice(0, 40);
    const { load, asked } = pictures();
    const exported = exportPdf(doc(p(text(shown.join(" ")))), { loadEmoji: (emoji) => (emoji === shown[2] ? new Promise(() => {}) : load(emoji)) });
    await vi.waitFor(() => expect(asked).toHaveLength(39));
    await vi.advanceTimersByTimeAsync(emojiTimeoutMs);
    expect((await readPdf(await exported)).text.replace(/\s/g, "")).toBe(shown.map((flag, i) => (i === 2 ? "??" : flag)).join(""));
  });

  it("doesn't hold up the export for ever: what has loaded by then is drawn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const exported = exportPdf(doc(p(text("a 😀 b 🚀 c"))), { loadEmoji: (emoji) => (emoji === "😀" ? picture() : new Promise(() => {})) });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(emojiTimeoutMs);
    const bytes = await exported;
    expect((await readPdf(bytes)).text).toBe("a 😀 b ? c");
    expect(vi.getTimerCount()).toBe(0);
  });
});
