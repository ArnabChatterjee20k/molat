import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import type { EmbedProvider } from "../src/index.ts";
import { UnfurlError, fetchImage, imageSizeOf, imageTypeOf, isProviderImage, isPublicAddress, type ImageFetchOptions } from "../src/server/index.ts";

// Image headers, built byte by byte so each test says exactly what the file declares.
const u16be = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const u16le = (value: number) => [value & 0xff, (value >> 8) & 0xff];
const u24le = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
const u32be = (value: number) => [(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
const bytes = (...parts: number[][]) => new Uint8Array(parts.flat());

const png = (width: number, height: number) =>
  bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], u32be(13), ascii("IHDR"), u32be(width), u32be(height), [8, 6, 0, 0, 0], u32be(0));
const gif = (width: number, height: number) => bytes(ascii("GIF89a"), u16le(width), u16le(height), [0, 0, 0], ascii(";"));
/** A JPEG with an APP0 segment before its baseline frame header (SOF0). */
const jpeg = (width: number, height: number, frameMarker = 0xc0) =>
  bytes([0xff, 0xd8], [0xff, 0xe0], u16be(16), ascii("JFIF"), [0, 1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, frameMarker], u16be(17), [8], u16be(height), u16be(width), [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], [0xff, 0xd9]);
const riff = (chunk: number[]) => bytes(ascii("RIFF"), [0, 0, 0, 0], ascii("WEBP"), chunk);
const webpLossy = (width: number, height: number) => riff([...ascii("VP8 "), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(width), ...u16le(height)]);
const webpLossless = (width: number, height: number) => {
  const bits = ((width - 1) | ((height - 1) << 14)) >>> 0;
  return riff([...ascii("VP8L"), 0, 0, 0, 0, 0x2f, bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff]);
};
const webpExtended = (width: number, height: number) => riff([...ascii("VP8X"), 10, 0, 0, 0, 0, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)]);
const box = (type: string, ...content: number[][]) => {
  const body = content.flat();
  return [...u32be(8 + body.length), ...ascii(type), ...body];
};
const avif = (width: number, height: number) =>
  bytes(
    box("ftyp", ascii("avif"), u32be(0), ascii("mif1")),
    box("meta", [0, 0, 0, 0], box("hdlr", new Array(25).fill(0)), box("iprp", box("ipco", box("colr", ascii("nclx"), new Array(7).fill(0)), box("ispe", [0, 0, 0, 0], u32be(width), u32be(height))))),
  );

describe("imageTypeOf", () => {
  it("reads the type from the first bytes", () => {
    expect(imageTypeOf(png(1, 1))).toBe("image/png");
    expect(imageTypeOf(jpeg(1, 1))).toBe("image/jpeg");
    expect(imageTypeOf(gif(1, 1))).toBe("image/gif");
    expect(imageTypeOf(bytes(ascii("GIF87a"), u16le(1), u16le(1)))).toBe("image/gif");
    expect(imageTypeOf(webpLossy(1, 1))).toBe("image/webp");
    expect(imageTypeOf(avif(1, 1))).toBe("image/avif");
  });

  it("refuses markup, SVG and truncated signatures", () => {
    for (const text of ["<!doctype html><html>", '<svg xmlns="http://www.w3.org/2000/svg"/>', "<?xml version='1.0'?><svg/>", "GIF8", "RIFF0000WAVE", ""]) {
      expect(imageTypeOf(new TextEncoder().encode(text))).toBeNull();
    }
    expect(imageTypeOf(png(1, 1).subarray(0, 7))).toBeNull();
  });
});

describe("imageSizeOf", () => {
  it("reads the declared size of each format", () => {
    expect(imageSizeOf(png(640, 480), "image/png")).toEqual({ width: 640, height: 480 });
    expect(imageSizeOf(gif(320, 200), "image/gif")).toEqual({ width: 320, height: 200 });
    expect(imageSizeOf(jpeg(1280, 720), "image/jpeg")).toEqual({ width: 1280, height: 720 });
    expect(imageSizeOf(jpeg(800, 600, 0xc2), "image/jpeg")).toEqual({ width: 800, height: 600 });
    expect(imageSizeOf(webpLossy(400, 300), "image/webp")).toEqual({ width: 400, height: 300 });
    expect(imageSizeOf(webpLossless(16_384, 2), "image/webp")).toEqual({ width: 16_384, height: 2 });
    expect(imageSizeOf(webpExtended(16_777_216, 3), "image/webp")).toEqual({ width: 16_777_216, height: 3 });
    expect(imageSizeOf(avif(1920, 1080), "image/avif")).toEqual({ width: 1920, height: 1080 });
    expect(imageSizeOf(png(0xffffffff, 1), "image/png")).toEqual({ width: 0xffffffff, height: 1 });
  });

  it("holds an AVIF to its largest image, not the first one it declares", () => {
    const ispe = (width: number, height: number) => box("ispe", [0, 0, 0, 0], u32be(width), u32be(height));
    const file = bytes(box("ftyp", ascii("avif")), box("meta", [0, 0, 0, 0], box("iprp", box("ipco", ispe(64, 64), box("pixi", [0, 0, 0, 0, 1, 8]), ispe(100_000, 100_000), ispe(32, 32)))));
    expect(imageSizeOf(file, "image/avif")).toEqual({ width: 100_000, height: 100_000 });
  });

  it("skips JPEG tables that share the frame-header range", () => {
    // DHT (C4) sits in the SOF range but is not a frame header.
    const table = bytes([0xff, 0xd8], [0xff, 0xc4], u16be(4), [0, 0], [0xff, 0xc0], u16be(17), [8], u16be(10), u16be(20), new Array(10).fill(0));
    expect(imageSizeOf(table, "image/jpeg")).toEqual({ width: 20, height: 10 });
  });

  it("gives null for headers that are cut short, zero-sized or malformed", () => {
    expect(imageSizeOf(png(10, 10).subarray(0, 20), "image/png")).toBeNull();
    expect(imageSizeOf(png(0, 10), "image/png")).toBeNull();
    expect(imageSizeOf(gif(10, 10).subarray(0, 8), "image/gif")).toBeNull();
    expect(imageSizeOf(jpeg(10, 10).subarray(0, 24), "image/jpeg")).toBeNull();
    // A scan before any frame header, and a segment length below 2.
    expect(imageSizeOf(bytes([0xff, 0xd8, 0xff, 0xda], u16be(8)), "image/jpeg")).toBeNull();
    expect(imageSizeOf(bytes([0xff, 0xd8, 0xff, 0xe0], u16be(1), new Array(20).fill(0)), "image/jpeg")).toBeNull();
    expect(imageSizeOf(riff(ascii("VP8 ")), "image/webp")).toBeNull();
    expect(imageSizeOf(avif(10, 10).subarray(0, 60), "image/avif")).toBeNull();
    expect(imageSizeOf(bytes(box("ftyp", ascii("avif")), u32be(4), ascii("meta")), "image/avif")).toBeNull();
    expect(imageSizeOf(png(10, 10), "image/svg+xml")).toBeNull();
  });

  it("never throws on any bytes after a valid signature", () => {
    const signatures = [png(1, 1).subarray(0, 8), bytes([0xff, 0xd8, 0xff]), bytes(ascii("GIF89a")), riff([]), bytes(u32be(0), ascii("ftypavif"))];
    fc.assert(
      fc.property(fc.constantFrom(...signatures), fc.uint8Array({ maxLength: 200 }), (signature, rest) => {
        const file = new Uint8Array([...signature, ...rest]);
        const type = imageTypeOf(file);
        expect(type).not.toBeNull();
        const size = imageSizeOf(file, type!);
        if (size !== null) expect(size.width > 0 && size.height > 0).toBe(true);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("reads hostile headers in time linear in their size", () => {
    const budget = timeBudgetMs();
    // 300 KB of JPEG fill bytes, then 75,000 empty segments, and no frame header.
    const fill = bytes([0xff, 0xd8], new Array(300_000).fill(0xff));
    const segments = bytes([0xff, 0xd8], ...new Array(75_000).fill([0xff, 0xe1, 0x00, 0x02]));
    // 40,000 empty boxes before meta, and meta nested deep in boxes of boxes.
    const boxes = bytes(box("ftyp", ascii("avif")), ...new Array(40_000).fill(box("free")), box("meta", [0, 0, 0, 0]));
    let nested = box("ispe", [0, 0, 0, 0], u32be(1), u32be(1));
    for (let depth = 0; depth < 2000; depth++) nested = box("ipco", nested);
    const deep = bytes(box("ftyp", ascii("avif")), box("meta", [0, 0, 0, 0], box("iprp", nested)));
    for (const [file, type] of [
      [fill, "image/jpeg"],
      [segments, "image/jpeg"],
      [boxes, "image/avif"],
      [deep, "image/avif"],
    ] as const) {
      imageSizeOf(file, type);
      const started = performance.now();
      expect(imageSizeOf(file, type)).toBeNull();
      expect(performance.now() - started).toBeLessThan(budget);
    }
  });
});

describe("isProviderImage", () => {
  const providers: EmbedProvider[] = [
    { name: "a", label: "A", hosts: [], csp: { frame: [], img: ["https://img.a.test", "https://*.cdn.test"] }, match: () => null } as unknown as EmbedProvider,
  ];

  it("allows exact and wildcard image hosts over https", () => {
    expect(isProviderImage(new URL("https://img.a.test/x.png"), providers)).toBe(true);
    expect(isProviderImage(new URL("https://IMG.A.TEST/x.png"), providers)).toBe(true);
    expect(isProviderImage(new URL("https://eu.cdn.test/x.png"), providers)).toBe(true);
    expect(isProviderImage(new URL("https://i.ytimg.com/vi/x/hqdefault.jpg"))).toBe(true);
  });

  it("refuses other schemes, ports, the bare wildcard domain and lookalike hosts", () => {
    expect(isProviderImage(new URL("http://img.a.test/x.png"), providers)).toBe(false);
    expect(isProviderImage(new URL("https://img.a.test:8443/x.png"), providers)).toBe(false);
    expect(isProviderImage(new URL("https://cdn.test/x.png"), providers)).toBe(false);
    expect(isProviderImage(new URL("https://evilcdn.test/x.png"), providers)).toBe(false);
    expect(isProviderImage(new URL("https://img.a.test.other.test/x.png"), providers)).toBe(false);
  });
});

describe("fetchImage", () => {
  let server: Server;
  let port = 0;
  const files = new Map<string, { type: string; body: Uint8Array | string; status?: number; location?: string }>();

  beforeAll(async () => {
    files.set("/photo.png", { type: "image/png", body: png(640, 480) });
    files.set("/photo.jpg", { type: "image/jpg", body: jpeg(1280, 720) });
    files.set("/page-as-png", { type: "image/png", body: "<!doctype html><script>alert(1)</script>" });
    files.set("/drawing.svg", { type: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' });
    files.set("/svg-as-png", { type: "image/png", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    files.set("/wide.png", { type: "image/png", body: png(20_000, 10) });
    files.set("/many-pixels.png", { type: "image/png", body: png(10_000, 10_000) });
    files.set("/no-size.png", { type: "image/png", body: png(1, 1).subarray(0, 16) });
    files.set("/heavy.png", { type: "image/png", body: new Uint8Array([...png(10, 10), ...new Array(5000).fill(0)]) });
    files.set("/to-internal", { type: "text/plain", body: "", status: 302, location: "http://internal.test/photo.png" });
    server = createServer((request, response) => {
      const file = files.get(new URL(request.url ?? "/", "http://x").pathname);
      if (file === undefined) return void response.writeHead(404).end();
      response.writeHead(file.status ?? 200, { "content-type": file.type, ...(file.location === undefined ? {} : { location: file.location.replace("internal.test", `internal.test:${port}`) }) });
      response.end(file.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const dns: Record<string, readonly string[]> = { "images.test": ["127.0.0.1"], "internal.test": ["10.0.0.5"], "mapped.test": ["::ffff:192.168.1.1"] };
  const options = (extra: ImageFetchOptions = {}): ImageFetchOptions => ({
    ports: [port],
    timeoutMs: 2000,
    resolve: async (hostname) => dns[hostname] ?? Promise.reject(new Error("ENOTFOUND")),
    isAllowedAddress: (address) => address === "127.0.0.1" || isPublicAddress(address),
    ...extra,
  });
  const at = (path: string, host = "images.test") => new URL(`http://${host}:${port}${path}`);
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => "fetched",
      (error: unknown) => (error instanceof UnfurlError ? error.code : String(error)),
    );

  it("fetches an image and reports the type its bytes show", async () => {
    expect(await fetchImage(at("/photo.png"), options())).toMatchObject({ contentType: "image/png", width: 640, height: 480 });
    expect(await fetchImage(at("/photo.jpg"), options())).toMatchObject({ contentType: "image/jpeg", width: 1280, height: 720 });
  });

  it("refuses markup and SVG, whatever the content type says", async () => {
    expect(await failure(fetchImage(at("/page-as-png"), options()))).toBe("unsupported-content");
    expect(await failure(fetchImage(at("/svg-as-png"), options()))).toBe("unsupported-content");
    expect(await failure(fetchImage(at("/drawing.svg"), options()))).toBe("unsupported-content");
    expect(await failure(fetchImage(at("/no-size.png"), options()))).toBe("unsupported-content");
  });

  it("refuses images over the byte, side and pixel caps", async () => {
    expect(await failure(fetchImage(at("/heavy.png"), options({ maxBytes: 1000 })))).toBe("too-large");
    expect(await failure(fetchImage(at("/wide.png"), options()))).toBe("too-large");
    expect(await failure(fetchImage(at("/many-pixels.png"), options()))).toBe("too-large");
    expect(await failure(fetchImage(at("/many-pixels.png"), options({ maxPixels: 100_000_000 })))).toBe("fetched");
    expect(await failure(fetchImage(at("/photo.png"), options({ maxSide: 600 })))).toBe("too-large");
  });

  it("never connects to private addresses, directly or through a redirect", async () => {
    expect(await failure(fetchImage(at("/photo.png", "internal.test"), options()))).toBe("blocked-address");
    expect(await failure(fetchImage(at("/photo.png", "mapped.test"), options()))).toBe("blocked-address");
    expect(await failure(fetchImage(at("/to-internal"), options()))).toBe("blocked-address");
  });

  it("stops when its signal aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await failure(fetchImage(at("/photo.png"), options({ signal: controller.signal })))).toBe("timeout");
  });
});
