// CFF outlines (the 'CFF ' table of .otf fonts): checking the table and writing a subset of its glyphs.
// Errors here are plain ones; the font reader turns them into PdfFontError with the font's label.
import { createPen, runCharString, type AccentedGlyph, type CharString, type CharStringRun, type Subroutines } from "./charstring.ts";

export interface CffOutlines {
  readonly numGlyphs: number;
  /**
   * A CID-keyed CFF font holding .notdef, `glyphs` and the subroutines they call. A glyph's CID is its glyph id in the
   * original font, whether that font was CID-keyed or name-keyed.
   */
  subset(glyphs: Iterable<number>): Uint8Array;
}

/** Object offsets of a CFF INDEX, counted from the start of the table: object `i` runs from `offsets[i]` to `offsets[i + 1]`. */
interface CffIndex {
  readonly offsets: Uint32Array;
  readonly end: number;
}

interface DictEntry {
  /** Whole-number operands; a real number reads as NaN because only offsets and sizes are used. */
  readonly operands: readonly number[];
  /** The operands and the operator as they are in the font. */
  readonly bytes: Uint8Array;
}

type Dict = ReadonlyMap<number, DictEntry>;

/** A Private DICT: the hint settings and local subroutines a group of glyphs shares. */
interface PrivateDict {
  readonly entries: Dict;
  readonly subroutines: Subroutines;
}

/** Operators that are two bytes (12 n) count from here. */
const escaped = 0x0c00;
const op = {
  fontBBox: 5,
  charset: 15,
  charStrings: 17,
  private: 18,
  subrs: 19,
  paintType: escaped + 5,
  charstringType: escaped + 6,
  fontMatrix: escaped + 7,
  strokeWidth: escaped + 8,
  ros: escaped + 30,
  cidCount: escaped + 34,
  fdArray: escaped + 36,
  fdSelect: escaped + 37,
} as const;

/** Hint settings and default widths, copied as they are. The Subrs offset is written anew. */
const copiedPrivateOperators = [6, 7, 8, 9, 10, 11, 20, 21, ...[9, 10, 11, 14, 17, 18, 19].map((n) => escaped + n)];

/** Real DICTs are a few hundred bytes; up to 256 Private DICTs may point at the same bytes. */
const maxDictLength = 16 * 1024;
const maxDictOperands = 48;
/** Charstring steps one subset may take, on top of `stepsPerByte` for each byte of the table. */
const baseSteps = 2_000_000;
const stepsPerByte = 4;
/** SIDs from here on are in the font's own String INDEX. */
const firstOwnSid = 391;
const noSubroutines = () => ({ offsets: new Uint32Array(1), called: new Set<number>() });

/** Reads and checks the parts of a CFF table every subset needs. Throws a plain Error on a damaged table. */
export function readCff(cff: Uint8Array, fontName: string): CffOutlines {
  if (cff.length < 4) throw new Error("the 'CFF ' table is cut short");
  if (cff[0] !== 1) throw new Error(`CFF version ${cff[0]} isn't supported`);
  // Every INDEX is counted once, so tables that point many times at the same bytes can't multiply the work.
  let indexBytes = 0;
  const indexAt = (at: number): CffIndex => {
    const index = readIndex(cff, at);
    indexBytes += index.end - at;
    if (indexBytes > cff.length) throw new Error("the 'CFF ' table's lists overlap");
    return index;
  };

  const names = indexAt(cff[2]!);
  const topDicts = indexAt(names.end);
  const strings = indexAt(topDicts.end);
  const globalOffsets = indexAt(strings.end).offsets;
  if (topDicts.offsets.length < 2) throw new Error("the 'CFF ' table has no font");
  const top = readDict(cff, topDicts.offsets[0]!, topDicts.offsets[1]!);
  if ((top.get(op.charstringType)?.operands[0] ?? 2) !== 2) throw new Error("only Type 2 charstrings are supported");
  const charStringOffsets = indexAt(offsetIn(top, op.charStrings, "glyphs")).offsets;
  const numGlyphs = charStringOffsets.length - 1;
  if (numGlyphs < 1 || numGlyphs > 0xffff) throw new Error("the 'CFF ' table has no usable glyphs");

  const isCidKeyed = top.has(op.ros);
  const fontDicts = isCidKeyed ? indexAt(offsetIn(top, op.fdArray, "font dictionaries")).offsets : undefined;
  if (fontDicts && (fontDicts.length < 2 || fontDicts.length > 257)) throw new Error("a CID-keyed font needs 1 to 256 font dictionaries");
  const fontDictOf = fontDicts ? readFdSelect(cff, offsetIn(top, op.fdSelect, "font dictionary choices"), numGlyphs) : () => 0;

  const localOffsets = new Map<number, Uint32Array>();
  const readPrivate = (dict: Dict, called: Map<number, Set<number>>): PrivateDict => {
    const [size, start] = dict.get(op.private)?.operands ?? [0, 0];
    if (!isOffset(size) || !isOffset(start) || start + size > cff.length) throw new Error("a Private DICT is outside the 'CFF ' table");
    const entries = readDict(cff, start, start + size);
    const relative = entries.get(op.subrs)?.operands[0];
    if (!relative) return { entries, subroutines: noSubroutines() };
    const at = start + relative;
    if (!isOffset(at)) throw new Error("local subroutines are outside the 'CFF ' table");
    let offsets = localOffsets.get(at);
    if (!offsets) localOffsets.set(at, (offsets = indexAt(at).offsets));
    let calls = called.get(at);
    if (!calls) called.set(at, (calls = new Set()));
    return { entries, subroutines: { offsets, called: calls } };
  };

  let glyphsBySid: ReadonlyMap<number, number> | undefined;
  const glyphOfCode = (code: number): number => {
    glyphsBySid ??= readGlyphsBySid(cff, top.get(op.charset)?.operands[0] ?? 0, numGlyphs);
    const glyph = glyphsBySid.get(standardSid(code));
    if (glyph === undefined) throw new Error("an accented glyph uses a letter the font doesn't have");
    return glyph;
  };

  return {
    numGlyphs,
    subset(wanted) {
      const glyphs = [...new Set([0, ...wanted])].filter((glyph) => glyph >= 0 && glyph < numGlyphs).sort((a, b) => a - b);
      let steps = baseSteps + stepsPerByte * cff.length;
      const spend = (count: number) => {
        steps -= count;
        if (steps < 0) throw new Error("the glyphs take too much work to read");
      };
      const global: Subroutines = { offsets: globalOffsets, called: new Set() };
      const called = new Map<number, Set<number>>();
      const privates = new Map<number, PrivateDict>();
      const privateOf = (fontDict: number): PrivateDict => {
        let found = privates.get(fontDict);
        if (!found) {
          if (fontDicts && fontDict >= fontDicts.length - 1) throw new Error("a glyph uses a font dictionary the font doesn't have");
          const dict = fontDicts ? readDict(cff, fontDicts[fontDict]!, fontDicts[fontDict + 1]!) : top;
          privates.set(fontDict, (found = readPrivate(dict, called)));
        }
        return found;
      };
      const charStringOf = (glyph: number, isolated = false): CharString => {
        const { subroutines } = privateOf(fontDictOf(glyph));
        // Outlines that are drawn into another glyph don't need their subroutines in the subset.
        const callable = (from: Subroutines): Subroutines => (isolated ? { offsets: from.offsets, called: new Set() } : from);
        return { bytes: cff, start: charStringOffsets[glyph]!, end: charStringOffsets[glyph + 1]!, global: callable(global), local: callable(subroutines) };
      };
      // CID-keyed fonts have no glyph names, so an accented glyph becomes one outline instead of naming its two parts.
      const drawAccented = (glyph: number, run: CharStringRun, accented: AccentedGlyph): Uint8Array => {
        if (isCidKeyed) throw new Error("a glyph of a CID-keyed font is made of named glyphs");
        const pen = createPen(run.width, spend);
        runCharString(charStringOf(glyph, true), spend, pen);
        for (const [code, x, y] of [[accented.baseCode, 0, 0], [accented.accentCode, accented.dx, accented.dy]] as const) {
          pen.setOrigin(x, y);
          if (runCharString(charStringOf(glyphOfCode(code), true), spend, pen).accented) throw new Error("an accented glyph is made of accented glyphs");
        }
        return pen.charString();
      };
      const charStrings = glyphs.map((glyph) => {
        const own = charStringOf(glyph);
        const run = runCharString(own, spend);
        if (run.accented) return drawAccented(glyph, run, run.accented);
        const bytes = cff.subarray(own.start, own.end);
        return run.hasEndchar ? bytes : Uint8Array.from([...bytes, 14]);
      });

      const kept = [...privates.keys()].sort((a, b) => a - b);
      const position = new Map(kept.map((fontDict, i) => [fontDict, i]));
      return writeCff({
        fontName,
        top,
        glyphs,
        charStrings,
        globalSubroutines: keepCalled(cff, global),
        fontDicts: kept.map((fontDict) => ({
          matrix: fontDicts ? readDict(cff, fontDicts[fontDict]!, fontDicts[fontDict + 1]!).get(op.fontMatrix) : undefined,
          private: privates.get(fontDict)!,
        })),
        fontDictOf: glyphs.map((glyph) => position.get(fontDictOf(glyph))!),
        cff,
      });
    },
  };
}

const isOffset = (value: number | undefined): value is number => Number.isInteger(value) && value! >= 0;

function offsetIn(dict: Dict, operator: number, what: string): number {
  const offset = dict.get(operator)?.operands[0];
  if (!isOffset(offset) || offset === 0) throw new Error(`the 'CFF ' table doesn't say where its ${what} are`);
  return offset;
}

function readIndex(cff: Uint8Array, at: number): CffIndex {
  if (at + 2 > cff.length) throw new Error("a list is outside the 'CFF ' table");
  const count = (cff[at]! << 8) | cff[at + 1]!;
  if (count === 0) return { offsets: Uint32Array.of(at + 2), end: at + 2 };
  const offsetSize = cff[at + 2]!;
  if (!(offsetSize >= 1 && offsetSize <= 4)) throw new Error("a list in the 'CFF ' table is damaged");
  const base = at + 2 + (count + 1) * offsetSize; // offsets count from the byte before the objects
  if (base + 1 > cff.length) throw new Error("a list runs past the end of the 'CFF ' table");
  const offsets = new Uint32Array(count + 1);
  let previous = 1;
  for (let i = 0, p = at + 3; i <= count; i++) {
    let offset = 0;
    for (let b = 0; b < offsetSize; b++) offset = offset * 256 + cff[p++]!;
    if ((i === 0 && offset !== 1) || offset < previous || base + offset > cff.length) throw new Error("a list in the 'CFF ' table has offsets out of order or out of range");
    offsets[i] = base + offset;
    previous = offset;
  }
  return { offsets, end: base + previous };
}

function readDict(cff: Uint8Array, start: number, end: number): Dict {
  if (end - start > maxDictLength) throw new Error("a DICT in the 'CFF ' table is too long");
  const entries = new Map<number, DictEntry>();
  let operands: number[] = [];
  let entryStart = start;
  let at = start;
  while (at < end) {
    const byte = cff[at++]!;
    if (byte <= 21) {
      const operator = byte === 12 ? escaped + (at < end ? cff[at++]! : 0xff) : byte;
      entries.set(operator, { operands, bytes: cff.subarray(entryStart, at) });
      operands = [];
      entryStart = at;
      continue;
    }
    if (operands.length >= maxDictOperands) throw new Error("a DICT in the 'CFF ' table has too many operands");
    if (byte >= 32 && byte <= 246) operands.push(byte - 139);
    else if (byte >= 247 && byte <= 250) operands.push((byte - 247) * 256 + cff[at++]! + 108);
    else if (byte >= 251 && byte <= 254) operands.push(-(byte - 251) * 256 - cff[at++]! - 108);
    else if (byte === 28) {
      operands.push(((cff[at]! << 24) >> 16) | cff[at + 1]!);
      at += 2;
    } else if (byte === 29) {
      operands.push((cff[at]! << 24) | (cff[at + 1]! << 16) | (cff[at + 2]! << 8) | cff[at + 3]!);
      at += 4;
    } else if (byte === 30) {
      // A real number: pairs of decimal digits until a half-byte of 15.
      while (at < end && (cff[at]! & 0x0f) !== 0x0f && cff[at]! >> 4 !== 0x0f) at++;
      at++;
      operands.push(NaN);
    } else throw new Error("a DICT in the 'CFF ' table is damaged");
    if (at > end) throw new Error("a DICT in the 'CFF ' table is cut short");
  }
  return entries;
}

/** Glyph id → font dictionary, from an FDSelect of format 0 (one byte per glyph) or 3 (ranges). */
function readFdSelect(cff: Uint8Array, at: number, numGlyphs: number): (glyph: number) => number {
  const format = cff[at];
  if (format === 0) {
    if (at + 1 + numGlyphs > cff.length) throw new Error("the font dictionary choices run past the end of the 'CFF ' table");
    return (glyph) => cff[at + 1 + glyph]!;
  }
  if (format !== 3) throw new Error("the font dictionary choices are damaged");
  const u16 = (p: number) => (cff[p]! << 8) | cff[p + 1]!;
  const rangeCount = u16(at + 1);
  if (at + 5 + rangeCount * 3 > cff.length) throw new Error("the font dictionary choices run past the end of the 'CFF ' table");
  const choices = new Uint8Array(numGlyphs);
  let next = 0;
  for (let i = 0; i < rangeCount; i++) {
    const range = at + 3 + i * 3;
    const first = u16(range);
    const last = Math.min(u16(range + 3), numGlyphs);
    if (first !== next || last <= first) throw new Error("the font dictionary choices are damaged");
    choices.fill(cff[range + 2]!, first, last);
    next = last;
  }
  if (next !== numGlyphs) throw new Error("the font dictionary choices don't cover every glyph");
  return (glyph) => choices[glyph]!;
}

/** Glyph name (as an SID) → glyph id, for a name-keyed font. */
function readGlyphsBySid(cff: Uint8Array, charset: number, numGlyphs: number): ReadonlyMap<number, number> {
  const glyphs = new Map<number, number>();
  if (charset === 0) {
    // ISOAdobe: glyph ids are SIDs.
    for (let glyph = 1; glyph < Math.min(numGlyphs, 229); glyph++) glyphs.set(glyph, glyph);
    return glyphs;
  }
  // The two predefined Expert charsets hold no plain letters, so no accented glyph can use them.
  if (charset <= 2) return glyphs;
  const format = cff[charset];
  if (format === undefined || format > 2) throw new Error("the glyph names are damaged");
  const entryLength = 2 + format;
  for (let glyph = 1, at = charset + 1; glyph < numGlyphs; at += entryLength) {
    if (at + entryLength > cff.length) throw new Error("the glyph names run past the end of the 'CFF ' table");
    const first = (cff[at]! << 8) | cff[at + 1]!;
    const more = format === 0 ? 0 : format === 1 ? cff[at + 2]! : (cff[at + 2]! << 8) | cff[at + 3]!;
    for (let i = 0; i <= more && glyph < numGlyphs; i++, glyph++) if (!glyphs.has(first + i)) glyphs.set(first + i, glyph);
  }
  return glyphs;
}

/** First code of each unbroken run of StandardEncoding, with the SID it stands for and the run's length. */
const standardEncodingRuns = [
  [32, 1, 95], [161, 96, 15], [177, 111, 4], [182, 115, 8], [191, 123, 1], [193, 124, 8], [202, 132, 2], [205, 134, 4],
  [225, 138, 1], [227, 139, 1], [232, 140, 4], [241, 144, 1], [245, 145, 1], [248, 146, 4],
] as const;

/** The SID of a StandardEncoding character, or 0 (.notdef). */
function standardSid(code: number): number {
  for (const [first, sid, length] of standardEncodingRuns) if (code >= first && code < first + length) return sid + code - first;
  return 0;
}

const nothing = new Uint8Array();

/** Subroutines by their original numbers, with the ones no kept glyph calls left empty. */
function keepCalled(cff: Uint8Array, { offsets, called }: Subroutines): Uint8Array[] {
  // Calls are numbered from the middle of the list, so its length has to stay. With no calls it can go.
  if (called.size === 0) return [];
  return Array.from({ length: offsets.length - 1 }, (_, i) => (called.has(i) ? cff.subarray(offsets[i]!, offsets[i + 1]!) : nothing));
}

interface CffParts {
  readonly cff: Uint8Array;
  readonly fontName: string;
  readonly top: Dict;
  /** Original glyph ids, .notdef first. */
  readonly glyphs: readonly number[];
  readonly charStrings: readonly Uint8Array[];
  readonly globalSubroutines: readonly Uint8Array[];
  readonly fontDicts: readonly { readonly matrix: DictEntry | undefined; readonly private: PrivateDict }[];
  /** For each of `glyphs`, its place in `fontDicts`. */
  readonly fontDictOf: readonly number[];
}

function writeCff(parts: CffParts): Uint8Array {
  const { top, glyphs, fontDicts } = parts;
  const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
  const before = concat([Uint8Array.of(1, 0, 4, 4), writeIndex([ascii(parts.fontName)])]);
  const after = concat([writeIndex([ascii("Adobe"), ascii("Identity")]), writeIndex(parts.globalSubroutines)]);

  const charset = new Uint8Array(1 + (glyphs.length - 1) * 2); // format 0: the CID of each glyph after .notdef
  glyphs.slice(1).forEach((glyph, i) => charset.set([glyph >> 8, glyph & 0xff], 1 + i * 2));
  const fdSelect = Uint8Array.from([0, ...parts.fontDictOf]);
  const charStrings = writeIndex(parts.charStrings);

  const copied = [op.fontMatrix, op.fontBBox, op.paintType, op.strokeWidth].flatMap((operator) => {
    const entry = top.get(operator);
    const expected = operator === op.fontMatrix ? 6 : operator === op.fontBBox ? 4 : 1;
    return entry && entry.operands.length === expected ? [entry.bytes] : [];
  });
  // Offsets always take five bytes, so the lengths are known before the offsets are.
  const topDict = (charsetAt: number, fdSelectAt: number, charStringsAt: number, fdArrayAt: number) =>
    writeIndex([
      concat([
        dictEntry(op.ros, firstOwnSid, firstOwnSid + 1, 0), // must come first
        ...copied,
        dictEntry(op.cidCount, glyphs[glyphs.length - 1]! + 1),
        dictEntry(op.charset, charsetAt),
        dictEntry(op.fdSelect, fdSelectAt),
        dictEntry(op.charStrings, charStringsAt),
        dictEntry(op.fdArray, fdArrayAt),
      ]),
    ]);
  const charsetAt = before.length + topDict(0, 0, 0, 0).length + after.length;
  const fdSelectAt = charsetAt + charset.length;
  const charStringsAt = fdSelectAt + fdSelect.length;
  const fdArrayAt = charStringsAt + charStrings.length;

  const privates = fontDicts.map(({ private: { entries } }) => concat(copiedPrivateOperators.flatMap((operator) => entries.get(operator)?.bytes ?? [])));
  const subrsEntryLength = dictEntry(op.subrs, 0).length;
  const hasSubroutines = fontDicts.map((dict) => dict.private.subroutines.called.size > 0);
  const privateSizes = privates.map((bytes, i) => bytes.length + (hasSubroutines[i] ? subrsEntryLength : 0));
  const fdArray = (privatesAt: number) => {
    let at = privatesAt;
    return writeIndex(
      fontDicts.map(({ matrix }, i) => {
        const dict = concat([matrix?.operands.length === 6 ? matrix.bytes : nothing, dictEntry(op.private, privateSizes[i]!, at)]);
        at += privateSizes[i]!;
        return dict;
      }),
    );
  };
  const privatesAt = fdArrayAt + fdArray(0).length;

  // Font dictionaries that share subroutines in the original share them here too.
  let subrsEnd = privatesAt + privateSizes.reduce((sum, size) => sum + size, 0);
  const subrsAt = new Map<Set<number>, number>();
  const subrs: Uint8Array[] = [];
  let privateAt = privatesAt;
  const finishedPrivates = privates.map((bytes, i) => {
    const start = privateAt;
    privateAt += privateSizes[i]!;
    if (!hasSubroutines[i]) return bytes;
    const { subroutines } = fontDicts[i]!.private;
    if (!subrsAt.has(subroutines.called)) {
      const index = writeIndex(keepCalled(parts.cff, subroutines));
      subrsAt.set(subroutines.called, subrsEnd);
      subrs.push(index);
      subrsEnd += index.length;
    }
    return concat([bytes, dictEntry(op.subrs, subrsAt.get(subroutines.called)! - start)]);
  });
  return concat([before, topDict(charsetAt, fdSelectAt, charStringsAt, fdArrayAt), after, charset, fdSelect, charStrings, fdArray(privatesAt), ...finishedPrivates, ...subrs]);
}

function dictEntry(operator: number, ...operands: readonly number[]): Uint8Array {
  const bytes = operands.flatMap((value) => [29, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
  return Uint8Array.from([...bytes, ...(operator >= escaped ? [12, operator - escaped] : [operator])]);
}

function writeIndex(objects: readonly Uint8Array[]): Uint8Array {
  if (objects.length === 0) return new Uint8Array(2);
  const total = objects.reduce((sum, object) => sum + object.length, 0);
  const offsetSize = total + 1 < 0x100 ? 1 : total + 1 < 0x10000 ? 2 : total + 1 < 0x1000000 ? 3 : 4;
  const base = 2 + (objects.length + 1) * offsetSize;
  const out = new Uint8Array(base + 1 + total);
  out.set([objects.length >> 8, objects.length & 0xff, offsetSize]);
  let offset = 1;
  let at = 3;
  const writeOffset = () => {
    for (let shift = (offsetSize - 1) * 8; shift >= 0; shift -= 8) out[at++] = (offset >>> shift) & 0xff;
  };
  writeOffset();
  for (const object of objects) {
    out.set(object, base + offset);
    offset += object.length;
    writeOffset();
  }
  return out;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
