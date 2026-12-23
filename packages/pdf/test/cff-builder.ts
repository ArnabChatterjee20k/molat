// Builds small 'CFF ' tables for tests, byte by byte, so tests need no font files with licenses of their own.
import { concat } from "./font-builder.ts";

const operators = {
  hstem: [1], vstem: [3], vmoveto: [4], rlineto: [5], hlineto: [6], vlineto: [7], rrcurveto: [8], callsubr: [10], return: [11],
  endchar: [14], hstemhm: [18], hintmask: [19], cntrmask: [20], rmoveto: [21], hmoveto: [22], vstemhm: [23], rcurveline: [24], rlinecurve: [25],
  vvcurveto: [26], hhcurveto: [27], callgsubr: [29], vhcurveto: [30], hvcurveto: [31],
  add: [12, 10], sub: [12, 11], div: [12, 12], neg: [12, 14], drop: [12, 18], put: [12, 20], get: [12, 21], mul: [12, 24], dup: [12, 27],
  exch: [12, 28], index: [12, 29], roll: [12, 30], hflex: [12, 34], flex: [12, 35], hflex1: [12, 36], flex1: [12, 37],
} as const;

export type CharStringToken = number | keyof typeof operators | { readonly raw: readonly number[] };

/** A charstring written as its tokens: `charString(100, 0, "rmoveto", 50, "hlineto", "endchar")`. */
export function charString(...tokens: readonly CharStringToken[]): Uint8Array {
  return Uint8Array.from(
    tokens.flatMap((token): readonly number[] => {
      if (typeof token === "string") return operators[token];
      if (typeof token === "object") return token.raw;
      if (!Number.isInteger(token)) return [255, ...int32(Math.round(token * 65536))];
      if (token >= -107 && token <= 107) return [token + 139];
      if (token >= 108 && token <= 1131) return [247 + ((token - 108) >> 8), (token - 108) & 0xff];
      if (token <= -108 && token >= -1131) return [251 + ((-token - 108) >> 8), (-token - 108) & 0xff];
      return [28, (token >> 8) & 0xff, token & 0xff];
    }),
  );
}

const int32 = (value: number) => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];

export interface TestPrivate {
  readonly defaultWidth?: number;
  readonly nominalWidth?: number;
  readonly subrs?: readonly Uint8Array[];
}

export interface TestCffSpec {
  /** One per glyph, .notdef first. */
  readonly charStrings: readonly Uint8Array[];
  readonly globalSubrs?: readonly Uint8Array[];
  /** Name-keyed: the SID of each glyph after .notdef. CID-keyed (more than one of `privates`, or `fontDictOf`): its CID. */
  readonly charset: readonly number[];
  readonly privates: readonly TestPrivate[];
  /** Makes the font CID-keyed: the font dictionary of each glyph, .notdef included. */
  readonly fontDictOf?: readonly number[];
  /** Extra Top DICT bytes. */
  readonly topDict?: Uint8Array;
}

/** A DICT entry whose operands each take five bytes. */
export const dictEntry = (operator: readonly number[], ...operands: readonly number[]) => Uint8Array.from([...operands.flatMap((value) => [29, ...int32(value)]), ...operator]);

export function indexOf(objects: readonly Uint8Array[]): Uint8Array {
  if (objects.length === 0) return new Uint8Array(2);
  const header = [objects.length >> 8, objects.length & 0xff, 4];
  const offsets: number[] = [];
  let offset = 1;
  for (const object of [...objects, new Uint8Array()]) {
    for (const byte of int32(offset)) offsets.push(byte);
    offset += object.length;
  }
  return concat([Uint8Array.from(header), Uint8Array.from(offsets), ...objects]);
}

export function buildCff(spec: TestCffSpec): Uint8Array {
  const isCidKeyed = spec.fontDictOf !== undefined;
  const ascii = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));
  const strings = indexOf([ascii("Adobe"), ascii("Identity")]);
  const head = concat([Uint8Array.of(1, 0, 4, 4), indexOf([ascii("Test")])]);
  const globals = indexOf(spec.globalSubrs ?? []);
  const charset = Uint8Array.from([0, ...spec.charset.flatMap((id) => [id >> 8, id & 0xff])]);
  const fdSelect = Uint8Array.from([0, ...(spec.fontDictOf ?? [])]);
  const charStrings = indexOf(spec.charStrings);
  const privates = spec.privates.map(({ defaultWidth = 0, nominalWidth = 0, subrs }) => {
    const widths = concat([dictEntry([20], defaultWidth), dictEntry([21], nominalWidth)]);
    if (!subrs) return { size: widths.length, bytes: widths };
    const size = widths.length + 6;
    return { size, bytes: concat([widths, dictEntry([19], size), indexOf(subrs)]) };
  });

  const layout = (topLength: number, fontDictsLength: number) => {
    const charsetAt = head.length + topLength + strings.length + globals.length;
    const fdSelectAt = charsetAt + charset.length;
    const charStringsAt = fdSelectAt + fdSelect.length;
    const fontDictsAt = charStringsAt + charStrings.length;
    let at = fontDictsAt + fontDictsLength;
    const privateEntries = privates.map(({ size, bytes }) => {
      const entry = dictEntry([18], size, at);
      at += bytes.length;
      return entry;
    });
    const fontDicts = isCidKeyed ? indexOf(privateEntries) : new Uint8Array();
    const top = indexOf([
      concat([
        ...(isCidKeyed ? [dictEntry([12, 30], 391, 392, 0)] : []),
        spec.topDict ?? new Uint8Array(),
        dictEntry([15], charsetAt),
        dictEntry([17], charStringsAt),
        ...(isCidKeyed ? [dictEntry([12, 36], fontDictsAt), dictEntry([12, 37], fdSelectAt)] : [privateEntries[0]!]),
      ]),
    ]);
    return { top, fontDicts };
  };
  const sizes = layout(0, 0);
  const { top, fontDicts } = layout(sizes.top.length, sizes.fontDicts.length);
  return concat([head, top, strings, globals, charset, fdSelect, charStrings, fontDicts, ...privates.map(({ bytes }) => bytes)]);
}

/** Object `i` of every INDEX, read back from a CFF table. */
export function readIndexAt(cff: Uint8Array, at: number): { objects: Uint8Array[]; end: number } {
  const count = (cff[at]! << 8) | cff[at + 1]!;
  if (count === 0) return { objects: [], end: at + 2 };
  const size = cff[at + 2]!;
  const offset = (i: number) => cff.subarray(at + 3 + i * size, at + 3 + (i + 1) * size).reduce((sum, byte) => sum * 256 + byte, 0);
  const base = at + 2 + (count + 1) * size;
  return { objects: Array.from({ length: count }, (_, i) => cff.slice(base + offset(i), base + offset(i + 1))), end: base + offset(count) };
}
