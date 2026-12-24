// Reads the entries of a zip package that the caller needs, with limits that hold for hostile files.
// Directory lookup follows fflate's unzipSync byte for byte; inflating is done here, in small steps, so that no entry
// can decode past the size it declares.
import { Inflate } from "fflate";

export interface ZipLimits {
  /** Largest number of entries in the directory. */
  readonly maxEntries: number;
  /** Largest total size of the entries returned, in bytes. */
  readonly maxUnpackedBytes: number;
  /** Which entries to return, by name and the size they declare. */
  readonly isNeeded: (name: string, size: number) => boolean;
}

/** Why a package was refused: not a zip we can read, or past a limit. */
export class ZipError extends Error {
  readonly reason: "malformed" | "too_large";

  constructor(reason: "malformed" | "too_large", message: string) {
    super(message);
    this.reason = reason;
    this.name = "ZipError";
  }
}

const endSignature = 0x06054b50;
const zip64LocatorSignature = 0x07064b50;
const zip64EndSignature = 0x06064b50;
/** The end record sits in the last 22 bytes plus at most a 65 535-byte comment (fflate allows one byte more). */
const maxEndSearch = 65558;
/** Compressed bytes handed to the inflater at a time; one step can decode at most ~1032× this. */
const inflateStep = 4096;

const b2 = (d: Uint8Array, b: number) => (d[b]! | (d[b + 1]! << 8)) >>> 0;
const b4 = (d: Uint8Array, b: number) => (d[b]! | (d[b + 1]! << 8) | (d[b + 2]! << 16) | (d[b + 3]! << 24)) >>> 0;
const b8 = (d: Uint8Array, b: number) => b4(d, b) + b4(d, b + 4) * 4294967296;

/** The needed entries by name. A Map, so names like `constructor` or `__proto__` are only ever entries. */
export function readZip(data: Uint8Array, limits: ZipLimits): Map<string, Uint8Array> {
  const length = data.length;
  const malformed = (what: string) => new ZipError("malformed", what);
  const tooLarge = (what: string) => new ZipError("too_large", what);

  let end = length - 22;
  for (; end < 0 || b4(data, end) !== endSignature; --end) {
    if (end < 0 || length - end > maxEndSearch) throw malformed("No zip end record.");
  }
  let count = b2(data, end + 8);
  let offset = b4(data, end + 16);
  // Like fflate: a Zip64 locator right before the end record wins whenever it points at a Zip64 end record.
  if (end >= 20 && b4(data, end - 20) === zip64LocatorSignature) {
    const zip64End = b8(data, end - 12);
    if (zip64End + 56 <= length && b4(data, zip64End) === zip64EndSignature) {
      count = b4(data, zip64End + 32);
      offset = b8(data, zip64End + 48);
    }
  }
  if (count > limits.maxEntries) throw tooLarge(`More than ${limits.maxEntries} entries.`);

  // First the whole directory, so overlaps are refused before anything is inflated.
  const entries: { name: string; method: number; compressed: number; original: number; localHeader: number }[] = [];
  const localHeaders = new Set<number>();
  let compressedTotal = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > length) throw malformed("The central directory runs past the end of the file.");
    const method = b2(data, offset + 10);
    const nameLength = b2(data, offset + 28);
    const extraLength = b2(data, offset + 30);
    const nameStart = offset + 46;
    const extraStart = nameStart + nameLength;
    if (extraStart + extraLength > length) throw malformed("The central directory runs past the end of the file.");
    const name = decodeName(data.subarray(nameStart, extraStart), (b2(data, offset + 8) & 2048) !== 0);
    const sizes = zip64Sizes(data, extraStart, extraLength, b4(data, offset + 20), b4(data, offset + 24), b4(data, offset + 42));
    offset = extraStart + extraLength + b2(data, offset + 32);
    // Entries that do not overlap cannot add up to more than the file, and no two share a local header.
    compressedTotal += sizes.compressed;
    if (compressedTotal > length || localHeaders.has(sizes.localHeader)) throw tooLarge("Entries overlap.");
    localHeaders.add(sizes.localHeader);
    if (limits.isNeeded(name, sizes.original)) entries.push({ name, method, ...sizes });
  }

  const files = new Map<string, Uint8Array>();
  let unpackedTotal = 0;
  for (const entry of entries) {
    const { name, localHeader } = entry;
    if (localHeader + 30 > length) throw malformed(`${name}: local header past the end of the file.`);
    const start = localHeader + 30 + b2(data, localHeader + 26) + b2(data, localHeader + 28);
    if (start + entry.compressed > length) throw malformed(`${name}: data past the end of the file.`);
    const compressed = data.subarray(start, start + entry.compressed);
    if (entry.method === 0) {
      unpackedTotal += entry.compressed;
      if (unpackedTotal > limits.maxUnpackedBytes) throw tooLarge(`Unpacks to more than ${limits.maxUnpackedBytes} bytes.`);
      files.set(name, compressed.slice());
    } else if (entry.method === 8) {
      if (entry.original > entry.compressed * 1032) throw malformed(`${name}: declares more than deflate can produce.`);
      unpackedTotal += entry.original;
      if (unpackedTotal > limits.maxUnpackedBytes) throw tooLarge(`Unpacks to more than ${limits.maxUnpackedBytes} bytes.`);
      files.set(name, inflateWithin(compressed, entry.original, name));
    } else {
      throw malformed(`${name}: unsupported compression method ${entry.method}.`);
    }
  }
  return files;
}

function decodeName(bytes: Uint8Array, isUtf8: boolean): string {
  if (isUtf8) return new TextDecoder().decode(bytes);
  let name = "";
  for (const byte of bytes) name += String.fromCharCode(byte);
  return name;
}

/** 32-bit sizes and offset, replaced by their Zip64 extra-field values where set to 0xffffffff (same order as fflate). */
function zip64Sizes(data: Uint8Array, extraStart: number, extraLength: number, compressed: number, original: number, localHeader: number) {
  const isCompressedWide = compressed === 0xffffffff;
  const isOriginalWide = original === 0xffffffff;
  const isOffsetWide = localHeader === 0xffffffff;
  if (isCompressedWide || isOriginalWide || isOffsetWide) {
    const extraEnd = extraStart + extraLength;
    for (let at = extraStart; at + 4 < extraEnd; at += 4 + b2(data, at + 2)) {
      if (b2(data, at) === 1) {
        const field = at + 4;
        return {
          compressed: isCompressedWide ? b8(data, field + 8 * Number(isOriginalWide)) : compressed,
          original: isOriginalWide ? b8(data, field) : original,
          localHeader: isOffsetWide ? b8(data, field + 8 * (Number(isOriginalWide) + Number(isCompressedWide))) : localHeader,
        };
      }
    }
  }
  return { compressed, original, localHeader };
}

/** Inflates in small steps and stops as soon as the output passes the declared size. */
function inflateWithin(compressed: Uint8Array, declaredSize: number, name: string): Uint8Array {
  const out = new Uint8Array(declaredSize);
  let written = 0;
  const inflater = new Inflate((chunk) => {
    if (written + chunk.length > declaredSize) throw new ZipError("malformed", `${name}: unpacks to more than it declares.`);
    out.set(chunk, written);
    written += chunk.length;
  });
  if (compressed.length === 0) return out.subarray(0, 0);
  for (let at = 0; at < compressed.length; at += inflateStep) {
    const isLast = at + inflateStep >= compressed.length;
    inflater.push(compressed.subarray(at, at + inflateStep), isLast);
  }
  return written === declaredSize ? out : out.slice(0, written);
}
