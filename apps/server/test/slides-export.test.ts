import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import * as Y from "yjs";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportPptx } from "@molat/convert";
import { defaultSchemaSpec, type Block, type Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "@molat/sync";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import type { Room } from "../src/room.ts";
import { createSlidesExportRoute } from "../src/slides-export.ts";
import { createCollabServer, type CollabServer, type CollabServerOptions } from "../src/server.ts";
import { createSlidesWriter, type SlidesWriterLimits } from "../src/slides-writer.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];
const pptxType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const heading = (id: string, text: string): Block => ({ id, type: "heading", attrs: { level: 1 }, content: [{ text }] });
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const notes = (id: string, text: string): Block => ({ id, type: "notes", children: [paragraph(`${id}-p`, text)] });

/** The Yjs state of a document holding these blocks, as if editors had written it. */
function stateOf(blocks: Block[], afterwards: (ydoc: Y.Doc) => void = () => {}): Uint8Array {
  const ydoc = new Y.Doc();
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  binding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  binding.destroy();
  afterwards(ydoc);
  return Y.encodeStateAsUpdate(ydoc);
}

/** A server whose store already holds these documents, as if editors had written them. */
async function start(documents: Record<string, Block[]> = {}, slidesExport: CollabServerOptions["slidesExport"] | null = {}, afterwards: (ydoc: Y.Doc) => void = () => {}) {
  const store = createMemoryStore();
  for (const [documentId, blocks] of Object.entries(documents)) {
    store.documents.set(documentId, { snapshot: stateOf(blocks, afterwards), snapshotVersion: 1, updates: [] });
  }
  const server = createCollabServer({
    store,
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes: 1024 * 1024,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    roomIdleMs: 0,
    ...(slidesExport === null ? {} : { slidesExport }),
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return `http://127.0.0.1:${port}`;
}

function token(doc: string, access: Access = "read", sub = "reader"): string {
  return signToken(secret, { sub, doc, access, exp: Math.floor(Date.now() / 1000) + 60 });
}

function download(base: string, doc: string, query = "", init: RequestInit & { bearer?: string | null } = {}) {
  const { bearer = token(doc), ...rest } = init;
  return fetch(`${base}/export/${doc}/slides.pptx${query}`, { ...rest, headers: { ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), ...(rest.headers as Record<string, string>) } });
}

/** The text of each slide in the deck, in order. */
function slideTexts(bytes: Uint8Array): string[] {
  const files = unzipSync(bytes);
  const slides = Object.keys(files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  slides.sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  return slides.map((name) => [...strFromU8(files[name]!).matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((match) => match[1]).join(" "));
}

const folder = mkdtempSync(join(tmpdir(), "molat-slides-"));
afterAll(() => rmSync(folder, { recursive: true }));
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A writer whose process runs this JavaScript instead of writing a deck. */
function writerRunning(source: string, limits: SlidesWriterLimits = {}) {
  return createSlidesWriter(limits, writerProgram(source));
}
function writerProgram(source: string): string {
  const program = join(folder, `${programs++}.mjs`);
  writeFileSync(program, source);
  return program;
}
let programs = 0;

/** A program that never ends, and the id of each process that runs it. */
function endless(limits: SlidesWriterLimits = {}) {
  const log = join(folder, `${programs}.log`);
  writeFileSync(log, "");
  const writer = writerRunning(`import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, process.pid + "\\n"); for (;;);`, limits);
  return { writer, processIds: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map(Number) };
}

function isRunning(processId: number): boolean {
  try {
    return process.kill(processId, 0);
  } catch {
    return false;
  }
}

/** Decks are written at low priority, so a busy machine can take many times longer; no test here measures speed. */
const patient = { timeout: 60_000 };

describe("GET /export/<documentId>/slides.pptx", patient, () => {
  const deck = [heading("h1", "Intro"), paragraph("a1", "Hello"), notes("n1", "Say hi"), heading("h2", "Next"), paragraph("b1", "Bye")];

  it("sends the document as a deck to a caller with read access", async () => {
    const base = await start({ d1: deck });
    const response = await download(base, "d1");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(pptxType);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="d1.pptx"');
    expect(response.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Number(response.headers.get("content-length"))).toBe(bytes.byteLength);
    expect(slideTexts(bytes)).toEqual(["Intro Hello", "Next Bye"]);
    // Speaker notes go to the notes page, not the slide.
    expect(Object.keys(unzipSync(bytes)).some((name) => name.startsWith("ppt/notesSlides/"))).toBe(true);
  });

  it("shows a block the schema doesn't allow where it is as editors do", async () => {
    // A paragraph with a line break and a mention became code in the stored document.
    const mixed: Block = { id: "x", type: "paragraph", content: [{ text: "run", marks: [{ type: "bold" }] }, { type: "mention", attrs: { id: "u", label: "Ada" } }] };
    const base = await start({ d1: [heading("h1", "Intro"), mixed] }, {}, (ydoc) => ydoc.getMap<Y.Map<unknown>>("blocks").get("x")!.set("type", "code_block"));
    const response = await download(base, "d1");
    expect(response.status).toBe(200);
    expect(slideTexts(new Uint8Array(await response.arrayBuffer())).join(" ")).toContain("run@Ada");
  });

  it("splits as the headingLevel and notesType options say", async () => {
    const base = await start({ d1: [heading("h1", "One"), { id: "h2", type: "heading", attrs: { level: 2 }, content: [{ text: "Two" }] }, paragraph("p", "x")] });
    expect(slideTexts(new Uint8Array(await (await download(base, "d1")).arrayBuffer()))).toHaveLength(1);
    expect(slideTexts(new Uint8Array(await (await download(base, "d1", "?headingLevel=2")).arrayBuffer()))).toEqual(["One", "Two x"]);
    expect((await download(base, "d1", "?notesType=aside")).status).toBe(200);
  });

  it("sends one empty slide for a document nobody has written", async () => {
    const base = await start();
    const response = await download(base, "empty");
    expect(response.status).toBe(200);
    expect(slideTexts(new Uint8Array(await response.arrayBuffer()))).toEqual([""]);
  });

  it("sends one empty slide for a document whose blocks were all removed", async () => {
    const base = await start({ d1: deck }, {}, (ydoc) => ydoc.getMap("blocks").clear());
    const response = await download(base, "d1");
    expect(response.status).toBe(200);
    expect(slideTexts(new Uint8Array(await response.arrayBuffer()))).toEqual([""]);
  });

  it("refuses callers without a valid token for the document", async () => {
    const base = await start({ d1: deck });
    for (const bearer of [null, "nonsense", token("other")]) {
      const response = await download(base, "d1", "", { bearer });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.json()).toEqual({ error: { code: "unauthorized", message: "A valid bearer token for this document is required." } });
    }
  });

  it("refuses other methods, a body, long URLs, bad options and bad document ids", async () => {
    const base = await start({ d1: deck });
    const post = await download(base, "d1", "", { method: "POST", body: "x" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    // fetch won't send a GET with a body; a raw request with one is refused.
    expect((await rawGetWithBody(base, "/export/d1/slides.pptx", token("d1"))).startsWith("HTTP/1.1 413")).toBe(true);
    expect((await download(base, "d1", `?notesType=${"n".repeat(3000)}`)).status).toBe(414);
    for (const query of ["?headingLevel=0", "?headingLevel=7", "?headingLevel=1.5", "?notesType=", "?notesType=a%20b", `?notesType=${"n".repeat(101)}`]) {
      const response = await download(base, "d1", query);
      expect(response.status, query).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect((await download(base, "bad.id")).status).toBe(404);
  });

  it("refuses a document over the PDF export's size caps with 413 before writing a deck, and names nothing in it", async () => {
    const big = [heading("h", "T"), ...Array.from({ length: 21 }, (_, i) => paragraph(`p${i}`, "secret".repeat(17_000)))];
    // The real program, with a deck writer that fails if it is ever reached.
    const failing = 'data:text/javascript,export function exportPptx() { throw new Error("reached"); }';
    const writer = writerRunning(`
      import { registerHooks } from "node:module";
      registerHooks({ resolve: (name, context, next) => (name === "@molat/convert" ? { url: ${JSON.stringify(failing)}, shortCircuit: true } : next(name, context)) });
      await import(${JSON.stringify(new URL("../src/write-slides.ts", import.meta.url).href)});`);
    const base = await start({ big, d1: deck }, { writer });
    const response = await download(base, "big");
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: { code: "too_large", message: "The document is too large to download as slides." } });
    expect((await download(base, "d1")).status).toBe(500);
  });

  it("refuses a deck larger than the output cap with 413", async () => {
    const base = await start({ d1: deck }, { maxOutputBytes: 100 });
    const response = await download(base, "d1");
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: { code: "too_large", message: "The deck is too large to download." } });
  });

  it("limits downloads per actor with 429", async () => {
    const base = await start({ d1: deck }, { rate: { perSecond: 0.001, burst: 2 } });
    expect((await download(base, "d1")).status).toBe(200);
    expect((await download(base, "d1")).status).toBe(200);
    const limited = await download(base, "d1");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    // Another actor has its own budget.
    expect((await download(base, "d1", "", { bearer: token("d1", "read", "someone-else") })).status).toBe(200);
  });

  it("is not served unless the server is given slidesExport", async () => {
    const base = await start({ d1: deck }, null);
    expect((await download(base, "d1")).status).toBe(404);
  });
});

describe("writing decks away from the rooms", patient, () => {
  const small = [heading("h", "Title"), paragraph("p", "Text")];

  it("sends the same file as writing the live document directly", async () => {
    const blocks = [
      ...[1, 2, 3].flatMap((n) => [heading(`h${n}`, `Slide ${n}`), paragraph(`p${n}`, "é世界 😀 & <text>"), notes(`n${n}`, "Say hi")]),
      { id: "i", type: "image", attrs: { src: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" } },
    ];
    const base = await start({ d1: blocks });
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, stateOf(blocks));
    for (const [query, options] of [["", {}], ["?headingLevel=2&notesType=paragraph", { headingLevel: 2, notesType: "paragraph" }]] as const) {
      const sent = Buffer.from(await (await download(base, "d1", query)).arrayBuffer());
      expect(sent.equals(await exportPptx(readDoc(ydoc, defaultSchemaSpec), options)), query).toBe(true);
    }
  });

  it("keeps a room answering while the largest document it accepts is written", { timeout: 120_000 }, async () => {
    // Runs of one character cost the most to read for their size; this is just under the 8 MiB a document may reach.
    const run = (k: number) => ({ text: "a", ...(k % 2 === 1 ? { marks: [{ type: "bold" }] } : {}) });
    const large = Array.from({ length: 440 }, (_, i): Block => ({ id: `p${i}`, type: "paragraph", content: Array.from({ length: 600 }, (_, k) => run(k)) }));
    const base = await start({ large, room: small }, { timeoutMs: 100_000 });
    const connect = async (actor: string) => {
      const client = new TestClient(`${base.replace("http", "ws")}/collab/room`, ["molat", `molat.token.${token("room", "edit", actor)}`]);
      await client.synced;
      return client;
    };
    const [writer, reader] = [await connect("ada"), await connect("bob")];
    // Loads the large document first: only the download is timed.
    const holder = new TestClient(`${base.replace("http", "ws")}/collab/large`, ["molat", `molat.token.${token("large")}`]);
    await holder.synced;

    const started = performance.now();
    let took = 0;
    const downloaded = download(base, "large").then(async (response) => {
      await response.arrayBuffer();
      took = performance.now() - started;
      return response.status;
    });
    let slowest = 0;
    for (let edit = 0; took === 0; edit++) {
      const sent = performance.now();
      writer.doc.getMap("test").set("edit", edit);
      while (reader.doc.getMap("test").get("edit") !== edit) await new Promise((resolve) => setTimeout(resolve, 5));
      slowest = Math.max(slowest, performance.now() - sent);
      // Stays under the rate of messages a client may send, however long the download takes.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await downloaded).toBe(200);
    // Written on the server's own thread, one edit waits for nearly the whole download.
    expect(slowest).toBeLessThan(took / 3);
    await Promise.all([writer.close(), reader.close(), holder.close()]);
  });

  it("refuses a deck that takes too long with 413, and ends its process", async () => {
    const { writer, processIds } = endless({ timeoutMs: 1500 });
    const base = await start({ d1: small }, { writer });
    const response = await download(base, "d1");
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: { code: "too_large", message: "The document takes too long to write as slides." } });
    expect(processIds().filter(isRunning)).toEqual([]);
  });

  it("refuses a deck that takes too much memory with 413, whatever memory the server was given, and keeps serving", async () => {
    const before = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = "--max-old-space-size=4096";
    try {
      const base = await start({ large: Array.from({ length: 6000 }, (_, i) => heading(`h${i}`, "T")), d1: small }, { maxHeapMb: 40 });
      const response = await download(base, "large");
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: { code: "too_large", message: "The document takes too much memory to write as slides." } });
      expect((await download(base, "d1")).status).toBe(200);
    } finally {
      if (before === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = before;
    }
  });

  it("answers 503 when the document takes too long to load, and gives its turn to the next download", async () => {
    const writer = createSlidesWriter({ timeoutMs: 200 }, writerProgram("process.stdout.write('deck')"));
    const signal = new AbortController().signal;
    const never = () => new Promise<never>(() => {});
    const first = writer.write(never, {}, signal).catch((error: { code: string }) => error.code);
    const second = writer.write(async () => new Uint8Array(), {}, signal, never).catch((error: { code: string }) => error.code);
    expect(await first).toBe("stalled");
    // The turn moved on; a stalled last check, or a slow start of the process, ends the second one too.
    expect(["stalled", "too_slow"]).toContain(await second);

    const route = createSlidesExportRoute({
      authorize: createTokenAuthorizer(secret),
      isDocumentId: () => true,
      openRoom: () => ({ room: never(), release: () => {} }),
      timeoutMs: 200,
    });
    const http = createServer((request, response) => void route.handle(request, response, "d1", signal));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const response = await download(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, "d1");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: "unavailable", message: "The document could not be loaded; retry later." } });
    http.close();
  });

  it("refuses with 401 when access ends while waiting for a turn or while the deck is written", async () => {
    const granted = { actor: "reader", access: "read" } as const;
    const expired = { ...granted, expiresAt: Date.now() - 1 };
    // What each check answers, in order: on arrival, before the document is read, before the file is sent.
    for (const answers of [[granted, null], [granted, expired], [granted, { ...granted, actor: "other" }], [granted, granted, null], [granted, granted, expired]]) {
      let checks = 0;
      let documentsRead = 0;
      const route = createSlidesExportRoute({
        authorize: async () => answers[checks++]!,
        isDocumentId: () => true,
        openRoom: () => (documentsRead++, { room: Promise.resolve({ doc: new Y.Doc() } as Room), release: () => {} }),
        writer: writerRunning("process.stdout.write('deck')"),
      });
      const http = createServer((request, response) => void route.handle(request, response, "d1", new AbortController().signal));
      await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
      const response = await download(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, "d1");
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
      expect(checks).toBe(answers.length);
      expect(documentsRead).toBe(answers.length - 2);
      http.close();
    }
  });

  it.skipIf(process.platform === "win32")("ends the process when the server is killed", async () => {
    const program = fileURLToPath(new URL("../src/write-slides.ts", import.meta.url));
    // Its input is this test's pipe, which stays open, so only the server's end can end it.
    const server = spawn(process.execPath, ["-e", `const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(program)}, "{}", String(process.pid)], { stdio: [3, "ignore", "ignore"] }); console.log(child.pid); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "ignore", "pipe"] });
    const writerId = Number(await new Promise<Buffer>((resolve) => server.stdout!.once("data", resolve)));
    server.kill("SIGKILL");
    await waitFor(() => !isRunning(writerId), 30_000);
    server.stdio[3]!.destroy();
  });

  it("answers 500 when writing crashes, without saying why, and keeps serving", async () => {
    for (const source of ['throw new Error("secret detail")', "process.exit(3)", 'process.kill(process.pid, "SIGSEGV"); setInterval(() => {}, 1000)']) {
      const base = await start({ d1: small }, { writer: writerRunning(source) });
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await download(base, "d1");
        expect(response.status, source).toBe(500);
        expect(await response.json()).toEqual({ error: { code: "internal_error", message: "The slides could not be written." } });
      }
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    }
  });

  it("ends the process when the client goes away, and gives its turn to the next download", async () => {
    const { writer, processIds } = endless();
    const base = await start({ d1: small }, { writer });
    const client = new AbortController();
    const first = download(base, "d1", "", { signal: client.signal }).catch(() => "gone");
    await waitFor(() => processIds().length === 1, 30_000);
    // Waits for the first to finish, and has no process of its own yet.
    const next = new AbortController();
    const second = download(base, "d1", "", { signal: next.signal }).catch(() => "gone");
    client.abort();
    expect(await first).toBe("gone");
    await waitFor(() => processIds().length === 2, 30_000);
    expect(processIds().map(isRunning)).toEqual([false, true]);
    next.abort();
    expect(await second).toBe("gone");
    await waitFor(() => !processIds().some(isRunning), 30_000);
  });

  it("answers 503 to a download past the queue", async () => {
    const { writer, processIds } = endless({ maxQueued: 1 });
    const base = await start({ d1: small }, { writer });
    const clients = new AbortController();
    const send = () => download(base, "d1", "", { signal: clients.signal });
    const first = send().catch(() => "gone");
    await waitFor(() => processIds().length === 1, 30_000);
    // Of the next two, one waits for its turn and the other is refused.
    const two = [send(), send()];
    const refused = await Promise.race(two);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(await refused.json()).toEqual({ error: { code: "unavailable", message: "The server is busy; retry later." } });
    clients.abort();
    expect(await first).toBe("gone");
    expect((await Promise.allSettled(two)).filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("frees a waiting download's place when its client leaves", async () => {
    const { writer } = endless({ maxQueued: 1 });
    const state = async () => new Uint8Array();
    const clients = [new AbortController(), new AbortController(), new AbortController()];
    const [first, second] = clients.slice(0, 2).map((client) => writer.write(state, {}, client.signal).catch((error: { code: string }) => error.code));
    await expect(writer.write(state, {}, clients[2]!.signal)).rejects.toMatchObject({ code: "busy" });
    clients[1]!.abort();
    expect(await second).toBe("cancelled");
    const third = writer.write(state, {}, clients[2]!.signal).catch((error: { code: string }) => error.code);
    writer.close();
    expect([await first, await third]).toEqual(["closed", "closed"]);
  });

  it("answers running and waiting downloads with 503 when the server shuts down, and ends the process", async () => {
    const { writer, processIds } = endless({ maxQueued: 1 });
    const base = await start({ d1: small }, { writer });
    const downloads = [download(base, "d1")];
    await waitFor(() => processIds().length === 1, 30_000);
    // Of these two, one is refused at once, so the other is waiting.
    const two = [0, 1].map(async (at) => ({ at, response: await download(base, "d1") }));
    const refused = await Promise.race(two);
    downloads.push(two[1 - refused.at]!.then(({ response }) => response));
    await servers.pop()!.close();
    for (const answer of downloads) {
      const response = await answer;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "unavailable", message: "The server is shutting down." } });
    }
    await waitFor(() => !processIds().some(isRunning), 30_000);
    expect(processIds()).toHaveLength(1);
  });

  // Only an unprivileged process is refused a higher priority, so as root (some containers) this passes either way.
  it.skipIf(process.platform === "win32")("writes a deck when the server itself runs at a low priority", () => {
    const program = fileURLToPath(new URL("../src/write-slides.ts", import.meta.url));
    const written = spawnSync("nice", ["-n", "15", process.execPath, program, "{}", String(process.pid)], { input: stateOf(small), maxBuffer: 1024 * 1024 });
    expect(written.stderr.toString()).not.toContain("Error");
    expect(slideTexts(written.stdout)).toEqual(["Title Text"]);
  });

  it("keeps the server's environment from the process", async () => {
    process.env.MOLAT_TEST_ONLY = "secret";
    try {
      const writer = writerRunning("process.stdout.write(JSON.stringify(process.env))");
      expect(Buffer.from(await writer.write(async () => new Uint8Array(), {}, new AbortController().signal)).toString()).not.toContain("MOLAT_TEST_ONLY");
    } finally {
      delete process.env.MOLAT_TEST_ONLY;
    }
  });
});

/** Sends a GET with a body, which fetch refuses to do, and returns the raw reply. */
async function rawGetWithBody(base: string, path: string, bearer: string): Promise<string> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${hostname}\r\nAuthorization: Bearer ${bearer}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`);
    });
    let reply = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (reply += chunk));
    socket.on("end", () => resolve(reply));
    socket.on("error", reject);
  });
}
