import { describe, expect, it } from "vitest";
import { type PdfImage, decodeImage, fromDataUrl } from "../src/image.ts";
import { encodePng, jpegBytes } from "./images.ts";

const pixels = async (bytes: Uint8Array) => {
  // Decoded even when the export would copy the PNG's data as it is, so the decoder itself is tested.
  const image = await decodeImage(bytes, true);
  if (!image || image.kind !== "pixels") throw new Error("expected decoded pixels");
  return image;
};

/** What a PDF reader draws for each pixel, as 8-bit gray or RGB: packed samples unpacked, palettes looked up. */
function drawn(image: Extract<PdfImage, { kind: "pixels" }>): number[] {
  const { width, height, bitsPerComponent: bits, samples, palette, components } = image;
  const stride = Math.ceil((width * components * bits) / 8);
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < width * components; i++) {
      const bit = i * bits;
      const value = (samples[y * stride + (bit >> 3)]! >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
      if (palette) out.push(palette[value * 3]!, palette[value * 3 + 1]!, palette[value * 3 + 2]!);
      else out.push(Math.round((value * 255) / ((1 << bits) - 1)));
    }
  }
  return out;
}

describe("decodeImage", () => {
  it("reads 8-bit RGB", async () => {
    const image = await pixels(encodePng({ width: 3, height: 2, colorType: 2, depth: 8, samples: (x, y) => [x * 10, y * 20, 7] }));
    expect(image).toMatchObject({ width: 3, height: 2, components: 3, alpha: null });
    expect([...image.samples]).toEqual([0, 0, 7, 10, 0, 7, 20, 0, 7, 0, 20, 7, 10, 20, 7, 20, 20, 7]);
  });

  it("splits RGBA into color and an alpha mask", async () => {
    const image = await pixels(encodePng({ width: 2, height: 1, colorType: 6, depth: 8, samples: (x) => [255, 0, 0, x === 0 ? 255 : 64] }));
    expect([...image.samples]).toEqual([255, 0, 0, 255, 0, 0]);
    expect([...image.alpha!]).toEqual([255, 64]);
  });

  it("drops an alpha channel that is fully opaque", async () => {
    const image = await pixels(encodePng({ width: 2, height: 2, colorType: 4, depth: 8, samples: () => [128, 255] }));
    expect(image).toMatchObject({ components: 1, alpha: null });
  });

  it("expands a palette with transparency", async () => {
    const image = await pixels(
      encodePng({ width: 3, height: 1, colorType: 3, depth: 2, samples: (x) => [x], palette: [255, 0, 0, 0, 255, 0, 0, 0, 255], transparency: [255, 0] }),
    );
    // Written as 2-bit indices into the palette, not expanded.
    expect(image).toMatchObject({ bitsPerComponent: 2, components: 1 });
    expect(drawn(image)).toEqual([255, 0, 0, 0, 255, 0, 0, 0, 255]);
    expect([...image.alpha!]).toEqual([255, 0, 255]);
  });

  it("scales 1-bit gray to 8 bits and keeps the high byte of 16-bit samples", async () => {
    const oneBit = await pixels(encodePng({ width: 9, height: 1, colorType: 0, depth: 1, samples: (x) => [x % 2] }));
    // Written packed at 1 bit, which a reader scales to the full range.
    expect(oneBit.bitsPerComponent).toBe(1);
    expect(drawn(oneBit)).toEqual([0, 255, 0, 255, 0, 255, 0, 255, 0]);
    const sixteen = await pixels(encodePng({ width: 2, height: 1, colorType: 2, depth: 16, samples: (x) => [x ? 0xffff : 0x1234, 0, 0x8000] }));
    expect([...sixteen.samples]).toEqual([0x12, 0, 0x80, 0xff, 0, 0x80]);
  });

  it("applies a gray color key from tRNS", async () => {
    const image = await pixels(encodePng({ width: 2, height: 1, colorType: 0, depth: 8, samples: (x) => [x ? 200 : 0], transparency: [0, 200] }));
    expect([...image.alpha!]).toEqual([255, 0]);
  });

  it("puts interlaced (Adam7) pixels back in place", async () => {
    const samples = (x: number, y: number) => [x, y, (x * 7 + y * 3) & 0xff];
    const width = 11;
    const height = 9;
    const plain = await pixels(encodePng({ width, height, colorType: 2, depth: 8, samples }));
    const interlaced = await pixels(encodePng({ width, height, colorType: 2, depth: 8, samples, isInterlaced: true }));
    expect([...interlaced.samples]).toEqual([...plain.samples]);
    const packed = await pixels(encodePng({ width, height, colorType: 0, depth: 2, samples: (x, y) => [(x + y) % 4], isInterlaced: true }));
    expect(drawn(packed)[3 * width + 2]).toBe(((3 + 2) % 4) * 85);
    const plainPacked = await pixels(encodePng({ width, height, colorType: 0, depth: 2, samples: (x, y) => [(x + y) % 4] }));
    expect(drawn(packed)).toEqual(drawn(plainPacked));
  });

  it("passes JPEG bytes through with their size and color space", async () => {
    const image = await decodeImage(jpegBytes);
    expect(image).toMatchObject({ kind: "jpeg", width: 32, height: 16, components: 3, isInverted: false });
  });

  it("returns null for other formats and broken files", async () => {
    expect(await decodeImage(new TextEncoder().encode("GIF89a......"))).toBeNull();
    const png = encodePng({ width: 4, height: 4, colorType: 2, depth: 8, samples: () => [1, 2, 3] });
    expect(await decodeImage(png.slice(0, png.length - 30))).toBeNull();
    expect(await decodeImage(jpegBytes.slice(0, 20))).toBeNull();
  });
});

describe("fromDataUrl", () => {
  it("decodes base64 and percent-encoded data URLs", () => {
    expect(fromDataUrl("data:image/png;base64,AAEC")).toEqual({ mime: "image/png", bytes: Uint8Array.from([0, 1, 2]) });
    expect(fromDataUrl("data:text/plain,a%20b")).toEqual({ mime: "text/plain", bytes: new TextEncoder().encode("a b") });
    expect(fromDataUrl("https://example.com/a.png")).toBeNull();
  });
});
