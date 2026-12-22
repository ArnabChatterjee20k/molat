import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import * as Y from "yjs";
import type { Block, Operation } from "@molat/engine";
import { bindYDoc } from "@molat/sync";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import { createCollabServer, type CollabServer, type CollabServerOptions } from "../src/server.ts";
import { createMemoryStore } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];
const pptxType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const heading = (id: string, text: string): Block => ({ id, type: "heading", attrs: { level: 1 }, content: [{ text }] });
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const notes = (id: string, text: string): Block => ({ id, type: "notes", children: [paragraph(`${id}-p`, text)] });

/** A server whose store already holds these documents, as if editors had written them. */
async function start(documents: Record<string, Block[]> = {}, slidesExport: CollabServerOptions["slidesExport"] | null = {}, afterwards: (ydoc: Y.Doc) => void = () => {}) {
  const store = createMemoryStore();
  for (const [documentId, blocks] of Object.entries(documents)) {
    const ydoc = new Y.Doc();
    const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    binding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
    binding.destroy();
    afterwards(ydoc);
    store.documents.set(documentId, { snapshot: Y.encodeStateAsUpdate(ydoc), snapshotVersion: 1, updates: [] });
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

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("GET /export/<documentId>/slides.pptx", () => {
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

  it("refuses a document over the PDF export's size caps with 413 and a message that names nothing in it", async () => {
    const big = [heading("h", "T"), ...Array.from({ length: 21 }, (_, i) => paragraph(`p${i}`, "secret".repeat(17_000)))];
    const base = await start({ big });
    await (await download(base, "big", "", { bearer: token("big", "read", "warm-up") })).arrayBuffer();
    const started = performance.now();
    const response = await download(base, "big");
    expect(performance.now() - started).toBeLessThan(timeBudgetMs());
    expect(response.status).toBe(413);
    const body = await response.json();
    expect(body).toEqual({ error: { code: "too_large", message: "The document is too large to download as slides." } });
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
