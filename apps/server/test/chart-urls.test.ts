// Charts that follow a URL, end to end: a molat-server, its chart tools, an editor connected to the document, and a
// host on 127.0.0.1 that serves the CSV. The clock is the test's, so an hour passes at once.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Attrs, Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "@molat/sync";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { createTokenAuthorizer, signToken } from "../src/auth.ts";
import { maxUrlChartsPerDocument, type ChartUrlOptions } from "../src/chart-urls.ts";
import { createCollabServer, type CollabServer } from "../src/server.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const minute = 60_000;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };

interface Answer {
  status?: number;
  type?: string | null;
  body?: string;
  /** Waits for this before it answers. */
  after?: Promise<void>;
}

let host: Server;
let port = 0;
/** What the host answers, by path without the query. */
const answers = new Map<string, Answer>();
const hits = new Map<string, number>();
const hitsOf = (path: string) => hits.get(path) ?? 0;

beforeAll(async () => {
  host = createServer(async (request, response) => {
    const path = request.url!;
    hits.set(path, hitsOf(path) + 1);
    const { status = 200, type = "text/csv", body = "", after } = answers.get(path.split("?")[0]!) ?? { status: 404 };
    await after;
    response.writeHead(status, type === null ? {} : { "content-type": type }).end(body);
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  port = (host.address() as AddressInfo).port;
});
afterAll(async () => {
  host.closeAllConnections();
  await new Promise((resolve) => host.close(resolve));
});

const servers: CollabServer[] = [];
const clients: TestClient[] = [];
beforeEach(() => {
  answers.clear();
  hits.clear();
  answers.set("/sales.csv", { body: "Region,Sales\r\n\"North\",10" });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const at = (path: string) => `http://data.test:${port}${path}`;

async function start(chartUrls: ChartUrlOptions | null = {}) {
  let time = 0;
  const store = createMemoryStore();
  const server = createCollabServer({
    store,
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes: 1024 * 1024,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    roomIdleMs: 0,
    mcp: { rate: { perSecond: 1000, burst: 1000 } },
    ...(chartUrls === null
      ? {}
      : { chartUrls: { checkIntervalMs: 10, now: () => time, policy: { resolve: async (name) => [name === "private.test" ? "10.0.0.5" : "127.0.0.1"], isAllowedAddress: (address) => address === "127.0.0.1", ports: [port] }, ...chartUrls } }),
  });
  servers.push(server);
  const { port: serverPort } = await server.listen(0, "127.0.0.1");
  const base = `127.0.0.1:${serverPort}`;
  const tokenFor = (doc: string, sub: string) => signToken(secret, { sub, doc, access: "edit", exp: Math.floor(Date.now() / 1000) + 60, kind: "agent" });
  return {
    server,
    store,
    pass: (ms: number) => (time += ms),
    async tool(name: string, args: object, doc = "d1") {
      const response = await fetch(`http://${base}/mcp/${doc}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokenFor(doc, "bot")}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const { result } = (await response.json()) as { result: { isError?: boolean; structuredContent: any } };
      return { isError: result.isError === true, value: result.structuredContent };
    },
    async connect(blocks: object[] = [], doc = "d1") {
      const client = new TestClient(`ws://${base}/collab/${doc}?token=${tokenFor(doc, "alice")}`);
      clients.push(client);
      await client.synced;
      if (blocks.length > 0) {
        const binding = bindYDoc(client.doc, { onRemoteTransaction: () => {} });
        binding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block: block as never })));
        binding.destroy();
      }
      return client;
    },
  };
}

const paragraph = { id: "p1", type: "paragraph", content: [{ text: "Intro" }] };
const urlChart = (id: string, path: string, attrs: object = {}) => ({ id, type: "chart", attrs: { spec, csv: "Region,Sales\nOld,1\n", source: { url: at(path), refreshMinutes: 30 }, ...attrs } });
const chartsOf = (client: TestClient) => readDoc(client.doc).blocks.filter((block) => block.type === "chart");
const attrsOf = (client: TestClient, id: string) => readDoc(client.doc).blocks.find((block) => block.id === id)!.attrs as Attrs & { csv: string };
/** Long enough for several checks of the schedule. */
const someChecks = () => new Promise((resolve) => setTimeout(resolve, 80));

async function hashOf(tool: Awaited<ReturnType<typeof start>>["tool"], id: string): Promise<string> {
  let hash: string | undefined;
  for (let i = 0; i < 200 && hash === undefined; i++) {
    hash = (await tool("read_document", {})).value.blocks.find((block: { id: string }) => block.id === id)?.hash;
    if (hash === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return hash!;
}

describe("chart tools with a URL source", () => {
  it("creates a chart from the CSV at the address, and keeps the address", async () => {
    const { tool, connect } = await start();
    const editor = await connect([paragraph]);
    const expectedBlocks = { p1: await hashOf(tool, "p1") };
    const preview = await tool("create_chart", { at: { after: "p1" }, source: { url: at("/sales.csv") }, expectedBlocks, dryRun: true });
    expect(preview.isError).toBe(false);
    expect(chartsOf(editor)).toHaveLength(0);
    const made = await tool("create_chart", { at: { after: "p1" }, source: { url: at("/sales.csv"), refreshMinutes: 15 }, spec, expectedBlocks });
    expect(made.isError).toBe(false);
    await waitFor(() => chartsOf(editor).length === 1);
    expect(chartsOf(editor)[0]!.attrs).toEqual({ spec, csv: "Region,Sales\nNorth,10\n", source: { url: at("/sales.csv"), refreshMinutes: 15 } });
  });

  it("gives the fetch's or the chart's own error, and changes nothing", async () => {
    const { tool, connect } = await start();
    const editor = await connect([paragraph]);
    const expectedBlocks = { p1: await hashOf(tool, "p1") };
    const make = async (source: object, more: object = {}) => (await tool("create_chart", { at: { after: "p1" }, source, expectedBlocks, ...more })).value.error;
    answers.set("/page", { type: "text/html", body: "<p>" });
    answers.set("/down", { status: 503 });
    answers.set("/quote", { body: 'a,b\n"1,2' });
    answers.set("/large", { body: "a,b\n" + "1,2\n".repeat(70_000) });
    answers.set("/larger", { body: "x".repeat(900_000) });
    expect(await make({ url: at("/page") })).toMatchObject({ code: "unsupported-content", message: "Unsupported content type text/html" });
    expect(await make({ url: at("/down") })).toMatchObject({ code: "upstream-status", message: "Upstream answered 503" });
    expect(await make({ url: at("/quote") })).toMatchObject({ code: "unclosed_quote" });
    expect(await make({ url: at("/large") })).toMatchObject({ code: "input_too_large" });
    expect(await make({ url: at("/larger") })).toMatchObject({ code: "too-large" });
    expect(await make({ url: `http://private.test:${port}/sales.csv` })).toMatchObject({ code: "blocked-address" });
    expect(await make({ url: "http://data.test:22/" })).toMatchObject({ code: "blocked-port" });
    expect(await make({ url: at("/sales.csv") }, { spec: { ...spec, y: ["Profit"] } })).toMatchObject({ code: "unknown_column" });
    for (const source of [{ url: "ftp://data.test/a" }, { url: "http://a:b@data.test/a" }, { url: at("/sales.csv"), refreshMinutes: 1 }, { url: at("/sales.csv"), tableId: "t" }]) {
      expect(await make(source)).toMatchObject({ code: "invalid_spec" });
    }
    const before = hitsOf("/sales.csv");
    expect(await make({ url: at("/sales.csv") }, { csv: "a,b\n1,2" })).toMatchObject({ code: "invalid_request" });
    expect(hitsOf("/sales.csv")).toBe(before);
    expect(chartsOf(editor)).toHaveLength(0);
  });

  it("accepts CSV from a host that names no content type", async () => {
    const { tool, connect } = await start();
    await connect([paragraph]);
    answers.set("/untyped", { type: null, body: "Region,Sales\nWest,4\n" });
    const made = await tool("create_chart", { at: { after: "p1" }, source: { url: at("/untyped") }, expectedBlocks: { p1: await hashOf(tool, "p1") } });
    expect(made.isError).toBe(false);
  });

  it("moves a chart onto an address, keeps it there when only the spec changes, and takes it off", async () => {
    const { tool, connect } = await start();
    const editor = await connect([paragraph, { id: "c", type: "chart", attrs: { spec, csv: "Region,Sales\nOld,1\n", file: { url: "https://files.example/a.csv" } } }]);
    const update = async (args: object) => tool("update_chart", { blockId: "c", expectedBlocks: { c: await hashOf(tool, "c") }, ...args });
    expect((await update({ source: { url: at("/sales.csv") } })).isError).toBe(false);
    await waitFor(() => attrsOf(editor, "c").csv.includes("North"));
    expect(attrsOf(editor, "c")).toEqual({ spec, csv: "Region,Sales\nNorth,10\n", source: { url: at("/sales.csv") } });
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,99\n" });
    expect((await update({ spec: { ...spec, type: "bar" } })).isError).toBe(false);
    await waitFor(() => (attrsOf(editor, "c").spec as { type: string }).type === "bar");
    expect(attrsOf(editor, "c")).toEqual({ spec: { ...spec, type: "bar" }, csv: "Region,Sales\nNorth,10\n", source: { url: at("/sales.csv") } });
    expect(hitsOf("/sales.csv")).toBe(1);
    expect((await update({ source: null })).isError).toBe(false);
    await waitFor(() => attrsOf(editor, "c").source === undefined);
    expect(attrsOf(editor, "c").csv).toBe("Region,Sales\nNorth,10\n");
  });

  it("fetches nothing for a call that can't be applied, and that uses none of the actor's fetches", async () => {
    const { tool, connect } = await start({ rate: { perSecond: 0, burst: 1 } });
    await connect([paragraph, { id: "c", type: "chart", attrs: { spec, csv: "Region,Sales\nOld,1\n" } }]);
    const [p1, c] = [await hashOf(tool, "p1"), await hashOf(tool, "c")];
    const source = { url: at("/sales.csv") };
    const refused: [string, object, string][] = [
      ["create_chart", { at: { after: "p1" }, source, expectedBlocks: { p1: "old" } }, "version_conflict"],
      ["create_chart", { at: { parentId: null, index: 0 }, source, expectedBlocks: { $root: "old" } }, "version_conflict"],
      ["create_chart", { at: { after: "gone" }, source, expectedBlocks: { p1 } }, "expected_blocks_missing"],
      ["create_chart", { at: { after: "p1" }, source, spec: "x", expectedBlocks: { p1 } }, "invalid_request"],
      ["update_chart", { blockId: "c", source, expectedBlocks: { c: "old" } }, "version_conflict"],
      ["update_chart", { blockId: "p1", source, expectedBlocks: { p1 } }, "block_not_found"],
    ];
    for (const [name, args, code] of refused) expect((await tool(name, args)).value.error, JSON.stringify(args)).toMatchObject({ code });
    expect(hitsOf("/sales.csv")).toBe(0);
    expect((await tool("update_chart", { blockId: "c", source, expectedBlocks: { c } })).isError).toBe(false);
  });

  it("repeats only the start of a very long content type", async () => {
    const { tool, connect } = await start();
    await connect([paragraph]);
    answers.set("/long", { type: `text/${"x".repeat(5000)}` });
    const made = await tool("create_chart", { at: { after: "p1" }, source: { url: at("/long") }, expectedBlocks: { p1: await hashOf(tool, "p1") } });
    expect(made.value.error.code).toBe("unsupported-content");
    expect(made.value.error.message.length).toBeLessThan(200);
  });

  it("limits how many charts one actor fetches", async () => {
    const { tool, connect, pass } = await start({ rate: { perSecond: 1, burst: 1 } });
    await connect([paragraph]);
    const make = async () => tool("create_chart", { at: { after: "p1" }, source: { url: at("/sales.csv") }, expectedBlocks: { p1: await hashOf(tool, "p1") }, dryRun: true });
    expect((await make()).isError).toBe(false);
    expect((await make()).value.error).toMatchObject({ code: "rate_limited" });
    expect(hitsOf("/sales.csv")).toBe(1);
    pass(1000);
    expect((await make()).isError).toBe(false);
  });

  it("is refused by a server that does not fetch charts", async () => {
    const { tool, connect } = await start(null);
    await connect([paragraph, urlChart("c", "/sales.csv")]);
    const made = await tool("create_chart", { at: { after: "p1" }, source: { url: at("/sales.csv") }, expectedBlocks: { p1: await hashOf(tool, "p1") } });
    expect(made.value.error).toMatchObject({ code: "chart_urls_off" });
    await someChecks();
    expect(hits.size).toBe(0);
  });
});

describe("the schedule of charts that follow a URL", () => {
  it("fetches when a document is opened and then when each chart is due, and leaves everything else in the document alone", async () => {
    const { connect, pass } = await start();
    const editor = await connect([paragraph, urlChart("c", "/sales.csv"), urlChart("other", "/other.csv", { source: { tableId: "p1" } })]);
    await waitFor(() => attrsOf(editor, "c").csv.includes("North"));
    expect(attrsOf(editor, "c")).toEqual({ spec, csv: "Region,Sales\nNorth,10\n", source: { url: at("/sales.csv"), refreshMinutes: 30 } });
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,20\n" });
    pass(29 * minute);
    await someChecks();
    expect(hitsOf("/sales.csv")).toBe(1);
    pass(minute);
    await waitFor(() => attrsOf(editor, "c").csv.includes("20"));
    expect(hitsOf("/sales.csv")).toBe(2);
    expect(attrsOf(editor, "other").csv).toBe("Region,Sales\nOld,1\n");
    expect(readDoc(editor.doc).blocks[0]!.content).toEqual([{ text: "Intro" }]);
  });

  it("writes nothing when the data is the same, and is in nobody's undo history when it is not", async () => {
    const { connect, pass } = await start();
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => attrsOf(editor, "c").csv.includes("North"));
    const undo = new Y.UndoManager([editor.doc.getMap("blocks")]);
    let updates = 0;
    editor.doc.on("update", () => (updates += 1));
    pass(30 * minute);
    await waitFor(() => hitsOf("/sales.csv") === 2);
    await someChecks();
    expect(updates).toBe(0);
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,20\n" });
    pass(30 * minute);
    await waitFor(() => attrsOf(editor, "c").csv.includes("20"));
    expect(updates).toBe(1);
    expect(undo.undoStack).toHaveLength(0);
  });

  it("keeps the last data when a fetch fails, the data is not CSV or no longer fits the chart, and tries again when due", async () => {
    const { connect, pass } = await start();
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => attrsOf(editor, "c").csv.includes("North"));
    const bad: Answer[] = [{ status: 500 }, { type: "text/html", body: "<p>" }, { body: '"open' }, { body: "" }, { body: "Area,Sales\nNorth,1\n" }];
    for (const [i, answer] of bad.entries()) {
      answers.set("/sales.csv", answer);
      pass(30 * minute);
      await waitFor(() => hitsOf("/sales.csv") === i + 2);
      await someChecks();
      expect(hitsOf("/sales.csv")).toBe(i + 2);
      expect(attrsOf(editor, "c").csv).toBe("Region,Sales\nNorth,10\n");
    }
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,30\n" });
    pass(30 * minute);
    await waitFor(() => attrsOf(editor, "c").csv.includes("30"));
  });

  it("does not write over data a person typed, or an address they changed, while the fetch was under way", async () => {
    const { connect } = await start();
    let answer = () => {};
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,10\n", after: new Promise((resolve) => (answer = resolve)) });
    const editor = await connect([paragraph, urlChart("typed", "/sales.csv"), urlChart("moved", "/sales.csv"), urlChart("kept", "/sales.csv")]);
    await waitFor(() => hitsOf("/sales.csv") === 1);
    const binding = bindYDoc(editor.doc, { onRemoteTransaction: () => {} });
    const moved = { ...urlChart("moved", "/elsewhere.csv").attrs };
    binding.applyOperations([
      { type: "set_block", blockId: "typed", attrs: { spec, csv: "Region,Sales\nMine,5\n" } },
      { type: "set_block", blockId: "moved", attrs: moved },
    ]);
    binding.destroy();
    await someChecks();
    answer();
    await waitFor(() => attrsOf(editor, "kept").csv.includes("North"));
    expect(attrsOf(editor, "typed")).toEqual({ spec, csv: "Region,Sales\nMine,5\n" });
    expect(attrsOf(editor, "moved")).toEqual(moved);
    // Charts that share an address share its fetch.
    expect(hitsOf("/sales.csv")).toBe(1);
  });

  /** What an editor writes for a change of the chart, also when it is undone. */
  const setAttrs = (editor: TestClient, id: string, attrs: object) => {
    const binding = bindYDoc(editor.doc, { onRemoteTransaction: () => {} });
    binding.applyOperations([{ type: "set_block", blockId: id, attrs: attrs as Attrs }]);
    binding.destroy();
  };

  it("fetches again when an undo puts back the data from before a refresh, once", async () => {
    const { connect, pass } = await start();
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => attrsOf(editor, "c").csv.includes("10"));
    const before = attrsOf(editor, "c");
    setAttrs(editor, "c", { ...before, spec: { ...spec, type: "bar" } });
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,20\n" });
    pass(30 * minute);
    await waitFor(() => attrsOf(editor, "c").csv.includes("20"));
    // Two fetches, or three when the restyle reached the server while one was under way.
    const fetched = hitsOf("/sales.csv");
    setAttrs(editor, "c", before);
    expect(attrsOf(editor, "c").csv).toContain("10");
    await waitFor(() => attrsOf(editor, "c").csv.includes("20"));
    expect(attrsOf(editor, "c").spec).toEqual(spec);
    await someChecks();
    expect(hitsOf("/sales.csv")).toBe(fetched + 1);
  });

  it("fetches again when an undo puts back the data from before a chart tool brought in newer", async () => {
    const { connect, tool } = await start();
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => attrsOf(editor, "c").csv.includes("10"));
    const before = attrsOf(editor, "c");
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,20\n" });
    expect((await tool("update_chart", { blockId: "c", source: before.source, expectedBlocks: { c: await hashOf(tool, "c") } })).isError).toBe(false);
    await waitFor(() => attrsOf(editor, "c").csv.includes("20"));
    setAttrs(editor, "c", before);
    await waitFor(() => attrsOf(editor, "c").csv.includes("20"));
  });

  it("doesn't fetch again for a restyle when the address has never answered", async () => {
    const { connect } = await start();
    answers.set("/sales.csv", { status: 503 });
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => hitsOf("/sales.csv") === 1);
    await someChecks();
    for (const type of ["bar", "line"]) {
      setAttrs(editor, "c", { ...attrsOf(editor, "c"), spec: { ...spec, type } });
      await someChecks();
    }
    expect(hitsOf("/sales.csv")).toBe(1);
  });

  it("waits for the next fetch when the data put back can't be replaced", async () => {
    const { connect, pass } = await start();
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => attrsOf(editor, "c").csv.includes("10"));
    const before = attrsOf(editor, "c");
    setAttrs(editor, "c", { ...before, spec: { ...spec, x: "Area" } });
    answers.set("/sales.csv", { body: "Area,Sales\nNorth,20\n" });
    pass(30 * minute);
    await waitFor(() => attrsOf(editor, "c").csv.includes("20"));
    const fetched = hitsOf("/sales.csv");
    // The old settings name a column the new data doesn't have.
    setAttrs(editor, "c", before);
    await waitFor(() => hitsOf("/sales.csv") === fetched + 1);
    await someChecks();
    expect(hitsOf("/sales.csv")).toBe(fetched + 1);
    expect(attrsOf(editor, "c")).toEqual(before);
  });

  it("brings in the new data when a chart was restyled while the fetch was under way", async () => {
    const { connect } = await start();
    let answer = () => {};
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,10\n", after: new Promise((resolve) => (answer = resolve)) });
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => hitsOf("/sales.csv") === 1);
    setAttrs(editor, "c", { ...attrsOf(editor, "c"), spec: { ...spec, type: "bar" } });
    await someChecks();
    answer();
    await waitFor(() => attrsOf(editor, "c").csv.includes("10"));
    expect(attrsOf(editor, "c").spec).toEqual({ ...spec, type: "bar" });
    await someChecks();
    expect(hitsOf("/sales.csv")).toBe(2);
  });

  it("only fetches for documents someone has open, and not early when one is opened again", async () => {
    const { connect, pass } = await start();
    const editor = await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => attrsOf(editor, "c").csv.includes("North"));
    await clients.pop()!.close();
    pass(29 * minute);
    await someChecks();
    const again = await connect();
    await waitFor(() => chartsOf(again).length === 1);
    await someChecks();
    expect(hitsOf("/sales.csv")).toBe(1);
    await clients.pop()!.close();
    pass(60 * minute);
    await someChecks();
    expect(hitsOf("/sales.csv")).toBe(1);
    await connect();
    await waitFor(() => hitsOf("/sales.csv") === 2);
  });

  it("stops at shutdown, with a fetch under way", async () => {
    const { server, connect, pass } = await start();
    answers.set("/sales.csv", { body: "Region,Sales\nNorth,10\n", after: new Promise(() => {}) });
    await connect([paragraph, urlChart("c", "/sales.csv")]);
    await waitFor(() => hitsOf("/sales.csv") === 1);
    const startedAt = Date.now();
    await server.close();
    expect(Date.now() - startedAt).toBeLessThan(4000);
    pass(60 * minute);
    await someChecks();
    expect(hitsOf("/sales.csv")).toBe(1);
  });

  it("refreshes at most 20 charts of a document, and a document's budget of addresses", async () => {
    const { connect } = await start({ rate: { perSecond: 1, burst: 5 } });
    const charts = Array.from({ length: 30 }, (_, i) => urlChart(`c${String(i).padStart(2, "0")}`, "/sales.csv"));
    const editor = await connect([paragraph, ...charts]);
    const refreshed = () => chartsOf(editor).filter((chart) => (chart.attrs as { csv: string }).csv.includes("North")).length;
    await waitFor(() => refreshed() === maxUrlChartsPerDocument);
    await someChecks();
    expect(refreshed()).toBe(maxUrlChartsPerDocument);
    const many = await connect(Array.from({ length: 30 }, (_, i) => urlChart(`c${i}`, `/sales.csv?n=${i}`)), "d2");
    await waitFor(() => chartsOf(many).filter((chart) => (chart.attrs as { csv: string }).csv.includes("North")).length === 5);
    await someChecks();
    expect([...hits.keys()].filter((path) => path.includes("?n="))).toHaveLength(5);
  });

  it("reads the worst answers it accepts within the time budget", async () => {
    const { tool, connect } = await start({ rate: { perSecond: 1000, burst: 1000 } });
    await connect([paragraph]);
    const expectedBlocks = { p1: await hashOf(tool, "p1") };
    const worst = ['"'.repeat(262_143), '""'.repeat(131_000), ",".repeat(262_144), "\n".repeat(262_144), "\"a\"\"\n".repeat(43_000), "a;b,c\t|".repeat(37_000)];
    for (const [i, body] of worst.entries()) {
      answers.set(`/worst${i}`, { body });
      const read = () => tool("create_chart", { at: { after: "p1" }, source: { url: at(`/worst${i}`) }, expectedBlocks, dryRun: true });
      await read();
      const { ms, value } = await timeFastestAsync(read);
      expect(ms, `worst ${i}`).toBeLessThan(timeBudgetMs());
      // Some of these are CSV; the rest fail with an error of the reader or the chart.
      if (value.isError) expect(value.value.error.code).not.toBe("internal_error");
    }
  }, 60_000);
});
