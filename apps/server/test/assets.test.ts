import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { isSafeImageUrl } from "@molat/engine";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { createMemoryAssetStorage } from "../src/assets.ts";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import { createCollabServer, type CollabServer } from "../src/server.ts";
import { createMemoryStore } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
const gif = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const webp = new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBPVP8 ");
const avif = new TextEncoder().encode("\x00\x00\x00\x1cftypavif\x00\x00\x00\x00");
const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');

async function start(options: { maxBytes?: number; bodyTimeoutMs?: number; maxConcurrent?: number } = {}) {
  const storage = createMemoryAssetStorage();
  const server = createCollabServer({
    store: createMemoryStore(),
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes: 64 * 1024,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    roomIdleMs: 0,
    assets: { storage, rate: { perSecond: 1000, burst: 1000 }, ...options },
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { storage, port, base: `http://127.0.0.1:${port}` };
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
    expect((await fetch(`${base}/assets/d2/${"0".repeat(32)}.png`, { method: "DELETE" })).status).toBe(405);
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
