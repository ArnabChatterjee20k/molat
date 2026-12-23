// Builds small TrueType fonts for tests: each glyph is a box, so tests need no font files with licenses of their own.

export interface TestGlyph {
  /** Characters mapped to this glyph. */
  readonly chars: string;
  readonly advance: number;
  /** Builds this glyph from other glyphs (by id) instead of drawing a box. */
  readonly parts?: readonly number[];
}

export interface TestFontSpec {
  readonly name: string;
  /** Glyph 1 onward; glyph 0 (.notdef) is added. */
  readonly glyphs: readonly TestGlyph[];
  /** OS/2 embedding bits; 0 is installable. */
  readonly fsType?: number;
  readonly unitsPerEm?: number;
  /** Replaces the format 12 subtable's groups: [first code point, last code point, first glyph]. */
  readonly cmapGroups?: readonly (readonly [number, number, number])[];
  /** A 'CFF ' table to use for the outlines instead of the boxes; `glyphs` then only gives characters and widths. */
  readonly cff?: Uint8Array;
}

/** Printable ASCII, one glyph each, 500 units wide (space 250). */
export function asciiGlyphs(): TestGlyph[] {
  const glyphs: TestGlyph[] = [];
  for (let cp = 0x20; cp <= 0x7e; cp++) glyphs.push({ chars: String.fromCharCode(cp), advance: cp === 0x20 ? 250 : 500 });
  return glyphs;
}

export function buildTestFont(spec: TestFontSpec): Uint8Array {
  const unitsPerEm = spec.unitsPerEm ?? 1000;
  const glyphs: TestGlyph[] = [{ chars: "", advance: 500 }, ...spec.glyphs];
  const glyphData = glyphs.map((glyph, id) => (glyph.parts ? compositeGlyph(glyph.parts) : id === 0 || glyph.chars !== " " ? boxGlyph(glyph.advance) : new Uint8Array()));

  const loca = new DataView(new ArrayBuffer((glyphs.length + 1) * 4));
  let offset = 0;
  glyphData.forEach((data, id) => {
    loca.setUint32(id * 4, offset);
    offset += pad(data.length);
  });
  loca.setUint32(glyphs.length * 4, offset);
  const glyf = new Uint8Array(offset);
  offset = 0;
  for (const data of glyphData) {
    glyf.set(data, offset);
    offset += pad(data.length);
  }

  const head = new DataView(new ArrayBuffer(54));
  head.setUint32(0, 0x00010000);
  head.setUint32(12, 0x5f0f3cf5);
  head.setUint16(18, unitsPerEm);
  head.setInt16(36, 0);
  head.setInt16(38, -200);
  head.setInt16(40, 1000);
  head.setInt16(42, 800);
  head.setInt16(50, 1);

  const hhea = new DataView(new ArrayBuffer(36));
  hhea.setUint32(0, 0x00010000);
  hhea.setInt16(4, 800);
  hhea.setInt16(6, -200);
  hhea.setUint16(10, 1000);
  hhea.setUint16(34, glyphs.length);

  const maxp = new DataView(new ArrayBuffer(32));
  maxp.setUint32(0, 0x00010000);
  maxp.setUint16(4, glyphs.length);
  maxp.setUint16(6, 64);
  maxp.setUint16(8, 4);
  maxp.setUint16(10, 64);
  maxp.setUint16(12, 4);
  maxp.setUint16(14, 2);
  maxp.setUint16(28, 4);
  maxp.setUint16(30, 2);

  const hmtx = new DataView(new ArrayBuffer(glyphs.length * 4));
  glyphs.forEach((glyph, id) => hmtx.setUint16(id * 4, glyph.advance));

  const os2 = new DataView(new ArrayBuffer(96));
  os2.setUint16(0, 4);
  os2.setUint16(4, 400);
  os2.setUint16(6, 5);
  os2.setUint16(8, spec.fsType ?? 0);
  os2.setInt16(68, 800);
  os2.setInt16(70, -200);
  os2.setUint16(74, 1000);
  os2.setUint16(76, 200);
  os2.setInt16(88, 700);

  const post = new DataView(new ArrayBuffer(32));
  post.setUint32(0, 0x00030000);

  const mapping = new Map<number, number>();
  glyphs.forEach((glyph, id) => {
    for (const char of glyph.chars) mapping.set(char.codePointAt(0)!, id);
  });

  const tables: Record<string, Uint8Array> = {
    "OS/2": bytesOf(os2),
    cmap: cmapTable(mapping, spec.cmapGroups),
    ...(spec.cff ? { "CFF ": spec.cff } : { glyf, loca: bytesOf(loca) }),
    head: bytesOf(head),
    hhea: bytesOf(hhea),
    hmtx: bytesOf(hmtx),
    maxp: bytesOf(maxp),
    name: nameTable(spec.name),
    post: bytesOf(post),
  };
  return sfnt(tables, spec.cff ? 0x4f54544f : 0x00010000);
}

const pad = (n: number) => (n + 3) & ~3;
const bytesOf = (view: DataView) => new Uint8Array(view.buffer);

function boxGlyph(advance: number): Uint8Array {
  const view = new DataView(new ArrayBuffer(10 + 2 + 2 + 4 + 8 + 8));
  const right = Math.max(advance - 50, 60);
  view.setInt16(0, 1);
  view.setInt16(2, 50);
  view.setInt16(4, 0);
  view.setInt16(6, right);
  view.setInt16(8, 700);
  view.setUint16(10, 3); // last point of the contour
  view.setUint16(12, 0); // no instructions
  for (let i = 0; i < 4; i++) view.setUint8(14 + i, 0x01); // on-curve, 16-bit deltas
  // Corners (50,0) (right,0) (right,700) (50,700), as deltas from the previous point.
  [50, right - 50, 0, 50 - right].forEach((dx, i) => view.setInt16(18 + i * 2, dx));
  [0, 0, 700, 0].forEach((dy, i) => view.setInt16(26 + i * 2, dy));
  return bytesOf(view);
}

function compositeGlyph(parts: readonly number[]): Uint8Array {
  const view = new DataView(new ArrayBuffer(10 + parts.length * 8));
  view.setInt16(0, -1);
  view.setInt16(2, 0);
  view.setInt16(4, 0);
  view.setInt16(6, 500);
  view.setInt16(8, 900);
  parts.forEach((part, i) => {
    const at = 10 + i * 8;
    const more = i < parts.length - 1 ? 0x0020 : 0;
    view.setUint16(at, 0x0001 | 0x0002 | more); // 16-bit x/y offsets
    view.setUint16(at + 2, part);
    view.setInt16(at + 4, 0);
    view.setInt16(at + 6, i * 100);
  });
  return bytesOf(view);
}

/** A cmap with a format 4 subtable for the BMP and a format 12 subtable for everything. */
function cmapTable(mapping: Map<number, number>, groups?: TestFontSpec["cmapGroups"]): Uint8Array {
  const entries = [...mapping].sort(([a], [b]) => a - b);
  const groupList = groups ?? entries.map(([cp, glyph]) => [cp, cp, glyph] as const);
  const bmp = entries.filter(([cp]) => cp <= 0xfffe);
  const segments = [...bmp.map(([cp, glyph]) => ({ start: cp, end: cp, delta: (glyph - cp) & 0xffff })), { start: 0xffff, end: 0xffff, delta: 1 }];
  const segCount = segments.length;
  const format4 = new DataView(new ArrayBuffer(16 + segCount * 8));
  format4.setUint16(0, 4);
  format4.setUint16(2, format4.byteLength);
  format4.setUint16(6, segCount * 2);
  segments.forEach((segment, i) => {
    format4.setUint16(14 + i * 2, segment.end);
    format4.setUint16(16 + segCount * 2 + i * 2, segment.start);
    format4.setUint16(16 + segCount * 4 + i * 2, segment.delta);
    format4.setUint16(16 + segCount * 6 + i * 2, 0);
  });
  const format12 = new DataView(new ArrayBuffer(16 + groupList.length * 12));
  format12.setUint16(0, 12);
  format12.setUint32(4, format12.byteLength);
  format12.setUint32(12, groupList.length);
  groupList.forEach(([first, last, glyph], i) => {
    format12.setUint32(16 + i * 12, first);
    format12.setUint32(20 + i * 12, last);
    format12.setUint32(24 + i * 12, glyph);
  });
  const header = new DataView(new ArrayBuffer(4 + 2 * 8));
  header.setUint16(2, 2);
  header.setUint16(4, 3);
  header.setUint16(6, 1);
  header.setUint32(8, 20);
  header.setUint16(12, 3);
  header.setUint16(14, 10);
  header.setUint32(16, 20 + format4.byteLength);
  return concat([bytesOf(header), bytesOf(format4), bytesOf(format12)]);
}

function nameTable(postScriptName: string): Uint8Array {
  const value = new Uint8Array(postScriptName.length * 2);
  const valueView = new DataView(value.buffer);
  for (let i = 0; i < postScriptName.length; i++) valueView.setUint16(i * 2, postScriptName.charCodeAt(i));
  const header = new DataView(new ArrayBuffer(6 + 12));
  header.setUint16(2, 1);
  header.setUint16(4, 18);
  header.setUint16(6, 3);
  header.setUint16(8, 1);
  header.setUint16(10, 0x409);
  header.setUint16(12, 6);
  header.setUint16(14, value.length);
  header.setUint16(16, 0);
  return concat([bytesOf(header), value]);
}

function sfnt(tables: Record<string, Uint8Array>, version: number): Uint8Array {
  const names = Object.keys(tables).sort();
  const header = new DataView(new ArrayBuffer(12 + names.length * 16));
  header.setUint32(0, version);
  header.setUint16(4, names.length);
  let offset = header.byteLength;
  const parts: Uint8Array[] = [bytesOf(header)];
  names.forEach((name, i) => {
    const data = tables[name]!;
    for (let c = 0; c < 4; c++) header.setUint8(12 + i * 16 + c, name.charCodeAt(c));
    header.setUint32(12 + i * 16 + 8, offset);
    header.setUint32(12 + i * 16 + 12, data.length);
    const padded = new Uint8Array(pad(data.length));
    padded.set(data);
    parts.push(padded);
    offset += padded.length;
  });
  return concat(parts);
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
