// Font files: reading metrics and the character map, and writing a subset of TrueType (glyf) outlines. CFF outlines are in cff.ts.
import { readCff } from "./cff.ts";

/** Thrown when font bytes can't be used: not a font this package reads, cut short, or the font forbids embedding. */
export class PdfFontError extends Error {
  override readonly name = "PdfFontError";
}

interface TableEntry {
  readonly offset: number;
  readonly length: number;
}

/** A parsed font file: what layout needs to measure text and what the writer needs to embed a subset. */
export interface OpenTypeFont {
  /** What `subset` returns: a TrueType font, or a bare CID-keyed CFF font. */
  readonly outlines: "truetype" | "cff";
  readonly postScriptName: string;
  readonly unitsPerEm: number;
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  readonly italicAngle: number;
  readonly isFixedPitch: boolean;
  readonly bbox: readonly [number, number, number, number];
  readonly numGlyphs: number;
  /** Glyph id for a code point, or 0 (.notdef) when the font has none. */
  glyphOf(codePoint: number): number;
  /** Advance width of a glyph in font units. */
  advanceOf(glyph: number): number;
  /** A standalone font holding only `glyphs` and what they are built from. Glyphs keep their ids: as glyph ids in TrueType, as CIDs in CFF. */
  subset(glyphs: Iterable<number>): Uint8Array;
}

const tag = (bytes: Uint8Array, at: number) => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);

/** Reads a TrueType or OpenType font (.ttf, .otf), or the first font of a collection (.ttc, .otc). */
export function parseFont(bytes: Uint8Array, label: string): OpenTypeFont {
  try {
    return readFont(bytes, label);
  } catch (error) {
    if (error instanceof PdfFontError) throw error;
    throw new PdfFontError(`${label}: not a readable font (${(error as Error).message})`);
  }
}

function readFont(bytes: Uint8Array, label: string): OpenTypeFont {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let start = 0;
  if (tag(bytes, 0) === "ttcf") start = view.getUint32(12);
  const version = view.getUint32(start);
  if (version !== 0x00010000 && version !== 0x74727565 && version !== 0x4f54544f) throw new PdfFontError(`${label}: not a TrueType or OpenType font`);
  const tables = new Map<string, TableEntry>();
  const count = view.getUint16(start + 4);
  if (start + 12 + count * 16 > bytes.length) throw new PdfFontError(`${label}: the table directory runs past the end of the file`);
  for (let i = 0; i < count; i++) {
    const at = start + 12 + i * 16;
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length > bytes.length) throw new PdfFontError(`${label}: table ${tag(bytes, at)} runs past the end of the file`);
    tables.set(tag(bytes, at), { offset, length });
  }
  const need = (name: string): TableEntry => {
    const entry = tables.get(name);
    if (!entry) throw new PdfFontError(`${label}: missing the '${name}' table`);
    return entry;
  };
  if (tables.has("CFF2")) {
    throw new PdfFontError(`${label}: variable fonts with PostScript (CFF2) outlines aren't supported; use a static version of the font`);
  }
  const cffEntry = tables.has("glyf") ? undefined : tables.get("CFF ");
  const head = need("head");
  const hhea = need("hhea");
  const maxp = need("maxp");
  const hmtx = need("hmtx");
  const cmap = need("cmap");
  // Every fixed-size read below stays inside its table.
  const minimumLengths: [string, TableEntry, number][] = [["head", head, 54], ["hhea", hhea, 36], ["maxp", maxp, 6], ["cmap", cmap, 4]];
  for (const [name, entry, length] of minimumLengths) {
    if (entry.length < length) throw new PdfFontError(`${label}: the '${name}' table is too short`);
  }

  const os2 = tables.get("OS/2");
  if (os2 && os2.length >= 10) {
    const fsType = view.getUint16(os2.offset + 8);
    // Bit 1 alone means "restricted license": the font may not be embedded. Bit 9 means bitmap glyphs only.
    if ((fsType & 0x000f) === 0x0002) throw new PdfFontError(`${label}: the font's license does not allow embedding`);
  }

  const postScriptName = readPostScriptName(view, tables.get("name")) ?? "Font";
  const unitsPerEm = view.getUint16(head.offset + 18);
  if (unitsPerEm < 16 || unitsPerEm > 16384) throw new PdfFontError(`${label}: unitsPerEm ${unitsPerEm} is out of range`);
  const bbox = [
    view.getInt16(head.offset + 36),
    view.getInt16(head.offset + 38),
    view.getInt16(head.offset + 40),
    view.getInt16(head.offset + 42),
  ] as const;
  const cff = cffEntry && readCff(bytes.subarray(cffEntry.offset, cffEntry.offset + cffEntry.length), postScriptName);
  const numGlyphs = Math.min(view.getUint16(maxp.offset + 4), cff?.numGlyphs ?? 0xffff);
  const numberOfHMetrics = Math.min(view.getUint16(hhea.offset + 34), numGlyphs);
  if (numberOfHMetrics < 1 || numberOfHMetrics * 4 > hmtx.length) throw new PdfFontError(`${label}: the 'hmtx' table is too short`);

  let ascent = view.getInt16(hhea.offset + 4);
  let descent = view.getInt16(hhea.offset + 6);
  let capHeight = Math.round(ascent * 0.7);
  if (os2 && os2.length >= 72) {
    ascent = view.getInt16(os2.offset + 68);
    descent = view.getInt16(os2.offset + 70);
    if (view.getUint16(os2.offset) >= 2 && os2.length >= 90) capHeight = view.getInt16(os2.offset + 88) || capHeight;
  }
  const postEntry = tables.get("post");
  const post = postEntry && postEntry.length >= 16 ? postEntry : undefined;
  const italicAngle = post ? view.getInt32(post.offset + 4) / 65536 : 0;
  const isFixedPitch = post ? view.getUint32(post.offset + 12) !== 0 : false;

  const subset = cff ? cff.subset : readGlyf();

  const glyphOf = readCmap(view, cmap, label);
  const lastAdvance = view.getUint16(hmtx.offset + (numberOfHMetrics - 1) * 4);
  const advanceOf = (glyph: number): number =>
    glyph < numberOfHMetrics ? view.getUint16(hmtx.offset + glyph * 4) : lastAdvance;

  return {
    outlines: cff ? "cff" : "truetype",
    postScriptName,
    unitsPerEm,
    ascent,
    descent,
    capHeight,
    italicAngle,
    isFixedPitch,
    bbox,
    numGlyphs,
    glyphOf: (codePoint) => {
      const glyph = glyphOf(codePoint);
      return glyph < numGlyphs ? glyph : 0;
    },
    advanceOf,
    subset: (glyphs) => {
      try {
        return subset(glyphs);
      } catch (error) {
        throw new PdfFontError(`${label}: couldn't write a subset (${(error as Error).message})`);
      }
    },
  };

  /** Checks the 'glyf' outlines and returns the function that writes a subset of them. */
  function readGlyf(): (glyphs: Iterable<number>) => Uint8Array {
    const loca = need("loca");
    const glyf = need("glyf");
    const isLongLoca = view.getInt16(head.offset + 50) === 1;
    const glyphOffset = (glyph: number): number =>
      isLongLoca ? view.getUint32(loca.offset + glyph * 4) : view.getUint16(loca.offset + glyph * 2) * 2;
    if ((numGlyphs + 1) * (isLongLoca ? 4 : 2) > loca.length) throw new PdfFontError(`${label}: the 'loca' table is too short`);
    // Glyph offsets must rise and stay inside 'glyf', so subsetting never reads or allocates past it.
    for (let glyph = 0, previous = 0; glyph <= numGlyphs; glyph++) {
      const offset = glyphOffset(glyph);
      if (offset < previous || offset > glyf.length) throw new PdfFontError(`${label}: the 'loca' table points outside 'glyf'`);
      previous = offset;
    }
    return (glyphs) => writeSubset(bytes, view, tables, { numGlyphs, glyphOffset, glyf, head, wanted: glyphs });
  }
}

/** Builds code point → glyph lookup from the best Unicode subtable: format 12 if present, else format 4. */
function readCmap(view: DataView, cmap: TableEntry, label: string): (codePoint: number) => number {
  const count = view.getUint16(cmap.offset + 2);
  let best: { offset: number; rank: number } | undefined;
  for (let i = 0; i < count; i++) {
    const at = cmap.offset + 4 + i * 8;
    const platform = view.getUint16(at);
    const encoding = view.getUint16(at + 2);
    const offset = cmap.offset + view.getUint32(at + 4);
    const format = view.getUint16(offset);
    let rank = 0;
    if (format === 12 && (platform === 3 || platform === 0)) rank = 4;
    else if (format === 4 && platform === 3 && encoding === 1) rank = 3;
    else if (format === 4 && platform === 0) rank = 2;
    else if (format === 4 && platform === 3 && encoding === 0) rank = 1;
    if (rank > 0 && (!best || rank > best.rank)) best = { offset, rank };
  }
  if (!best) throw new PdfFontError(`${label}: no Unicode character map (cmap format 4 or 12)`);
  const map = new Map<number, number>();
  // Overlapping ranges could make a damaged font map billions of entries; no real font maps more than every code point.
  let budget = 0x110000;
  const spend = (count: number) => {
    budget -= Math.max(0, count);
    if (budget < 0) throw new PdfFontError(`${label}: the character map is larger than Unicode`);
  };
  const at = best.offset;
  if (view.getUint16(at) === 12) {
    const groups = view.getUint32(at + 12);
    for (let g = 0; g < groups; g++) {
      const group = at + 16 + g * 12;
      const first = view.getUint32(group);
      const last = Math.min(view.getUint32(group + 4), 0x10ffff);
      const firstGlyph = view.getUint32(group + 8);
      spend(last - first + 1);
      for (let cp = first; cp <= last; cp++) map.set(cp, firstGlyph + cp - first);
    }
  } else {
    const segCount = view.getUint16(at + 6) / 2;
    const ends = at + 14;
    const starts = ends + segCount * 2 + 2;
    const deltas = starts + segCount * 2;
    const rangeOffsets = deltas + segCount * 2;
    for (let s = 0; s < segCount; s++) {
      const end = view.getUint16(ends + s * 2);
      const startCode = view.getUint16(starts + s * 2);
      const delta = view.getInt16(deltas + s * 2);
      const rangeOffset = view.getUint16(rangeOffsets + s * 2);
      spend(end - startCode + 1);
      for (let cp = startCode; cp <= end && cp !== 0xffff; cp++) {
        let glyph: number;
        if (rangeOffset === 0) glyph = (cp + delta) & 0xffff;
        else {
          const glyphAt = rangeOffsets + s * 2 + rangeOffset + (cp - startCode) * 2;
          glyph = view.getUint16(glyphAt);
          if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
        }
        if (glyph !== 0) map.set(cp, glyph);
      }
    }
    // Symbol fonts (3,0) put their glyphs at U+F000 + the byte value.
    if (best.rank === 1) {
      for (let cp = 0x20; cp <= 0xff; cp++) {
        const glyph = map.get(0xf000 + cp);
        if (glyph !== undefined && !map.has(cp)) map.set(cp, glyph);
      }
    }
  }
  return (codePoint) => map.get(codePoint) ?? 0;
}

function readPostScriptName(view: DataView, name: TableEntry | undefined): string | undefined {
  if (!name) return undefined;
  const count = view.getUint16(name.offset + 2);
  const strings = name.offset + view.getUint16(name.offset + 4);
  for (let i = 0; i < count; i++) {
    const at = name.offset + 6 + i * 12;
    const platform = view.getUint16(at);
    const nameId = view.getUint16(at + 6);
    if (nameId !== 6) continue;
    const length = view.getUint16(at + 8);
    const offset = strings + view.getUint16(at + 10);
    let value = "";
    if (platform === 3 || platform === 0) {
      for (let c = 0; c + 1 < length; c += 2) value += String.fromCharCode(view.getUint16(offset + c));
    } else {
      for (let c = 0; c < length; c++) value += String.fromCharCode(view.getUint8(offset + c));
    }
    // PDF names allow only printable ASCII without delimiters.
    const clean = value.replace(/[^A-Za-z0-9\-_.]/g, "");
    if (clean) return clean.slice(0, 63);
  }
  return undefined;
}

interface SubsetSource {
  readonly numGlyphs: number;
  readonly glyphOffset: (glyph: number) => number;
  readonly glyf: TableEntry;
  readonly head: TableEntry;
  readonly wanted: Iterable<number>;
}

/** Tables a PDF viewer needs to draw glyphs by id. cmap, name and OS/2 are not used by CIDFontType2 fonts. */
const keptTables = ["cvt ", "fpgm", "hhea", "hmtx", "maxp", "prep"];

function writeSubset(bytes: Uint8Array, view: DataView, tables: Map<string, TableEntry>, source: SubsetSource): Uint8Array {
  const { numGlyphs, glyphOffset, glyf } = source;
  const used = new Set<number>([0]);
  const pending = [...source.wanted].filter((glyph) => glyph >= 0 && glyph < numGlyphs);
  while (pending.length > 0) {
    const glyph = pending.pop()!;
    if (used.has(glyph) && glyph !== 0) continue;
    used.add(glyph);
    const from = glyphOffset(glyph);
    const length = glyphOffset(glyph + 1) - from;
    if (length <= 0 || from + length > glyf.length) continue;
    for (const part of compositeParts(view, glyf.offset + from, length)) {
      if (part < numGlyphs && !used.has(part)) pending.push(part);
    }
  }

  let glyfLength = 0;
  for (const glyph of used) glyfLength += padTo4(Math.max(0, glyphOffset(glyph + 1) - glyphOffset(glyph)));
  const newGlyf = new Uint8Array(glyfLength);
  const newLoca = new Uint8Array((numGlyphs + 1) * 4);
  const locaView = new DataView(newLoca.buffer);
  let cursor = 0;
  for (let glyph = 0; glyph < numGlyphs; glyph++) {
    locaView.setUint32(glyph * 4, cursor);
    if (!used.has(glyph)) continue;
    const from = glyf.offset + glyphOffset(glyph);
    const length = Math.max(0, glyphOffset(glyph + 1) - glyphOffset(glyph));
    if (from + length > glyf.offset + glyf.length) continue;
    newGlyf.set(bytes.subarray(from, from + length), cursor);
    cursor += padTo4(length);
  }
  locaView.setUint32(numGlyphs * 4, cursor);

  const newHead = bytes.slice(source.head.offset, source.head.offset + source.head.length);
  const headView = new DataView(newHead.buffer);
  headView.setUint32(8, 0); // checkSumAdjustment, set below
  headView.setInt16(50, 1); // long loca offsets

  const out = new Map<string, Uint8Array>([
    ["glyf", newGlyf.subarray(0, cursor)],
    ["head", newHead],
    ["loca", newLoca],
  ]);
  for (const name of keptTables) {
    const entry = tables.get(name);
    if (entry) out.set(name, bytes.subarray(entry.offset, entry.offset + entry.length));
  }
  const font = writeSfnt(out);
  const adjustment = (0xb1b0afba - checksum(font)) >>> 0;
  const headAt = sfntTableOffset(font, "head");
  new DataView(font.buffer).setUint32(headAt + 8, adjustment);
  return font;
}

/** Glyph ids a composite glyph is built from; empty for simple glyphs. */
function compositeParts(view: DataView, at: number, length: number): number[] {
  if (length < 10 || view.getInt16(at) >= 0) return [];
  const parts: number[] = [];
  let p = at + 10;
  const end = at + length;
  for (;;) {
    if (p + 4 > end) break;
    const flags = view.getUint16(p);
    parts.push(view.getUint16(p + 2));
    p += 4 + (flags & 0x0001 ? 4 : 2);
    if (flags & 0x0008) p += 2;
    else if (flags & 0x0040) p += 4;
    else if (flags & 0x0080) p += 8;
    if (!(flags & 0x0020)) break;
  }
  return parts;
}

const padTo4 = (n: number) => (n + 3) & ~3;

function checksum(data: Uint8Array): number {
  const padded = data.length % 4 === 0 ? data : (() => {
    const copy = new Uint8Array(padTo4(data.length));
    copy.set(data);
    return copy;
  })();
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  let sum = 0;
  for (let i = 0; i < padded.length; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
  return sum;
}

function writeSfnt(tables: Map<string, Uint8Array>): Uint8Array {
  const names = [...tables.keys()].sort();
  const headerLength = 12 + names.length * 16;
  let total = headerLength;
  for (const name of names) total += padTo4(tables.get(name)!.length);
  const font = new Uint8Array(total);
  const view = new DataView(font.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(4, names.length);
  const power = 2 ** Math.floor(Math.log2(names.length));
  view.setUint16(6, power * 16);
  view.setUint16(8, Math.log2(power));
  view.setUint16(10, names.length * 16 - power * 16);
  let offset = headerLength;
  names.forEach((name, i) => {
    const data = tables.get(name)!;
    const at = 12 + i * 16;
    for (let c = 0; c < 4; c++) view.setUint8(at + c, name.charCodeAt(c));
    view.setUint32(at + 4, checksum(data));
    view.setUint32(at + 8, offset);
    view.setUint32(at + 12, data.length);
    font.set(data, offset);
    offset += padTo4(data.length);
  });
  return font;
}

function sfntTableOffset(font: Uint8Array, name: string): number {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const count = view.getUint16(4);
  for (let i = 0; i < count; i++) if (tag(font, 12 + i * 16) === name) return view.getUint32(12 + i * 16 + 8);
  throw new PdfFontError(`missing ${name}`);
}
