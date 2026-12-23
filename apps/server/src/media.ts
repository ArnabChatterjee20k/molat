// Which uploads a browser can play, told by their first bytes, and what each is served as.

/** The extension and type of each video and sound served. */
export const playableTypes: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
};

/** Pictures in the same kind of file as MP4: HEIC and AVIF. */
const pictureBrand = /^(?:hei|hev|mif|msf|avi)/;
/** How far into a WebM file its header names it. */
const webmHeaderLength = 64;

/** The extension of a video or sound, or null for anything else. Reads the first 64 bytes at most. */
export function playableExtensionOf(bytes: Uint8Array): string | null {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, webmHeaderLength)).toString("latin1");
  if (text.startsWith("ftyp", 4)) {
    const brand = text.slice(8, 12);
    if (brand.length < 4 || pictureBrand.test(brand)) return null;
    return brand === "qt  " ? "mov" : /^M4[AB]/.test(brand) ? "m4a" : "mp4";
  }
  if (text.startsWith("\x1a\x45\xdf\xa3")) return text.includes("webm") ? "webm" : null;
  if (text.startsWith("RIFF")) return text.startsWith("WAVE", 8) ? "wav" : null;
  if (text.startsWith("OggS")) return "ogg";
  if (text.startsWith("fLaC")) return "flac";
  if (text.startsWith("ID3")) return "mp3";
  const [first = 0, second = 0] = bytes;
  if (first !== 0xff) return null;
  // A frame of sound with no header before it: AAC, or MPEG layer 3 of a version that exists.
  if ((second & 0xf6) === 0xf0) return "aac";
  return (second & 0xe6) === 0xe2 && (second & 0x18) !== 0x08 ? "mp3" : null;
}
