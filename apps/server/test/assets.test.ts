import { ServerResponse, request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSafeImageUrl } from "@molat/engine";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { createMemoryAssetStorage, type AssetStorage } from "../src/assets.ts";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import { createCollabServer, type CollabServer } from "../src/server.ts";
import { createMemoryStore, TestClient } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const text = (value: string) => [...new TextEncoder().encode(value)];
/** An ISO box: size, name, content. */
const box = (name: string, ...content: number[][]) => {
  const bytes = content.flat();
  return [...u32(8 + bytes.length), ...text(name), ...bytes];
};

/** The first bytes of each format, as far as a header that states a size goes. */
const pngOf = (width = 1, height = 1) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...text("IHDR"), ...u32(width), ...u32(height)]);
const jpegOf = (width = 1, height = 1) => new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x11, 0]);
const gifOf = (width = 1, height = 1) => new Uint8Array([...text("GIF89a"), width & 255, width >> 8, height & 255, height >> 8, 0, 0, 0, 0x2c, 0, 0, 0, 0, width & 255, width >> 8, height & 255, height >> 8]);
const webpOf = (width = 1, height = 1) =>
  new Uint8Array([...text("RIFF"), 0, 0, 0, 0, ...text("WEBP"), ...text("VP8 "), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, width & 255, width >> 8, height & 255, height >> 8]);
const avifOf = (width = 1, height = 1) =>
  new Uint8Array([...box("ftyp", text("avif"), u32(0)), ...box("meta", u32(0), box("iprp", box("ipco", box("ispe", u32(0), u32(width), u32(height)))))]);
const png = pngOf();
const jpeg = jpegOf();
const gif = gifOf();
const webp = webpOf();
const avif = avifOf();
const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');

async function start(
  options: { maxBytes?: number; bodyTimeoutMs?: number; maxConcurrent?: number; maxConcurrentPerActor?: number; putTimeoutMs?: number; maxPixels?: number; storage?: AssetStorage } = {},
) {
  const storage = options.storage ?? createMemoryAssetStorage();
  const server = createCollabServer({
    store: createMemoryStore(),
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes: 64 * 1024,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    roomIdleMs: 0,
    assets: { rate: { perSecond: 1000, burst: 1000 }, ...options, storage },
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { storage: storage as ReturnType<typeof createMemoryAssetStorage>, port, base: `http://127.0.0.1:${port}` };
}

function token(doc: string, access: Access = "edit", sub = "alice"): string {
  return signToken(secret, { sub, doc, access, exp: Math.floor(Date.now() / 1000) + 60 });
}

const upload = (base: string, doc: string, body: Uint8Array<ArrayBuffer> | string, bearer: string | null = token(doc)) =>
  fetch(`${base}/assets/${doc}?name=cat.png`, { method: "POST", headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` }, body });

describe("POST /assets/<documentId>", () => {
  it.each([
    ["png", png, "image/png"],
    ["jpg", jpeg, "image/jpeg"],
    ["gif", gif, "image/gif"],
    ["webp", webp, "image/webp"],
    ["avif", avif, "image/avif"],
  ])("stores a %s and serves it back with its sniffed type and inert headers", async (extension, bytes, type) => {
    const { base, storage } = await start();
    const answer = await upload(base, "d1", bytes);
    expect(answer.status).toBe(201);
    const { url } = (await answer.json()) as { url: string };
    expect(url).toMatch(new RegExp(`^/assets/d1/[0-9a-f]{32}\\.${extension}$`));
    expect(isSafeImageUrl(url)).toBe(true);
    expect(isSafeImageUrl(base + url)).toBe(true);
    expect([...storage.objects.keys()]).toEqual([url.slice("/assets/".length)]);

    // An <img> sends no token.
    const served = await fetch(base + url);
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
    expect(served.headers.get("content-type")).toBe(type);
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-disposition")).toBe(`inline; filename="${url.split("/").pop()}"`);
  });

  it("types the image by its bytes, not by the name or content type the client gives", async () => {
    const { base } = await start();
    const answer = await fetch(`${base}/assets/d1?name=${encodeURIComponent('x.svg"; <script>')}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token("d1")}`, "content-type": "image/svg+xml" },
      body: png,
    });
    expect(answer.status).toBe(201);
    expect(((await answer.json()) as { url: string }).url).toMatch(/\.png$/);
  });

  it("refuses a request without a valid token for the document", async () => {
    const { base, storage } = await start();
    expect((await upload(base, "d1", png, null)).status).toBe(401);
    expect((await upload(base, "d1", png, "not-a-token")).status).toBe(401);
    expect((await upload(base, "d1", png, token("other"))).status).toBe(401);
    expect(storage.objects.size).toBe(0);
  });

  it.each<Access>(["read", "comment", "suggest"])("refuses a token with %s access", async (access) => {
    const { base, storage } = await start();
    expect((await upload(base, "d1", png, token("d1", access))).status).toBe(403);
    expect(storage.objects.size).toBe(0);
  });

  it("refuses SVG, HTML and other bytes with 415", async () => {
    const { base, storage } = await start();
    for (const body of [svg, new TextEncoder().encode("<html><script>alert(1)</script>"), new Uint8Array(), new Uint8Array(64)]) {
      expect((await upload(base, "d1", body)).status).toBe(415);
    }
    expect(storage.objects.size).toBe(0);
  });

  it("refuses a declared length over the cap before reading the body", async () => {
    const { port, storage } = await start({ maxBytes: 1024 });
    const outcome = await new Promise<{ status: number; sentBody: boolean }>((resolve, reject) => {
      let sentBody = false;
      const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "content-length": String(50 * 1024 * 1024) } }, (response) => {
        response.resume();
        resolve({ status: response.statusCode ?? 0, sentBody });
        request.destroy();
      });
      request.on("error", () => {});
      request.flushHeaders();
      // The answer arrives although no body was sent: it came from the headers alone.
      setTimeout(() => reject(new Error("no answer before any body")), 3000).unref();
    });
    expect(outcome).toEqual({ status: 413, sentBody: false });
    expect(storage.objects.size).toBe(0);
  });

  it("refuses a body over the cap with no declared length, and keeps nothing", async () => {
    const { base, storage } = await start({ maxBytes: 1024 });
    const chunks = (async function* () {
      yield png;
      for (let i = 0; i < 64; i++) yield new Uint8Array(1024);
    })();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
    });
    const answer = await fetch(`${base}/assets/d1`, { method: "POST", headers: { authorization: `Bearer ${token("d1")}` }, body, duplex: "half" } as RequestInit).catch(() => null);
    // The server answers 413 and hangs up; a client may see the answer or the reset.
    if (answer) expect(answer.status).toBe(413);
    expect(storage.objects.size).toBe(0);
  });

  it("refuses other methods and document ids that are not one", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/assets/d1`, { method: "PUT", headers: { authorization: `Bearer ${token("d1")}` }, body: png })).status).toBe(405);
    expect((await fetch(`${base}/assets/bad%20id`, { method: "POST", headers: { authorization: `Bearer ${token("d1")}` }, body: png })).status).toBe(404);
  });

  it("limits uploads per actor", async () => {
    const storage = createMemoryAssetStorage();
    const server = createCollabServer({
      store: createMemoryStore(),
      authorize: createTokenAuthorizer(secret),
      maxMessageBytes: 64 * 1024,
      flushIntervalMs: 5,
      compactAfterUpdates: 1000,
      roomIdleMs: 0,
      assets: { storage, rate: { perSecond: 0.01, burst: 2 } },
    });
    servers.push(server);
    const { port } = await server.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    expect([(await upload(base, "d1", png)).status, (await upload(base, "d1", png)).status, (await upload(base, "d1", png)).status]).toEqual([201, 201, 429]);
  });

  it("is off unless the server is given `assets`", async () => {
    const server = createCollabServer({ store: createMemoryStore(), authorize: createTokenAuthorizer(secret), maxMessageBytes: 64 * 1024, flushIntervalMs: 5, compactAfterUpdates: 1000, roomIdleMs: 0 });
    servers.push(server);
    const { port } = await server.listen(0, "127.0.0.1");
    expect((await upload(`http://127.0.0.1:${port}`, "d1", png)).status).toBe(405);
  });
});

describe("GET /assets/<documentId>/<name>", () => {
  it("answers 404 for names that are not ones an upload made, whatever the storage holds", async () => {
    const { base, storage } = await start();
    storage.objects.set("d1/evil.svg", svg);
    storage.objects.set("d1/..%2Fx.png", png);
    for (const name of ["evil.svg", "..%2Fx.png", "00000000000000000000000000000000.png", "../d1/x", "short.png"]) {
      expect((await fetch(`${base}/assets/d1/${name}`)).status, name).toBe(404);
    }
    expect((await fetch(`${base}/assets/d2/${"0".repeat(32)}.png`, { method: "PUT" })).status).toBe(405);
  });

  it("does not serve one document's upload under another document's id", async () => {
    const { base } = await start();
    const { url } = (await (await upload(base, "d1", png)).json()) as { url: string };
    expect((await fetch(base + url.replace("/d1/", "/d2/"))).status).toBe(404);
  });
});

describe("hostile uploads", () => {
  it("answers a huge declared length from the headers alone, within the time budget", async () => {
    const { port } = await start({ maxBytes: 10 * 1024 * 1024 });
    const ask = () =>
      new Promise<number>((resolve) => {
        const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "content-length": "999999999999" } }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
        request.on("error", () => {});
        request.flushHeaders();
      });
    await ask();
    const { ms, value } = await timeFastestAsync(ask);
    expect(value).toBe(413);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("stops reading a body that never ends once it passes the cap, within the time budget", async () => {
    const { port, storage } = await start({ maxBytes: 64 * 1024 });
    const flood = () =>
      new Promise<number>((resolve) => {
        const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "transfer-encoding": "chunked" } }, (response) => {
          response.resume();
          clearInterval(pump);
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
        request.on("error", () => {});
        const chunk = Buffer.alloc(32 * 1024, 1);
        const pump = setInterval(() => request.write(chunk), 0);
        setTimeout(() => {
          clearInterval(pump);
          resolve(0);
        }, 5000).unref();
      });
    await flood();
    const { ms, value } = await timeFastestAsync(flood);
    expect(value).toBe(413);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(storage.objects.size).toBe(0);
  });

  it("gives up on a body that stalls, with 408, and stores nothing", async () => {
    const { port, storage } = await start({ bodyTimeoutMs: 100 });
    const stalled = () =>
      new Promise<number>((resolve) => {
        const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "content-length": "1000" } }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
        request.on("error", () => {});
        request.write(png);
      });
    await stalled();
    const { ms, value } = await timeFastestAsync(stalled);
    expect(value).toBe(408);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(storage.objects.size).toBe(0);
  });

  it("answers 503 to uploads past the number allowed at once", async () => {
    const { port } = await start({ maxConcurrent: 1, bodyTimeoutMs: 2000 });
    const held = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "content-length": "1000" } });
    held.on("error", () => {});
    held.write(png);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await fetch(`http://127.0.0.1:${port}/assets/d1`, { method: "POST", headers: { authorization: `Bearer ${token("d1")}` }, body: png });
    held.destroy();
    expect(second.status).toBe(503);
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retries `attempt` until it answers something other than "not yet"; fails after about 3 s. */
async function eventually<T>(attempt: () => Promise<T | "not-yet">): Promise<T> {
  for (let tries = 0; tries < 60; tries++) {
    const result = await attempt();
    if (result !== "not-yet") return result;
    await sleep(50);
  }
  throw new Error("still not so after 3 s");
}

/** Watches for the two things a hung-up client must never cause: an error-level log line and an attempted 500. */
function watchForFailures() {
  const errorLines: string[] = [];
  const written = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    if (String(chunk).includes('"level":"error"')) errorLines.push(String(chunk));
    return true;
  });
  const wroteHead = vi.spyOn(ServerResponse.prototype, "writeHead");
  return {
    errorLines,
    attempted500s: () => wroteHead.mock.calls.filter((call) => call[0] === 500).length,
    stop() {
      written.mockRestore();
      wroteHead.mockRestore();
    },
  };
}

describe("image dimensions", () => {
  it.each([
    ["png", (width: number, height: number) => pngOf(width, height)],
    ["jpg", (width: number, height: number) => jpegOf(width, height)],
    ["gif", (width: number, height: number) => gifOf(width, height)],
    ["avif", (width: number, height: number) => avifOf(width, height)],
  ])("refuses a %s whose header claims too many pixels or a side that is too long, with 413", async (_, make) => {
    const { base, storage } = await start();
    expect((await upload(base, "d1", make(8000, 8000))).status).toBe(413);
    expect((await upload(base, "d1", make(16385, 1))).status).toBe(413);
    expect((await upload(base, "d1", make(1, 16385))).status).toBe(413);
    expect(storage.objects.size).toBe(0);
    // The caps themselves are allowed.
    expect((await upload(base, "d1", make(6000, 6000))).status).toBe(201);
    expect((await upload(base, "d1", make(16384, 1))).status).toBe(201);
  });

  it("takes the pixel cap from its option", async () => {
    const { base } = await start({ maxPixels: 100 });
    expect((await upload(base, "d1", pngOf(10, 10))).status).toBe(201);
    expect((await upload(base, "d1", pngOf(11, 10))).status).toBe(413);
  });

  it.each([
    ["a png cut inside its header", pngOf().slice(0, 20)],
    ["a png with no IHDR", new Uint8Array([...pngOf().slice(0, 12), ...text("IDAT"), ...u32(1), ...u32(1)])],
    ["a png of zero width", pngOf(0, 1)],
    ["a jpeg with no frame header", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70])],
    ["a jpeg cut inside its frame header", jpegOf().slice(0, 8)],
    ["a gif with no image", new Uint8Array(text("GIF89a\x01\x00\x01\x00\x00\x00\x00"))],
    ["a webp cut inside its header", webpOf().slice(0, 26)],
    ["an avif with no meta box", avifOf().slice(0, 16)],
  ])("refuses %s with 415", async (_, bytes) => {
    const { base, storage } = await start();
    const answer = await upload(base, "d1", bytes);
    expect(answer.status).toBe(415);
    expect(storage.objects.size).toBe(0);
  });

  it("answers worst-case headers within the time budget, with the package's own refusal", async () => {
    const { base, storage } = await start();
    // Hundreds of KB of empty JPEG segments, 64-box-deep AVIF levels and unended GIF extensions: all walked forward once.
    const segments = new Uint8Array(2 + 4 * 60_000);
    segments.set([0xff, 0xd8]);
    for (let at = 2; at < segments.length; at += 4) segments.set([0xff, 0xe0, 0, 2], at);
    const boxes = new Uint8Array([...box("ftyp", text("avif"), u32(0)), ...Array.from({ length: 30_000 }, () => box("free")).flat()]);
    const extensions = new Uint8Array([...text("GIF89a"), 1, 0, 1, 0, 0, 0, 0, ...Array.from({ length: 60_000 }, () => [0x21, 0xf9, 0]).flat()]);
    const markers = new Uint8Array(300_000).fill(0xff);
    markers.set([0xff, 0xd8]);
    for (const bytes of [segments, boxes, extensions, markers]) {
      const refuse = async () => (await upload(base, "d1", bytes)).status;
      expect(await refuse()).toBe(415);
      const { ms, value } = await timeFastestAsync(refuse);
      expect(value).toBe(415);
      expect(ms).toBeLessThan(timeBudgetMs());
    }
    expect(storage.objects.size).toBe(0);
  });
});

describe("uploads in flight per actor", () => {
  it("refuses an actor's upload past its own cap with 429, while others still get through, and frees the slot when it ends", async () => {
    const { port, base } = await start({ maxConcurrentPerActor: 1, maxConcurrent: 8, bodyTimeoutMs: 5000 });
    const held = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1", "edit", "alice")}`, "content-length": "1000" } });
    held.on("error", () => {});
    held.write(png);
    await sleep(100);
    const again = await upload(base, "d1", png, token("d1", "edit", "alice"));
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toBe("1");
    expect((await upload(base, "d1", png, token("d1", "edit", "bob"))).status).toBe(201);
    held.destroy();
    expect(await eventually(async () => ((await upload(base, "d1", png, token("d1", "edit", "alice"))).status === 201 ? "freed" : "not-yet"))).toBe("freed");
  });

  it("allows two at once by default", async () => {
    const { port, base } = await start({ bodyTimeoutMs: 5000 });
    const hold = () => {
      const held = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "content-length": "1000" } });
      held.on("error", () => {});
      held.write(png);
      return held;
    };
    const first = hold();
    const second = hold();
    await sleep(100);
    expect((await upload(base, "d1", png)).status).toBe(429);
    first.destroy();
    second.destroy();
  });
});

describe("refused uploads close the connection", () => {
  it.each([
    ["without a token", null, 401],
    ["without edit access", token("d1", "read"), 403],
  ])("%s", async (_, bearer, status) => {
    const { port } = await start();
    const answer = await new Promise<{ status: number; connection: string | undefined }>((resolve) => {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` } }, (response) => {
        response.resume();
        resolve({ status: response.statusCode ?? 0, connection: response.headers.connection });
      });
      request.on("error", () => {});
      request.end(png);
    });
    expect(answer).toEqual({ status, connection: "close" });
  });
});

describe("storing an upload", () => {
  it("gives up on a store that never answers, with 504, and frees the slot", async () => {
    const memory = createMemoryAssetStorage();
    let puts = 0;
    let wasAborted = false;
    const storage: AssetStorage = {
      ...memory,
      put: (key, bytes, signal) => {
        if (puts++ > 0) return memory.put(key, bytes);
        signal?.addEventListener("abort", () => (wasAborted = true));
        return new Promise(() => {});
      },
    };
    const { base } = await start({ storage, putTimeoutMs: 100, maxConcurrent: 1, maxConcurrentPerActor: 1 });
    expect((await upload(base, "d1", png)).status).toBe(504);
    expect(wasAborted).toBe(true);
    expect((await upload(base, "d1", png)).status).toBe(201);
  });
});

describe("GET and HEAD read from storage", () => {
  const name = `${"ab".repeat(16)}.png`;
  const size = 1024 * 1024;

  /** Storage whose one image arrives in 16 slow chunks; records what was asked of it. */
  function watchedStorage() {
    const memory = createMemoryAssetStorage();
    const seen = { opened: 0, sized: 0, finished: false, yielded: 0 };
    const storage: AssetStorage = {
      ...memory,
      async sizeOf() {
        seen.sized++;
        return size;
      },
      async open() {
        seen.opened++;
        return {
          size,
          body: (async function* () {
            try {
              for (let chunk = 0; chunk < 16; chunk++) {
                seen.yielded++;
                yield new Uint8Array(size / 16);
                await sleep(20);
              }
            } finally {
              seen.finished = true;
            }
          })(),
        };
      },
    };
    return { storage, seen };
  }

  it("answers HEAD from the size alone, without opening the object", async () => {
    const { storage, seen } = watchedStorage();
    const { base } = await start({ storage });
    const answer = await fetch(`${base}/assets/d1/${name}`, { method: "HEAD" });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-length")).toBe(String(size));
    expect(answer.headers.get("content-type")).toBe("image/png");
    expect(await answer.arrayBuffer()).toHaveProperty("byteLength", 0);
    expect(seen).toMatchObject({ opened: 0, sized: 1 });
  });

  it("answers HEAD 404 for an object that is not there", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/assets/d1/${name}`, { method: "HEAD" })).status).toBe(404);
  });

  it("streams the object, and stops reading it when the client hangs up", async () => {
    const { storage, seen } = watchedStorage();
    const { base } = await start({ storage });
    const watch = watchForFailures();
    try {
      const answer = await fetch(`${base}/assets/d1/${name}`);
      expect(answer.headers.get("content-length")).toBe(String(size));
      const reader = answer.body!.getReader();
      await reader.read();
      await reader.cancel();
      await eventually(async () => (seen.finished ? "stopped" : "not-yet"));
      expect(seen.yielded).toBeLessThan(16);
      await sleep(50);
      expect(watch.errorLines).toEqual([]);
      expect(watch.attempted500s()).toBe(0);
    } finally {
      watch.stop();
    }
  });

  it("serves the whole object to a client that reads it all", async () => {
    const { storage, seen } = watchedStorage();
    const { base } = await start({ storage });
    const answer = await fetch(`${base}/assets/d1/${name}`);
    expect((await answer.arrayBuffer()).byteLength).toBe(size);
    expect(seen.opened).toBe(1);
  });
});

describe("clients that hang up", () => {
  /** Whether a fresh upload is accepted, to show that every slot of the actor and the server was freed. */
  const slotsAreFree = (base: string) => eventually(async () => ((await upload(base, "d1", png)).status === 201 ? true : "not-yet"));

  it("mid-upload: no error log, no attempted 500, slots released", async () => {
    const { port, base, storage } = await start({ maxConcurrent: 1, maxConcurrentPerActor: 1, bodyTimeoutMs: 5000 });
    const watch = watchForFailures();
    try {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "content-length": "1000" } });
      request.on("error", () => {});
      request.write(png);
      await sleep(100);
      request.destroy();
      expect(await slotsAreFree(base)).toBe(true);
      await sleep(100);
      expect(watch.errorLines).toEqual([]);
      expect(watch.attempted500s()).toBe(0);
      // Only the follow-up upload was stored, not the cut-off one.
      expect(storage.objects.size).toBe(1);
    } finally {
      watch.stop();
    }
  });

  it("mid-upload of a chunked body: no error log, no attempted 500, slots released", async () => {
    const { port, base } = await start({ maxConcurrent: 1, maxConcurrentPerActor: 1, bodyTimeoutMs: 5000 });
    const watch = watchForFailures();
    try {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, "transfer-encoding": "chunked" } });
      request.on("error", () => {});
      request.write(png);
      await sleep(100);
      request.destroy();
      expect(await slotsAreFree(base)).toBe(true);
      await sleep(100);
      expect(watch.errorLines).toEqual([]);
      expect(watch.attempted500s()).toBe(0);
    } finally {
      watch.stop();
    }
  });

  it.each([
    ["a declared length over the cap", { "content-length": String(50 * 1024 * 1024) }],
    ["a chunked body that passes the cap", { "transfer-encoding": "chunked" }],
  ])("right after a 413 for %s: no error log, no attempted 500, slots released", async (_, headers) => {
    const { port, base } = await start({ maxBytes: 64 * 1024, maxConcurrent: 1, maxConcurrentPerActor: 1 });
    const watch = watchForFailures();
    try {
      const status = await new Promise<number>((resolve) => {
        const request = httpRequest({ host: "127.0.0.1", port, path: "/assets/d1", method: "POST", headers: { authorization: `Bearer ${token("d1")}`, ...headers } }, (response) => {
          response.resume();
          clearInterval(pump);
          resolve(response.statusCode ?? 0);
          // Hang up the moment the answer is in.
          request.destroy();
        });
        request.on("error", () => {});
        const chunk = Buffer.alloc(32 * 1024, 1);
        const pump = setInterval(() => request.write(chunk), 0);
        if ("content-length" in headers) clearInterval(pump);
        request.flushHeaders();
        setTimeout(() => {
          clearInterval(pump);
          resolve(0);
        }, 5000).unref();
      });
      expect(status).toBe(413);
      expect(await slotsAreFree(base)).toBe(true);
      await sleep(100);
      expect(watch.errorLines).toEqual([]);
      expect(watch.attempted500s()).toBe(0);
    } finally {
      watch.stop();
    }
  });
});

describe("DELETE /assets/<documentId>/<name>", () => {
  const remove = (base: string, url: string, bearer: string | null = token("d1")) => fetch(base + url, { method: "DELETE", headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` } });
  const uploaded = async (base: string, doc = "d1", bearer = token(doc)) => ((await (await upload(base, doc, png, bearer)).json()) as { url: string }).url;

  it("deletes a recent upload of the caller, once and again", async () => {
    const { base, storage } = await start();
    const url = await uploaded(base);
    const kept = await uploaded(base);
    expect((await remove(base, url)).status).toBe(204);
    expect((await fetch(base + url)).status).toBe(404);
    expect((await fetch(base + kept)).status).toBe(200);
    expect((await remove(base, url)).status).toBe(204);
    expect(storage.objects.size).toBe(1);
  });

  it("keeps the file for anyone but its uploader with edit access", async () => {
    const { base } = await start();
    const url = await uploaded(base);
    expect((await remove(base, url, null)).status).toBe(401);
    expect((await remove(base, url, token("d2"))).status).toBe(401);
    expect((await remove(base, url, token("d1", "read"))).status).toBe(403);
    expect((await remove(base, url, token("d1", "edit", "bob"))).status).toBe(403);
    // The same name under another document is not this upload.
    expect((await remove(base, url.replace("/d1/", "/d2/"), token("d2"))).status).toBe(403);
    expect((await fetch(base + url)).status).toBe(200);
  });

  it("keeps an image the document uses, and one uploaded more than an hour ago", async () => {
    const { base, port } = await start();
    const used = await uploaded(base);
    const client = new TestClient(`ws://127.0.0.1:${port}/collab/d1?token=${token("d1")}`);
    await client.synced;
    const received = client.doc.getMap("blocks");
    received.set("image", { src: base + used });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await remove(base, used)).status).toBe(403);
    await client.close();
    // Also with nobody connected: the stored document is read.
    expect((await remove(base, used)).status).toBe(403);
    expect((await fetch(base + used)).status).toBe(200);
    const old = await uploaded(base);
    const later = Date.now() + 61 * 60_000;
    const lateToken = signToken(secret, { sub: "alice", doc: "d1", access: "edit", exp: Math.floor(later / 1000) + 60 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      expect((await remove(base, old, lateToken)).status).toBe(403);
    } finally {
      clock.mockRestore();
    }
    expect((await fetch(base + old)).status).toBe(200);
  });

  it("gives up on a storage that never answers, with 504", async () => {
    const { base } = await start({ storage: { ...createMemoryAssetStorage(), remove: () => new Promise(() => {}) }, putTimeoutMs: 100 });
    expect((await remove(base, await uploaded(base))).status).toBe(504);
  });

  it("is not offered with a storage that can't delete", async () => {
    const { remove: _remove, ...storage } = createMemoryAssetStorage();
    const { base } = await start({ storage });
    const url = await uploaded(base);
    expect((await remove(base, url)).status).toBe(405);
    expect((await fetch(base + url)).status).toBe(200);
  });
});
