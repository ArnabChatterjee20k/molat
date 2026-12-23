// Damaged and worst-case CFF fonts (AGENTS.md, "Untrusted input"): each finishes within the time budget and fails,
// if at all, with PdfFontError.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { parseFont } from "../src/fonts/opentype.ts";
import { buildCff, charString, dictEntry, type CharStringToken, type TestCffSpec } from "./cff-builder.ts";
import { buildTestFont, concat } from "./font-builder.ts";

const endchar = charString("endchar");
const repeated = (count: number, ...tokens: CharStringToken[]) => {
  const once = charString(...tokens);
  const out = new Uint8Array(once.length * count);
  for (let i = 0; i < count; i++) out.set(once, i * once.length);
  return out;
};

function fontOf(cff: Uint8Array, numGlyphs: number): Uint8Array {
  const glyphs = Array.from({ length: numGlyphs - 1 }, (_, i) => ({ chars: String.fromCodePoint(0x4e00 + i), advance: 500 }));
  return buildTestFont({ name: "Test", glyphs, cff });
}

/** A font whose glyphs after .notdef are `charStrings`, all in one private dictionary with `subrs`. */
const nameKeyed = (charStrings: readonly Uint8Array[], subrs?: readonly Uint8Array[], more: Partial<TestCffSpec> = {}) =>
  fontOf(buildCff({ charStrings: [endchar, ...charStrings], charset: charStrings.map((_, i) => i + 1), privates: [subrs ? { subrs } : {}], ...more }), charStrings.length + 1);

/** Parses the font and writes a subset of every glyph. */
function embedAll(font: Uint8Array): Uint8Array | unknown {
  try {
    const parsed = parseFont(font, "fonts.regular");
    return parsed.subset(Array.from({ length: parsed.numGlyphs }, (_, i) => i));
  } catch (error) {
    return error;
  }
}

function expectQuickRefusal(font: Uint8Array, reason: RegExp): void {
  embedAll(font);
  const { ms, value } = timeFastest(() => embedAll(font));
  expect(value).toMatchObject({ name: "PdfFontError", message: expect.stringMatching(reason) });
  expect(ms).toBeLessThan(timeBudgetMs());
}

const cffTableAt = (font: Uint8Array) => {
  const view = new DataView(font.buffer);
  for (let at = 12; ; at += 16) if (view.getUint32(at) === 0x43464620) return { directoryAt: at, start: view.getUint32(at + 8), length: view.getUint32(at + 12) };
};

const small = nameKeyed(
  [charString(10, 20, "rmoveto", -107, "callsubr", "endchar"), charString(5, 5, 1, "hstemhm", 7, "hintmask", { raw: [0x80] }, 9, "hmoveto", -107, "callgsubr", "endchar"), charString(3, 4, 32, 33, "endchar")],
  [charString(100, "hlineto", 200, "vlineto", -107, "callgsubr", "return")],
  { globalSubrs: [charString(1, 2, "rlineto", "return")], charset: [1, 2, 200] },
);
const smallCidKeyed = fontOf(
  buildCff({
    charStrings: [endchar, charString(1, "hmoveto", -107, "callsubr", "endchar"), charString(2, "hmoveto", -107, "callsubr", "endchar")],
    charset: [100, 200],
    fontDictOf: [0, 1, 0],
    privates: [{ subrs: [charString(3, "hlineto", "return")] }, { subrs: [charString(4, "hlineto", "return")] }],
  }),
  3,
);

describe("CFF fonts that are damaged or built to be slow", () => {
  it("reads the undamaged fonts", () => {
    expect(embedAll(small)).toBeInstanceOf(Uint8Array);
    expect(embedAll(smallCidKeyed)).toBeInstanceOf(Uint8Array);
  });

  it("stops at subroutines that call each other thousands of times each", () => {
    const subrs = Array.from({ length: 10 }, (_, i) => concat([repeated(15_000, i + 1 - 107, "callsubr"), charString("return")]));
    subrs.push(charString("return"));
    expectQuickRefusal(nameKeyed([charString(-107, "callsubr", "endchar")], subrs), /nested too deeply/);
    // One level fewer is legal nesting, but 15,000 to the power of nine calls.
    expectQuickRefusal(nameKeyed([charString(-106, "callsubr", "endchar")], subrs), /too much work/);
  });

  it("adds a missing end to a glyph, but not one that would take the glyph's leftover numbers as its own", () => {
    const parsed = parseFont(nameKeyed([charString(1, 2, "rmoveto", 3, "hlineto")]), "fonts.regular");
    expect(Buffer.from(parsed.subset([1])).includes(Buffer.from(charString(1, 2, "rmoveto", 3, "hlineto", "endchar")))).toBe(true);
    expect(embedAll(nameKeyed([charString(3, 4, 32, 33)]))).toMatchObject({ name: "PdfFontError", message: expect.stringMatching(/no end/) });
  });

  it("stops at subroutines that call themselves", () => {
    expectQuickRefusal(nameKeyed([charString(-107, "callsubr", "endchar")], [charString(-107, "callsubr", "return")]), /nested too deeply/);
  });

  it("counts moving many operands around as work", () => {
    const rolls = concat([repeated(60_000, 45, 1, "roll"), charString("return")]);
    const glyph = concat([repeated(45, 1), repeated(100, -107, "callsubr"), endchar]);
    expectQuickRefusal(nameKeyed([glyph], [rolls]), /too much work/);
  });

  it("stops when thousands of accented glyphs share one enormous letter", () => {
    const letter = concat([charString(0, "hmoveto"), repeated(50_000, 1, 2, -1, -2, "rlineto"), endchar]);
    const accented = Array.from({ length: 3000 }, () => charString(0, 0, 65, 65, "endchar"));
    expectQuickRefusal(nameKeyed([letter, ...accented], undefined, { charset: [34, ...accented.map((_, i) => 1000 + i)] }), /too much work/);
  });

  it("reads 400 KB of plain charstrings within the budget", () => {
    const font = nameKeyed(Array.from({ length: 200 }, () => concat([charString(0, "hmoveto"), repeated(700, 1, 2, "rlineto"), endchar])));
    embedAll(font);
    const { ms, value } = timeFastest(() => embedAll(font));
    expect(value).toBeInstanceOf(Uint8Array);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses hundreds of font dictionaries whose subroutine lists overlap", () => {
    // From each of the first 256 bytes, this reads as a list of 257 subroutines that takes about 500 bytes.
    const lists = new Uint8Array(800).fill(1, 0, 259).fill(255, 259);
    const base = buildCff({
      charStrings: Array.from({ length: 256 }, () => endchar),
      charset: Array.from({ length: 255 }, (_, i) => i + 1),
      fontDictOf: Array.from({ length: 256 }, (_, i) => i),
      privates: Array.from({ length: 256 }, () => ({ subrs: [] })),
    });
    const cff = concat([base, lists]);
    // Each Private DICT ends with its Subrs offset and is followed by its empty list.
    const view = new DataView(cff.buffer);
    const emptyPrivate = concat([dictEntry([20], 0), dictEntry([21], 0), dictEntry([19], 18), new Uint8Array(2)]);
    for (let i = 0; i < 256; i++) {
      const start = base.length - (256 - i) * emptyPrivate.length;
      view.setInt32(start + 13, base.length + i - start);
    }
    expectQuickRefusal(fontOf(cff, 256), /overlap/);
  });

  it("refuses lists that claim more objects than there are bytes", () => {
    for (const listAt of [4, 0x11]) {
      const font = small.slice();
      const { start } = cffTableAt(font);
      font.set([0xff, 0xff, 4], start + listAt);
      expectQuickRefusal(font, /'CFF ' table/);
    }
  });

  it("refuses a table that is not CFF version 1, or that ends early, at every length", () => {
    for (const font of [small, smallCidKeyed]) {
      const { directoryAt, start, length } = cffTableAt(font);
      const other = font.slice();
      other[start] = 2;
      expect(embedAll(other)).toMatchObject({ name: "PdfFontError", message: expect.stringMatching(/version 2/) });
      for (let shorter = 0; shorter < length; shorter++) {
        const cut = font.slice();
        new DataView(cut.buffer).setUint32(directoryAt + 12, shorter);
        expect(embedAll(cut)).toMatchObject({ name: "PdfFontError" });
      }
      for (let shorter = 0; shorter < font.length; shorter += 7) expect(embedAll(font.slice(0, shorter))).toMatchObject({ name: "PdfFontError" });
    }
  });

  it("either refuses a font with changed bytes or writes a subset that can be read again", () => {
    const change = fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(fc.constantFrom(small, smallCidKeyed), change, (font, changes) => {
        const { start, length } = cffTableAt(font);
        const changed = font.slice();
        for (const [at, value] of changes) changed[start + (at % length)] = value;
        const result = embedAll(changed);
        if (!(result instanceof Uint8Array)) {
          expect(result).toMatchObject({ name: "PdfFontError" });
          return;
        }
        const glyphCount = parseFont(changed, "changed").numGlyphs;
        expect(embedAll(fontOf(result, glyphCount))).toBeInstanceOf(Uint8Array);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
