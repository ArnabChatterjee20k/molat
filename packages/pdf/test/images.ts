// Test images: a small JPEG, and a PNG writer for every color type, bit depth and interlacing.
import { crc32, deflateSync } from "node:zlib";

/** A 32×16 RGB gradient JPEG. */
export const jpegBytes = Uint8Array.from(atob("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAQACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDhYdH/ANmtCHR/9mush0f/AGa0IdH/ANmuupmXmeNgs221OSh0f/Zq/Do/+zXWw6P/ALNX4dH/ANmvOqZl5n2mCzbbU//Z"), (c) => c.charCodeAt(0));

export interface PngSpec {
  readonly width: number;
  readonly height: number;
  readonly colorType: 0 | 2 | 3 | 4 | 6;
  readonly depth: 1 | 2 | 4 | 8 | 16;
  /** Samples of each pixel, row by row (palette index for color type 3). */
  readonly samples: (x: number, y: number) => readonly number[];
  readonly palette?: readonly number[];
  readonly transparency?: readonly number[];
  readonly isInterlaced?: boolean;
}

export function encodePng(spec: PngSpec): Uint8Array {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[spec.colorType];
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, spec.width);
  view.setUint32(4, spec.height);
  ihdr.set([spec.depth, spec.colorType, 0, 0, spec.isInterlaced ? 1 : 0], 8);
  const passes = spec.isInterlaced
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  const raw: number[] = [];
  passes.forEach(([x0, y0, dx, dy], pass) => {
    // Each pass is its own image: its first row has no row above.
    let previous: number[] = [];
    for (let y = y0!; y < spec.height; y += dy!) {
      const bits: number[] = [];
      for (let x = x0!; x < spec.width; x += dx!) {
        for (const sample of spec.samples(x, y)) {
          for (let b = spec.depth - 1; b >= 0; b--) bits.push((sample >> b) & 1);
        }
      }
      if (bits.length === 0) continue;
      // Rows cycle through all five filter types, so the decoder's unfiltering is exercised too.
      const row: number[] = [];
      for (let i = 0; i < bits.length; i += 8) row.push(bits.slice(i, i + 8).reduce((byte, bit, k) => byte | (bit << (7 - k)), 0));
      const filter = (y + pass) % 5;
      const bpp = Math.max(1, (channels * spec.depth) / 8);
      const up = previous.length === row.length ? previous : row.map(() => 0);
      const predict = (i: number): number => {
        const left = i >= bpp ? row[i - bpp]! : 0;
        const above = up[i]!;
        const upLeft = i >= bpp ? up[i - bpp]! : 0;
        if (filter === 1) return left;
        if (filter === 2) return above;
        if (filter === 3) return (left + above) >> 1;
        if (filter === 4) {
          const p = left + above - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - above);
          const pc = Math.abs(p - upLeft);
          return pa <= pb && pa <= pc ? left : pb <= pc ? above : upLeft;
        }
        return 0;
      };
      raw.push(filter, ...row.map((byte, i) => (byte - predict(i)) & 0xff));
      previous = row;
    }
  });
  const chunks = [chunk("IHDR", ihdr)];
  if (spec.palette) chunks.push(chunk("PLTE", Uint8Array.from(spec.palette)));
  if (spec.transparency) chunks.push(chunk("tRNS", Uint8Array.from(spec.transparency)));
  chunks.push(chunk("IDAT", new Uint8Array(deflateSync(Uint8Array.from(raw)))), chunk("IEND", new Uint8Array()));
  return concat([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
