// The AssetStore against a fake molat-server over real HTTP: what it sends, and how it reads each answer.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isBackendError } from "@molat/backend";
import { afterEach, describe, expect, it } from "vitest";
import { createMolatAssetStore, createMolatBackend } from "../src/index.ts";

interface Received {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  body: Buffer;
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function fakeServer(answer: (request: Received, response: ServerResponse, count: number) => void) {
  const received: Received[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const entry = { method: request.method, url: request.url, authorization: request.headers.authorization, body: Buffer.concat(chunks) };
      received.push(entry);
      answer(entry, response, received.length);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const created = (response: ServerResponse, url = "/assets/doc-1/0123456789abcdef0123456789abcdef.png") =>
  response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ url }));

const identity = (token = async () => "tok-1") => ({ actor: { kind: "user" as const, id: "ana" }, token });
const file = (size = 8) => new Blob([new Uint8Array(size)], { type: "image/png" });
const context = { documentId: "doc-1", name: "cat.png" };

async function kindOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isBackendError(error)) return error.kind;
    throw error;
  }
  return "resolved";
}

describe("createMolatAssetStore", () => {
  it("says what the file is for, and asks for a file's own name in its address", async () => {
    const { received, url } = await fakeServer((_request, response) => created(response, "/assets/doc-1/0123456789abcdef0123456789abcdef.bin"));
    const store = createMolatAssetStore({ url, identity: identity() });
    const addressOf = async (kind: "image" | "video" | "file", name: string) => (await store.upload(file(8), { documentId: "doc-1", name, kind })).url.slice(url.length);
    expect(await addressOf("image", "a.png")).toBe("/assets/doc-1/0123456789abcdef0123456789abcdef.bin");
    expect(await addressOf("video", "a.mp4")).toBe("/assets/doc-1/0123456789abcdef0123456789abcdef.bin");
    expect(await addressOf("file", "a&b \ud800é.pdf")).toBe("/assets/doc-1/0123456789abcdef0123456789abcdef.bin?name=a%26b%20%C3%A9.pdf");
    expect(received.map((request) => request.url)).toEqual(["/assets/doc-1", "/assets/doc-1?kind=video", "/assets/doc-1?kind=file"]);
  });

  it("removes an upload by its address, and sends the token nowhere else", async () => {
    let status = 204;
    const { received, url } = await fakeServer((_request, response) => response.writeHead(status).end());
    const store = createMolatAssetStore({ url, identity: identity() });
    const address = `${url}/assets/doc-1/0123456789abcdef0123456789abcdef.png`;
    await store.remove!(address, context);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: "DELETE", url: "/assets/doc-1/0123456789abcdef0123456789abcdef.png", authorization: "Bearer tok-1" });
    for (const other of ["https://elsewhere.example/assets/doc-1/a.png", `${url}/assets/doc-2/a.png`, `${url}/assets/doc-1/../doc-2/a.png`, `${url}/collab/doc-1`, "http://", ""]) {
      expect(await kindOf(store.remove!(other, context)), other).toBe("invalid");
    }
    expect(received).toHaveLength(1);
    for (const [answer, kind] of [[403, "forbidden"], [401, "unauthorized"], [429, "rate-limited"], [503, "unavailable"]] as const) {
      status = answer;
      expect(await kindOf(store.remove!(address, context))).toBe(kind);
    }
  });

  it("posts the bytes with the bearer token and resolves with an absolute address on the server's origin", async () => {
    const { received, url } = await fakeServer((_request, response) => created(response));
    const store = createMolatAssetStore({ url, identity: identity() });
    const result = await store.upload(file(8), context);
    expect(result).toEqual({ url: `${url}/assets/doc-1/0123456789abcdef0123456789abcdef.png` });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: "POST", url: "/assets/doc-1", authorization: "Bearer tok-1" });
    expect(received[0]!.body.byteLength).toBe(8);
  });

  it("reads a ws:// or wss:// server url as its http address, and encodes the document id", async () => {
    const { received, url } = await fakeServer((_request, response) => created(response));
    const store = createMolatAssetStore({ url: url.replace("http:", "ws:"), identity: identity() });
    await store.upload(file(), { documentId: "a/b", name: "x.png" });
    expect(received[0]!.url).toBe("/assets/a%2Fb");
  });

  it("is on the Backend that createMolatBackend returns", async () => {
    const { url } = await fakeServer((_request, response) => created(response));
    const backend = createMolatBackend({ url: url.replace("http:", "ws:"), identity: identity() });
    expect((await backend.assets!.upload(file(), context)).url).toBe(`${url}/assets/doc-1/0123456789abcdef0123456789abcdef.png`);
  });

  it("refuses a file over its cap without sending it", async () => {
    const { received, url } = await fakeServer((_request, response) => created(response));
    const store = createMolatAssetStore({ url, identity: identity(), maxBytes: 100 });
    expect(await kindOf(store.upload(file(101), context))).toBe("too-large");
    expect(received).toHaveLength(0);
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not-found"],
    [413, "too-large"],
    [415, "invalid"],
    [429, "rate-limited"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("maps the server's %i to %s", async (status, kind) => {
    const { url } = await fakeServer((_request, response) => response.writeHead(status, { "retry-after": "2" }).end("{}"));
    const store = createMolatAssetStore({ url, identity: identity() });
    expect(await kindOf(store.upload(file(), context))).toBe(kind);
  });

  it("reads the Retry-After of a rate limit", async () => {
    const { url } = await fakeServer((_request, response) => response.writeHead(429, { "retry-after": "3" }).end());
    const store = createMolatAssetStore({ url, identity: identity() });
    await expect(store.upload(file(), context)).rejects.toMatchObject({ kind: "rate-limited", retryAfterMs: 3000 });
  });

  it("asks for a fresh token once after a 401, and uploads with it", async () => {
    const tokens = ["old", "new"];
    const { received, url } = await fakeServer((request, response) => (request.authorization === "Bearer new" ? created(response) : response.writeHead(401).end()));
    const store = createMolatAssetStore({ url, identity: identity(async () => tokens.shift()!) });
    await store.upload(file(), context);
    expect(received.map((entry) => entry.authorization)).toEqual(["Bearer old", "Bearer new"]);
  });

  it("stops after a second 401", async () => {
    const { received, url } = await fakeServer((_request, response) => response.writeHead(401).end());
    const store = createMolatAssetStore({ url, identity: identity() });
    expect(await kindOf(store.upload(file(), context))).toBe("unauthorized");
    expect(received).toHaveLength(2);
  });

  it("reports a token that can't be had as unauthorized, and a server that can't be reached as offline", async () => {
    const { url } = await fakeServer((_request, response) => created(response));
    expect(await kindOf(createMolatAssetStore({ url, identity: identity(async () => Promise.reject(new Error("signed out"))) }).upload(file(), context))).toBe("unauthorized");
    const closed = await fakeServer((_request, response) => created(response));
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    expect(await kindOf(createMolatAssetStore({ url: closed.url, identity: identity() }).upload(file(), context))).toBe("offline");
  });

  it("gives up on a server that never answers", async () => {
    const { url } = await fakeServer(() => {});
    const store = createMolatAssetStore({ url, identity: identity(), timeoutMs: 100 });
    expect(await kindOf(store.upload(file(), context))).toBe("offline");
  });

  it.each([
    ["an address on another origin", "https://evil.example/a.png"],
    ["a network path", "//evil.example/a.png"],
    ["a javascript: address", "javascript:alert(1)"],
    ["a data: address", "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="],
    ["no address", undefined],
    ["a non-string address", 7],
  ])("refuses an answer with %s", async (_name, answered) => {
    const { url } = await fakeServer((_request, response) => response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ url: answered })));
    expect(await kindOf(createMolatAssetStore({ url, identity: identity() }).upload(file(), context))).toBe("invalid");
  });

  it("refuses an answer that isn't JSON, and a redirect", async () => {
    const notJson = await fakeServer((_request, response) => response.writeHead(201).end("<html>"));
    expect(await kindOf(createMolatAssetStore({ url: notJson.url, identity: identity() }).upload(file(), context))).toBe("invalid");
    const redirect = await fakeServer((_request, response) => response.writeHead(307, { location: "https://evil.example/assets/doc-1" }).end());
    expect(await kindOf(createMolatAssetStore({ url: redirect.url, identity: identity() }).upload(file(), context))).toBe("offline");
  });

  it("needs identity.token()", () => {
    expect(() => createMolatAssetStore({ url: "http://127.0.0.1:1", identity: { actor: { kind: "user", id: "ana" } } })).toThrow(TypeError);
  });
});
