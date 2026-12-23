import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { blockHash, createEditor, createSchema, createState, defaultSchemaSpec, defineBlock, fail, findBlock, MAX_NESTING, ok, runAgentEdit, schemaWithBlocks, type Doc, type EditorChange, type Operation } from "@molat/engine";
import { chartBlock, readCsv, writeCsv } from "@molat/charts";
import { bindEditor, bindYDoc, createPresence, readDoc, type Presence } from "@molat/sync";
import { timeBudgetMs, timeFastest, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import { createCollabServer, type CollabServer, type CollabServerOptions } from "../src/server.ts";
import type { McpEdit } from "../src/mcp.ts";
import { chartsKeepingData } from "../src/mcp-charts.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];
const clients: TestClient[] = [];

const counter = defineBlock({
  type: "counter",
  spec: { kind: "atom", attrs: { count: { default: 0, validate: (value) => Number.isInteger(value) && (value as number) >= 0 } } },
  commands: {
    insertCounter: (context, args) => {
      if (!Number.isInteger(args.count ?? 0)) return fail("invalid_arguments", "count must be an integer.", "Pass { count: 3 }.");
      const id = context.createBlockId();
      return ok({ ops: [{ type: "insert_block", parentId: null, index: context.doc.blocks.length, block: { id, type: "counter", attrs: { count: (args.count as number) ?? 0 } } }] });
    },
  },
});

async function start(mcp: NonNullable<CollabServerOptions["mcp"]> = {}, extra: Partial<CollabServerOptions> = {}) {
  const server = createCollabServer({
    store: createMemoryStore(),
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes: 1024 * 1024,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    roomIdleMs: 0,
    ...extra,
    // Tests poll and call in quick succession; the rate limit has its own test.
    mcp: { rate: { perSecond: 1000, burst: 1000 }, ...mcp },
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { base: `127.0.0.1:${port}`, metrics: server.metrics };
}

function token(doc: string, access: Access = "edit", sub = "writer-bot", kind: "user" | "agent" | "system" = "agent"): string {
  return signToken(secret, { sub, doc, access, exp: Math.floor(Date.now() / 1000) + 60, kind });
}

interface Reply {
  status: number;
  headers: Headers;
  json: any;
}

async function post(base: string, doc: string, body: string, bearer: string | null = token(doc), headers: Record<string, string> = {}): Promise<Reply> {
  const response = await fetch(`http://${base}/mcp/${doc}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), ...headers },
    body,
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: text === "" ? null : JSON.parse(text) };
}

function rpc(base: string, doc: string, method: string, params?: unknown, bearer: string | null = token(doc), headers: Record<string, string> = {}): Promise<Reply> {
  return post(base, doc, JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }), bearer, headers);
}

/** Calls a tool and returns its structured result, with `isError` kept on the side. */
async function tool(base: string, doc: string, name: string, args: unknown, bearer: string | null = token(doc), headers: Record<string, string> = {}) {
  const reply = await rpc(base, doc, "tools/call", { name, arguments: args }, bearer, headers);
  expect(reply.status).toBe(200);
  expect(reply.json.error).toBeUndefined();
  const result = reply.json.result;
  return { isError: result.isError === true, value: result.structuredContent as any, text: result.content[0].text as string };
}

/** An editor connected to the document, with its blocks inserted. It sees whatever the agent changes. */
async function editorWith(base: string, doc: string, blocks: object[]): Promise<TestClient> {
  const client = new TestClient(`ws://${base}/collab/${doc}?token=${token(doc, "edit", "alice", "user")}`);
  clients.push(client);
  await client.synced;
  const binding = bindYDoc(client.doc, { onRemoteTransaction: () => {} });
  binding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block: block as never })));
  // The server has the blocks once an agent can read them.
  const deadline = Date.now() + 5000;
  for (;;) {
    const read = await tool(base, doc, "read_document", {});
    if (read.value.blocks.length >= blocks.length) break;
    if (Date.now() > deadline) throw new Error("the server never got the seed blocks");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return client;
}

const textOf = (client: TestClient): string[] =>
  readDoc(client.doc).blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "￼")).join(""));

const paragraph = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("MCP protocol", () => {
  it("answers initialize, ping and tools/list, and accepts notifications", async () => {
    const { base } = await start();
    const init = await rpc(base, "d1", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.status).toBe(200);
    expect(init.json.id).toBe(1);
    expect(init.json.result.protocolVersion).toBe("2025-06-18");
    expect(init.json.result.capabilities.tools).toBeDefined();
    expect(init.json.result.serverInfo.name).toBe("molat-server");
    // An unknown version is answered with one the server speaks.
    const other = await rpc(base, "d1", "initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(other.json.result.protocolVersion).toBe("2025-06-18");

    expect((await rpc(base, "d1", "ping")).json.result).toEqual({});

    const list = await rpc(base, "d1", "tools/list");
    const names = list.json.result.tools.map((entry: { name: string }) => entry.name);
    expect(names).toEqual(["read_document", "search_document", "insert_blocks", "replace_text", "resolve_suggestions", "slides_outline", "slides_read", "slides_update", "patch_document", "create_chart", "update_chart"]);
    for (const entry of list.json.result.tools) {
      expect(entry.inputSchema.type).toBe("object");
      expect(typeof entry.description).toBe("string");
    }

    const notified = await post(base, "d1", JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(notified.status).toBe(202);
  });

  it("honours the MCP-Protocol-Version header: supported versions and none are served, others get 400", async () => {
    const { base } = await start();
    for (const version of ["2025-06-18", "2025-03-26", "2024-11-05"]) {
      expect((await rpc(base, "d1", "ping", undefined, token("d1"), { "mcp-protocol-version": version })).status, version).toBe(200);
    }
    expect((await rpc(base, "d1", "ping")).status).toBe(200);
    for (const version of ["2099-01-01", "latest", ""]) {
      const refused = await rpc(base, "d1", "ping", undefined, token("d1"), { "mcp-protocol-version": version });
      expect(refused.status, version).toBe(400);
      expect(refused.json.error.code, version).toBe(-32600);
      expect(refused.json.error.message).toMatch(/MCP-Protocol-Version/);
    }
  });

  it("lists the commands of registered custom blocks beside the built-in tools", async () => {
    const { base } = await start({ blocks: [counter] });
    const names = (await rpc(base, "d1", "tools/list")).json.result.tools.map((entry: { name: string }) => entry.name);
    expect(names).toContain("block_insertCounter");
    expect(names).toContain("read_document");
    const readOnly = (await rpc(base, "d1", "tools/list", undefined, token("d1", "read"))).json.result.tools.map((entry: { name: string }) => entry.name);
    expect(readOnly).toEqual(["read_document", "search_document", "slides_outline", "slides_read"]);
  });

  it("refuses what it can't serve with JSON-RPC errors", async () => {
    const { base } = await start();
    const unknown = await rpc(base, "d1", "resources/list");
    expect(unknown.status).toBe(200);
    expect(unknown.json.error.code).toBe(-32601);
    expect(unknown.json.id).toBe(1);

    const notJson = await post(base, "d1", "{not json");
    expect(notJson.status).toBe(400);
    expect(notJson.json.error.code).toBe(-32700);
    expect(notJson.json.id).toBeNull();

    const batch = await post(base, "d1", JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    expect(batch.json.error.code).toBe(-32600);

    const noMethod = await post(base, "d1", JSON.stringify({ jsonrpc: "2.0", id: 7 }));
    expect(noMethod.json.error.code).toBe(-32600);

    const noTool = await rpc(base, "d1", "tools/call", { name: "no_such_tool", arguments: {} });
    expect(noTool.json.error.code).toBe(-32602);

    const badArguments = await rpc(base, "d1", "tools/call", { name: "read_document", arguments: [1] });
    expect(badArguments.json.error.code).toBe(-32602);

    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(`http://${base}/mcp/d1`, { method, headers: { authorization: `Bearer ${token("d1")}` } });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
    expect((await fetch(`http://${base}/mcp/bad%20id`, { method: "POST" })).status).toBe(404);
  });

  it("is off unless the server is given `mcp`", async () => {
    const server = createCollabServer({ store: createMemoryStore(), authorize: createTokenAuthorizer(secret), maxMessageBytes: 64 * 1024, flushIntervalMs: 5, compactAfterUpdates: 1000 });
    servers.push(server);
    const { port } = await server.listen(0, "127.0.0.1");
    expect((await fetch(`http://127.0.0.1:${port}/mcp/d1`, { method: "POST", body: "{}" })).status).toBe(405);
  });
});

describe("MCP auth", () => {
  it("refuses calls without a valid token for the document", async () => {
    const { base } = await start();
    expect((await rpc(base, "d1", "ping", undefined, null)).status).toBe(401);
    expect((await rpc(base, "d1", "ping", undefined, "not-a-token")).status).toBe(401);
    const forOtherDocument = await rpc(base, "d1", "ping", undefined, token("d2"));
    expect(forOtherDocument.status).toBe(401);
    expect(forOtherDocument.headers.get("www-authenticate")).toBe("Bearer");
    const expired = signToken(secret, { sub: "bot", doc: "d1", access: "edit", exp: Math.floor(Date.now() / 1000) - 5, kind: "agent" });
    expect((await rpc(base, "d1", "ping", undefined, expired)).status).toBe(401);
  });

  it("lets a read-only principal read and search but not edit", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "hello world")]);
    const reader = token("d1", "read", "reader-bot");
    const read = await tool(base, "d1", "read_document", {}, reader);
    expect(read.isError).toBe(false);
    expect(read.value.blocks[0].id).toBe("p1");
    expect((await tool(base, "d1", "search_document", { query: "world" }, reader)).value.hits).toHaveLength(1);

    const hash = read.value.blocks[0].hash;
    for (const [name, args] of [
      ["replace_text", { blockId: "p1", text: "x", expectedBlocks: { p1: hash } }],
      ["insert_blocks", { at: { after: "p1" }, blocks: [paragraph("n", "x")], expectedBlocks: { p1: hash } }],
      ["patch_document", { ops: [], expectedBlocks: {} }],
      ["create_chart", { at: { after: "p1" }, csv: "a,b\n1,2", expectedBlocks: { p1: hash } }],
      ["update_chart", { blockId: "p1", csv: "a,b\n1,2", expectedBlocks: { p1: hash } }],
    ] as const) {
      const refused = await tool(base, "d1", name, args, reader);
      expect(refused.isError, name).toBe(true);
      expect(refused.value.error.code, name).toBe("forbidden");
    }
    expect(textOf(editor)).toEqual(["hello world"]);
  });
});

describe("MCP slide tools", () => {
  const heading = (id: string, text: string) => ({ id, type: "heading", attrs: { level: 1 }, content: [{ text }] });

  it("outlines, reads and updates a slide, and an editor sees the update", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [heading("h1", "Intro"), paragraph("a1", "one"), heading("h2", "Next"), paragraph("b1", "two"), paragraph("b2", "three")]);

    const outline = await tool(base, "d1", "slides_outline", {});
    expect(outline.isError).toBe(false);
    expect(outline.value.total).toBe(2);
    expect(outline.value.slides.map((slide: { title: string; blockIds: string[]; hasNotes: boolean }) => [slide.title, slide.blockIds, slide.hasNotes])).toEqual([
      ["Intro", ["h1", "a1"], false],
      ["Next", ["h2", "b1", "b2"], false],
    ]);

    const read = await tool(base, "d1", "slides_read", { index: 1 });
    expect(read.value.title.id).toBe("h2");
    expect(read.value.body.map((block: { id: string }) => block.id)).toEqual(["b1", "b2"]);

    const dry = await tool(base, "d1", "slides_update", { index: 1, title: "Later", body: [paragraph("n1", "fresh")], expectedBlocks: read.value.expectedBlocks, dryRun: true });
    expect(dry.isError).toBe(false);
    expect(textOf(editor)).toEqual(["Intro", "one", "Next", "two", "three"]);

    const updated = await tool(base, "d1", "slides_update", { index: 1, title: "Later", body: [paragraph("n1", "fresh")], expectedBlocks: read.value.expectedBlocks });
    expect(updated.isError).toBe(false);
    await waitFor(() => textOf(editor).join("|") === "Intro|one|Later|fresh");

    // The hashes are from before the update: a second update with them is refused.
    const stale = await tool(base, "d1", "slides_update", { index: 1, title: "Again", expectedBlocks: read.value.expectedBlocks });
    expect(stale.isError).toBe(true);
    expect(stale.value.error.code).toBe("version_conflict");
  });

  it("refuses a body that would split the slide, a missing slide, and an update without edit access", async () => {
    const { base } = await start();
    await editorWith(base, "d1", [heading("h1", "Intro"), paragraph("a1", "one")]);
    const read = await tool(base, "d1", "slides_read", { index: 0 });
    const split = await tool(base, "d1", "slides_update", { index: 0, body: [heading("x", "Other")], expectedBlocks: read.value.expectedBlocks });
    expect(split.value.error.code).toBe("invalid_request");
    const missing = await tool(base, "d1", "slides_read", { index: 5 });
    expect(missing.value.error.code).toBe("slide_not_found");
    const refused = await tool(base, "d1", "slides_update", { index: 0, title: "x", expectedBlocks: read.value.expectedBlocks }, token("d1", "read", "reader-bot"));
    expect(refused.value.error.code).toBe("forbidden");
    expect((await tool(base, "d1", "slides_outline", {}, token("d1", "read", "reader-bot"))).isError).toBe(false);
  });

  it("finds no slide to update in a document nobody has opened, as slides_read says", async () => {
    const { base } = await start();
    const read = await tool(base, "fresh", "slides_read", { index: 0 });
    expect(read.value.error.code).toBe("slide_not_found");
    const update = await tool(base, "fresh", "slides_update", { index: 0, title: "x", expectedBlocks: {} });
    expect(update.value.error.code).toBe("slide_not_found");
    expect((await tool(base, "fresh", "read_document", {})).value.blocks).toEqual([]);
  });

  it("gives notesType the same limits in each slide tool's schema as the tools check", async () => {
    const { base } = await start();
    const list = await rpc(base, "d1", "tools/list");
    const slideTools = list.json.result.tools.filter((listed: { name: string }) => listed.name.startsWith("slides_"));
    expect(slideTools).toHaveLength(3);
    for (const listed of slideTools) expect(listed.inputSchema.properties.notesType).toMatchObject({ type: "string", minLength: 1, maxLength: 100 });
    const tooLong = await tool(base, "d1", "slides_outline", { notesType: "n".repeat(101) });
    expect(tooLong.value.error.code).toBe("invalid_request");
  });
});

describe("MCP tools", () => {
  it("reads, searches, replaces, inserts and patches, and a connected editor sees each edit", async () => {
    const edits: McpEdit[] = [];
    const { base } = await start({ onEdit: (edit) => edits.push(edit) });
    const editor = await editorWith(base, "d1", [paragraph("p1", "hello world"), paragraph("p2", "second")]);
    const agentHeaders = { "molat-agent-model": "test-model", "molat-run-id": "run-7" };

    const read = await tool(base, "d1", "read_document", { blockIds: ["p1", "nope"] });
    expect(read.value.blocks.map((block: { id: string }) => block.id)).toEqual(["p1"]);
    expect(read.value.missing).toEqual(["nope"]);
    expect(read.text).toContain('"p1"');

    const found = await tool(base, "d1", "search_document", { query: "WORLD" });
    expect(found.value.hits).toEqual([expect.objectContaining({ blockId: "p1", from: 6, to: 11 })]);

    const replaced = await tool(base, "d1", "replace_text", { blockId: "p1", from: 6, to: 11, text: "there", expectedBlocks: { p1: found.value.hits[0].hash } }, token("d1"), agentHeaders);
    expect(replaced.isError).toBe(false);
    expect(replaced.value.dryRun).toBe(false);
    expect(replaced.value.actor).toEqual({ kind: "agent", id: "writer-bot", model: "test-model", runId: "run-7" });
    await waitFor(() => textOf(editor)[0] === "hello there");

    const afterReplace = await tool(base, "d1", "read_document", { blockIds: ["p1"] });
    const inserted = await tool(base, "d1", "insert_blocks", { at: { after: "p1" }, blocks: [paragraph("n1", "inserted")], expectedBlocks: { p1: afterReplace.value.blocks[0].hash } }, token("d1"), agentHeaders);
    expect(inserted.isError).toBe(false);
    await waitFor(() => textOf(editor).join("|") === "hello there|inserted|second");

    const second = await tool(base, "d1", "read_document", { blockIds: ["p2"] });
    const patched = await tool(
      base,
      "d1",
      "patch_document",
      { ops: [{ type: "insert_inline", blockId: "p2", offset: 6, inlines: [{ text: "!" }] }], expectedBlocks: { p2: second.value.blocks[0].hash } },
      token("d1"),
      agentHeaders,
    );
    expect(patched.isError).toBe(false);
    await waitFor(() => textOf(editor)[2] === "second!");

    // Each edit is reported to the deployer's hook, attributed to the agent.
    expect(edits.map((edit) => edit.tool)).toEqual(["replace_text", "insert_blocks", "patch_document"]);
    for (const edit of edits) {
      expect(edit.documentId).toBe("d1");
      expect(edit.actor).toEqual({ kind: "agent", id: "writer-bot", model: "test-model", runId: "run-7" });
    }
  });

  it("a connected editor hears each agent's edit with that agent's actor, and sees the agent in the document", async () => {
    const { base } = await start();
    const client = await editorWith(base, "d1", [paragraph("p1", "one")]);
    const editor = createEditor({ doc: readDoc(client.doc), actor: { kind: "user", id: "alice" } });
    let presence: Presence | undefined;
    const binding = bindEditor(client.doc, editor, { actorOf: (clientId) => presence?.actorOf(clientId) });
    presence = createPresence(client.awareness, { actor: editor.actor, binding });
    const changes: EditorChange[] = [];
    editor.subscribe((change) => changes.push(change));

    const add = async (text: string, bot: string, runId: string) => {
      const count = changes.length;
      const patched = await tool(base, "d1", "patch_document", { ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text }] }], expectedBlocks: { p1: (await tool(base, "d1", "read_document", {})).value.blocks[0].hash } }, token("d1", "edit", bot), { "molat-agent-model": "m", "molat-run-id": runId });
      expect(patched.isError).toBe(false);
      await waitFor(() => changes.length > count);
    };
    await add("a ", "writer-bot", "run-1");
    await add("b ", "other-bot", "run-2");
    await add("c ", "writer-bot", "run-3");
    const bot = (id: string, runId: string) => ({ kind: "agent", id, model: "m", runId });
    expect(changes.map((change) => [change.actor, change.isRemote])).toEqual([
      [bot("writer-bot", "run-1"), true],
      [bot("other-bot", "run-2"), true],
      [bot("writer-bot", "run-3"), true],
    ]);
    // One id per agent, however many runs: each id stays in the document's state for good.
    expect(presence.peers().map((peer) => [peer.actor, peer.selection])).toEqual([[bot("writer-bot", "run-3"), null], [bot("other-bot", "run-2"), null]]);
    presence.destroy();
    binding.destroy();
  });

  it("takes neither content nor presence from a client under an agent's id", async () => {
    const { base } = await start();
    const client = await editorWith(base, "d1", [paragraph("p1", "one")]);
    const other = new TestClient(`ws://${base}/collab/d1?token=${token("d1", "edit", "bo", "user")}`);
    clients.push(other);
    await other.synced;
    await tool(base, "d1", "insert_blocks", { at: { after: "p1" }, blocks: [paragraph("n1", "by the agent")], expectedBlocks: { p1: (await tool(base, "d1", "read_document", {})).value.blocks[0].hash } });
    await waitFor(() => textOf(client).length === 2 && client.awareness.getStates().size > 1);
    const [agentId] = [...client.awareness.getStates()].find(([, state]) => state.actor?.id === "writer-bot")!;

    // An id has one owner, so what a client says under it is left out.
    client.awareness.clientID = agentId;
    client.doc.clientID = agentId;
    client.setPresence({ note: "from a client" });
    const next = await tool(base, "d1", "read_document", {});
    expect(next.isError).toBe(false);
    expect(other.awareness.getStates().get(agentId)).toMatchObject({ actor: { kind: "agent", id: "writer-bot" } });
    expect(other.awareness.getStates().get(agentId)!.note).toBeUndefined();

    client.doc.getMap("elsewhere").set("a", 1);
    expect((await client.closed).code).toBe(4400);
    expect(other.doc.getMap("elsewhere").size).toBe(0);
  });

  it("reads and edits a block the schema doesn't allow where it is as editors show it, and leaves the rest of it stored", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [
      { id: "x", type: "paragraph", content: [{ text: "run", marks: [{ type: "bold" }] }, { type: "hard_break" }, { text: "now" }] },
      { id: "L", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("p", "item")] }] },
    ]);
    const entries = editor.doc.getMap<Y.Map<unknown>>("blocks");
    editor.doc.transact(() => {
      entries.get("x")!.set("type", "code_block");
      entries.get("L")!.set("type", "task_list");
    });
    const shown = readDoc(editor.doc).blocks;
    expect(shown).toMatchObject([{ type: "code_block", content: [{ text: "run\nnow" }] }, { type: "task_list", children: [{ type: "task_item" }] }]);
    let read = await tool(base, "d1", "read_document", { blockIds: ["x", "L", "i"] });
    for (const deadline = Date.now() + 5000; read.value.blocks[1].type !== "task_list" && Date.now() < deadline; ) read = await tool(base, "d1", "read_document", { blockIds: ["x", "L", "i"] });
    expect(read.value.blocks[0].content).toEqual(shown[0]!.content);
    expect(read.value.blocks.map((block: { type: string }) => block.type)).toEqual(["code_block", "task_list", "task_item"]);

    const edited = await tool(base, "d1", "patch_document", {
      ops: [
        { type: "insert_inline", blockId: "x", offset: 7, inlines: [{ text: "!" }] },
        { type: "set_block", blockId: "i", attrs: { checked: true } },
      ],
      expectedBlocks: { x: read.value.blocks[0].hash, i: read.value.blocks[2].hash },
    });
    expect(edited.value.error).toBeUndefined();
    await waitFor(() => textOf(editor)[0] === "run\nnow!");
    expect(entries.get("i")!.toJSON()).toMatchObject({ type: "list_item", attrs: { checked: true } });
    entries.get("x")!.set("type", "paragraph");
    expect(readDoc(editor.doc).blocks[0]!.content).toEqual([{ text: "run", marks: [{ type: "bold" }] }, { type: "hard_break" }, { text: "now!" }]);
  });

  it("reports the principal's own kind, so a token cannot make a client an agent, and takes no model or run it was not given", async () => {
    const edits: McpEdit[] = [];
    const { base } = await start({ onEdit: (edit) => edits.push(edit) });
    await editorWith(base, "d1", [paragraph("p1", "abc")]);
    for (const kind of ["user", "system", "agent"] as const) {
      const read = await tool(base, "d1", "read_document", {});
      const bearer = token("d1", "edit", `who-${kind}`, kind);
      const done = await tool(base, "d1", "replace_text", { blockId: "p1", text: kind, expectedBlocks: { p1: read.value.blocks[0].hash } }, bearer, { "molat-run-id": "r1" });
      expect(done.value.actor, kind).toEqual({ kind, id: `who-${kind}`, runId: "r1" });
      expect(edits.at(-1)!.actor, kind).toEqual({ kind, id: `who-${kind}`, runId: "r1" });
    }
    // A token with no kind is a user.
    const noKind = signToken(secret, { sub: "plain", doc: "d1", access: "edit", exp: Math.floor(Date.now() / 1000) + 60 });
    const read = await tool(base, "d1", "read_document", {});
    const plain = await tool(base, "d1", "replace_text", { blockId: "p1", text: "z", expectedBlocks: { p1: read.value.blocks[0].hash } }, noKind);
    expect(plain.value.actor).toEqual({ kind: "user", id: "plain" });
    const bad = await rpc(base, "d1", "ping", undefined, token("d1"), { "molat-agent-model": "x".repeat(300) });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe(-32600);
  });

  it("reads the document out of the room once until it changes, and always shows the latest edit", async () => {
    const { base, metrics } = await start({}, { roomIdleMs: 60_000 });
    const editor = await editorWith(base, "d1", [paragraph("a", "one"), paragraph("b", "two")]);
    const agentText = async () => (await tool(base, "d1", "read_document", {})).value.blocks.map((block: any) => block.content[0].text);
    await agentText();
    const before = metrics.documentReads;
    const hash = (await tool(base, "d1", "read_document", { blockIds: ["a"] })).value.blocks[0].hash;
    await tool(base, "d1", "search_document", { query: "one" });
    await tool(base, "d1", "slides_outline", {});
    await tool(base, "d1", "replace_text", { blockId: "a", text: "tried", expectedBlocks: { a: hash }, dryRun: true });
    expect((await tool(base, "d1", "replace_text", { blockId: "a", text: "no", expectedBlocks: { a: "stale" } })).isError).toBe(true);
    expect((await tool(base, "d1", "replace_text", { blockId: "a", text: "ONE", expectedBlocks: { a: hash } })).isError).toBe(false);
    expect(metrics.documentReads).toBe(before);

    // Its own edit, then someone else's.
    expect(await agentText()).toEqual(["ONE", "two"]);
    expect(metrics.documentReads).toBe(before + 1);
    await waitFor(() => textOf(editor)[0] === "ONE");
    const binding = bindYDoc(editor.doc, { onRemoteTransaction: () => {} });
    binding.applyOperations([{ type: "insert_inline", blockId: "b", offset: 3, inlines: [{ text: "!" }] }]);
    const received = metrics.updatesReceived;
    await waitFor(() => metrics.updatesReceived > received);
    expect(await agentText()).toEqual(["ONE", "two!"]);
    expect(metrics.documentReads).toBe(before + 2);
  });

  it("keeps a custom block's command from changing the document other calls see", async () => {
    const meddler = defineBlock({
      type: "meddler",
      spec: { kind: "atom", attrs: {} },
      commands: {
        meddle: (context) => {
          (context.doc.blocks as unknown[]).length = 0;
          return ok({ ops: [] });
        },
      },
    });
    const { base } = await start({ blocks: [meddler] }, { roomIdleMs: 60_000 });
    await editorWith(base, "d1", [paragraph("a", "one")]);
    const result = await tool(base, "d1", "block_meddle", { expectedBlocks: {} });
    expect(result.value.error.code).toBe("command_failed");
    expect((await tool(base, "d1", "read_document", {})).value.blocks).toHaveLength(1);
  });

  it("refuses an offset inside an emoji with the offsets around it, and changes nothing (#719)", async () => {
    const shout = defineBlock({
      type: "shout",
      spec: { kind: "atom", attrs: {} },
      commands: { shoutAt: (_, args) => ok({ ops: [{ type: "insert_inline", blockId: "p1", offset: args.offset as number, inlines: [{ text: "!" }] }] }) },
    });
    const { base } = await start({ blocks: [shout] }, { roomIdleMs: 60_000 });
    const editor = await editorWith(base, "d1", [paragraph("p1", "a\u{1F600}b")]);
    const expectedBlocks = { p1: (await tool(base, "d1", "read_document", {})).value.blocks[0].hash };
    const edits: [string, object][] = [
      ["replace_text", { blockId: "p1", from: 2, to: 4, text: "x", expectedBlocks }],
      ["patch_document", { ops: [{ type: "insert_inline", blockId: "p1", offset: 2, inlines: [{ text: "x" }] }], expectedBlocks }],
      ["block_shoutAt", { args: { offset: 2 }, expectedBlocks }],
    ];
    for (const [name, args] of edits) {
      for (const dryRun of [true, false]) {
        const refused = await tool(base, "d1", name, { ...args, dryRun });
        expect(refused.isError, name).toBe(true);
        expect(refused.value.error, name).toMatchObject({ code: "offset_inside_character", details: { blockId: "p1", offset: 2, before: 1, after: 3 } });
      }
    }
    expect(textOf(editor)).toEqual(["a\u{1F600}b"]);
    expect((await tool(base, "d1", "replace_text", { blockId: "p1", from: 1, to: 3, text: "x", expectedBlocks })).isError).toBe(false);
    await waitFor(() => textOf(editor)[0] === "axb");
  });

  it("changes nothing on a dry run, and returns the operations it would make", async () => {
    const edits: McpEdit[] = [];
    const { base } = await start({ onEdit: (edit) => edits.push(edit) });
    const editor = await editorWith(base, "d1", [paragraph("p1", "hello")]);
    const hash = (await tool(base, "d1", "read_document", {})).value.blocks[0].hash;
    const preview = await tool(base, "d1", "replace_text", { blockId: "p1", text: "changed", dryRun: true, expectedBlocks: { p1: hash } });
    expect(preview.isError).toBe(false);
    expect(preview.value.dryRun).toBe(true);
    expect(preview.value.ops.length).toBeGreaterThan(0);
    expect(preview.value.blocks[0].text).toBe("changed");
    // Still the same document, for the server and for the editor, and the same hash.
    const after = await tool(base, "d1", "read_document", {});
    expect(after.value.blocks[0].text).toBe("hello");
    expect(after.value.blocks[0].hash).toBe(hash);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(textOf(editor)).toEqual(["hello"]);
    expect(edits).toEqual([]);
  });

  it("fails an edit made on a stale hash with version_conflict", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "hello")]);
    const hash = (await tool(base, "d1", "read_document", {})).value.blocks[0].hash;
    expect((await tool(base, "d1", "replace_text", { blockId: "p1", text: "first", expectedBlocks: { p1: hash } })).isError).toBe(false);
    const stale = await tool(base, "d1", "replace_text", { blockId: "p1", text: "second", expectedBlocks: { p1: hash } });
    expect(stale.isError).toBe(true);
    expect(stale.value.error.code).toBe("version_conflict");
    expect(typeof stale.value.error.fix).toBe("string");
    await waitFor(() => textOf(editor)[0] === "first");
    const missing = await tool(base, "d1", "replace_text", { blockId: "p1", text: "second", expectedBlocks: {} });
    expect(missing.value.error.code).toBe("expected_blocks_missing");
  });

  it("returns the engine's errors by code, and maps the removed-blocks limit to the ops field", async () => {
    const { base } = await start();
    const items = Array.from({ length: 1200 }, (_, index) => paragraph(`b${index}`, "x"));
    await editorWith(base, "d1", [{ id: "box", type: "blockquote", children: items }]);
    const invalid = await tool(base, "d1", "replace_text", { blockId: 5, expectedBlocks: {} });
    expect(invalid.value.error.code).toBe("invalid_request");
    const read = await tool(base, "d1", "read_document", { blockIds: ["box"] });
    const tooMany = await tool(base, "d1", "patch_document", { ops: [{ type: "remove_block", blockId: "box" }], expectedBlocks: { box: read.value.blocks[0].hash } });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.value.error.code).toBe("too_large");
    expect(tooMany.value.error.details.field).toBe("ops");
    expect(tooMany.value.error.details.limit).toBe("removed blocks");
  });

  it("runs a custom block's command as a tool", async () => {
    const { base } = await start({ blocks: [counter] });
    const editor = await editorWith(base, "d1", [paragraph("p1", "hello")]);
    const rootHash = (await tool(base, "d1", "read_document", {})).value.rootHash;
    const preview = await tool(base, "d1", "block_insertCounter", { args: { count: 3 }, dryRun: true, expectedBlocks: { $root: rootHash } });
    expect(preview.isError).toBe(false);
    expect(readDoc(editor.doc).blocks).toHaveLength(1);
    const done = await tool(base, "d1", "block_insertCounter", { args: { count: 3 }, expectedBlocks: { $root: rootHash } });
    expect(done.isError).toBe(false);
    await waitFor(() => readDoc(editor.doc).blocks.length === 2);
    expect(readDoc(editor.doc).blocks[1]).toMatchObject({ type: "counter", attrs: { count: 3 } });
    const refused = await tool(base, "d1", "block_insertCounter", { args: { count: "many" }, expectedBlocks: { $root: rootHash } });
    expect(refused.value.error.code).toBe("invalid_arguments");
  });

  it("edits a document nobody has opened yet, which has no blocks", async () => {
    const { base } = await start();
    const empty = await tool(base, "d5", "read_document", {});
    expect(empty.value.blocks).toEqual([]);
    const done = await tool(base, "d5", "insert_blocks", { at: { parentId: null, index: 0 }, blocks: [paragraph("n1", "first")], expectedBlocks: { $root: empty.value.rootHash } });
    expect(done.isError).toBe(false);
    const after = await tool(base, "d5", "read_document", {});
    expect(after.value.blocks.map((block: { id: string }) => block.id)[0]).toBe("n1");
  });

  it("reads and edits a document whose blocks were all removed as one empty paragraph, which reading doesn't write", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d6", [paragraph("a", "one"), paragraph("b", "two")]);
    // As when two people each remove one of them.
    const blocks = editor.doc.getMap("blocks");
    editor.doc.transact(() => ["a", "b"].forEach((id) => blocks.delete(id)));
    let read = await tool(base, "d6", "read_document", {});
    for (const deadline = Date.now() + 5000; read.value.blocks.length !== 1 && Date.now() < deadline; ) read = await tool(base, "d6", "read_document", {});
    expect(read.value.blocks).toMatchObject([{ id: readDoc(editor.doc).blocks[0]!.id, type: "paragraph" }]);
    expect(blocks.size).toBe(0);
    for (const name of ["search_document", "slides_outline"]) expect((await tool(base, "d6", name, name === "search_document" ? { query: "x" } : {})).isError).toBe(false);
    const { id, hash } = read.value.blocks[0];
    const done = await tool(base, "d6", "replace_text", { blockId: id, text: "back", expectedBlocks: { [id]: hash } });
    expect(done.value.error).toBeUndefined();
    await waitFor(() => blocks.size === 1);
    expect(readDoc(editor.doc).blocks).toEqual([{ id, type: "paragraph", content: [{ text: "back" }] }]);
  });

  it("refuses an edit the document has no room for", async () => {
    const { base: small } = await start({}, { maxDocumentBytes: 2048 });
    const hash = (await tool(small, "d9", "read_document", {})).value.rootHash;
    const big = await tool(small, "d9", "insert_blocks", { at: { parentId: null, index: 0 }, blocks: [paragraph("big", "y".repeat(5000))], expectedBlocks: { $root: hash } });
    expect(big.isError).toBe(true);
    expect(big.value.error.code).toBe("document_too_large");
  });
});

const monthly = "Month,Revenue\r\n2024-01,100\r\n2024-02,120\r\n2024-03,90";
const monthlyNormal = writeCsv(readCsv(monthly), { newline: "\n" });
const cell = (id: string, text: string, type = "table_cell") => ({ id, type, children: [paragraph(`${id}p`, text)] });
const salesTable = {
  id: "t1",
  type: "table",
  children: [
    { id: "c1", type: "table_column" },
    { id: "c2", type: "table_column" },
    { id: "r1", type: "table_row", attrs: { header: true }, children: [{ ...cell("h1", "Region", "table_header"), attrs: { column: "c1" } }, { ...cell("h2", "Sales", "table_header"), attrs: { column: "c2" } }] },
    { id: "r2", type: "table_row", children: [{ ...cell("a1", "North"), attrs: { column: "c1" } }, { ...cell("a2", "10"), attrs: { column: "c2" } }] },
    { id: "r3", type: "table_row", children: [{ ...cell("b1", "South"), attrs: { column: "c1" } }, { ...cell("b2", "25"), attrs: { column: "c2" } }] },
  ],
};
const chartsOf = (client: TestClient) => readDoc(client.doc).blocks.filter((block) => block.type === "chart");

describe("MCP chart tools", () => {
  it("creates a chart from CSV in normal form, picks a spec when none is given, and a dry run changes nothing", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro")]);
    const hash = (await tool(base, "d1", "read_document", { blockIds: ["p1"] })).value.blocks[0].hash;
    const request = { at: { after: "p1" }, csv: monthly, expectedBlocks: { p1: hash } };

    const preview = await tool(base, "d1", "create_chart", { ...request, dryRun: true });
    expect(preview.isError).toBe(false);
    expect(chartsOf(editor)).toHaveLength(0);

    const created = await tool(base, "d1", "create_chart", request);
    expect(created.isError).toBe(false);
    await waitFor(() => chartsOf(editor).length === 1);
    const chart = chartsOf(editor)[0]!;
    expect(chart.attrs!.csv).toBe(monthlyNormal);
    expect(chart.attrs!.csv).not.toBe(monthly);
    expect(chart.attrs!.spec).toMatchObject({ version: 1, type: "line", x: "Month" });
    expect(readDoc(editor.doc).blocks.map((block) => block.id)[0]).toBe("p1");
    expect(readDoc(editor.doc).blocks[1]!.id).toBe(chart.id);
  });

  it("creates a chart with the given spec, and refuses a spec that does not fit with the chart error's code and message", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro")]);
    const hash = (await tool(base, "d1", "read_document", { blockIds: ["p1"] })).value.blocks[0].hash;
    const at = { after: "p1" };
    const expectedBlocks = { p1: hash };

    const bad = await tool(base, "d1", "create_chart", { at, csv: monthly, spec: { version: 1, type: "line", x: "Nope", y: ["Revenue"] }, expectedBlocks });
    expect(bad.isError).toBe(true);
    expect(bad.value.error.code).toBe("unknown_column");
    expect(bad.value.error.message).toContain("Nope");
    const invalid = await tool(base, "d1", "create_chart", { at, csv: monthly, spec: { version: 1, type: "radar" }, expectedBlocks });
    expect(invalid.value.error.code).toBe("invalid_spec");
    const version = await tool(base, "d1", "create_chart", { at, csv: monthly, spec: { version: 9, type: "line" }, expectedBlocks });
    expect(version.value.error.code).toBe("unsupported_version");
    const empty = await tool(base, "d1", "create_chart", { at, csv: "", expectedBlocks });
    expect(empty.value.error.code).toBe("empty_table");
    const unclosed = await tool(base, "d1", "create_chart", { at, csv: 'a,b\n"1,2', expectedBlocks });
    expect(unclosed.value.error.code).toBe("unclosed_quote");
    expect(chartsOf(editor)).toHaveLength(0);

    const spec = { version: 1, type: "column", x: "Month", y: ["Revenue"], title: "Revenue" };
    const created = await tool(base, "d1", "create_chart", { at, csv: monthly, spec, expectedBlocks });
    expect(created.isError).toBe(false);
    await waitFor(() => chartsOf(editor).length === 1);
    expect(chartsOf(editor)[0]!.attrs!.spec).toMatchObject(spec);
  });

  it("refuses bad arguments, a stale hash and text past the size cap before reading it", async () => {
    const { base } = await start();
    await editorWith(base, "d1", [paragraph("p1", "intro")]);
    const hash = (await tool(base, "d1", "read_document", { blockIds: ["p1"] })).value.blocks[0].hash;
    const at = { after: "p1" };
    const expectedBlocks = { p1: hash };
    const code = async (args: object) => (await tool(base, "d1", "create_chart", { at, expectedBlocks, ...args })).value.error.code;

    expect(await code({})).toBe("invalid_request");
    expect(await code({ csv: "a,b\n1,2", tableId: "t1" })).toBe("invalid_request");
    expect(await code({ csv: 5 })).toBe("invalid_request");
    expect(await code({ csv: "a,b\n1,2", spec: "line" })).toBe("invalid_request");
    expect(await code({ csv: "a,b\n1,2", expectedBlocks: { p1: "stale" } })).toBe("version_conflict");
    expect(await code({ csv: "a,b\n1,2", expectedBlocks: {} })).toBe("expected_blocks_missing");
    expect(await code({ csv: "a,b\n1,2", at: { after: "ghost" }, expectedBlocks: { ghost: hash } })).toBe("version_conflict");
    // Own names only: a column called "constructor" is an ordinary column.
    const odd = await tool(base, "d1", "create_chart", { at, expectedBlocks, csv: "constructor,__proto__\nx,1\ny,2", dryRun: true });
    expect(odd.isError).toBe(false);

    const huge = await tool(base, "d1", "create_chart", { at, expectedBlocks, csv: "a,b\n" + "1,2\n".repeat(70_000) });
    expect(huge.value.error.code).toBe("input_too_large");
  });

  it("refuses a CSV with an unclosed quote or too many columns within the time budget, with the chart error", async () => {
    const { base } = await start();
    await editorWith(base, "d1", [paragraph("p1", "intro")]);
    const expectedBlocks = { p1: (await tool(base, "d1", "read_document", { blockIds: ["p1"] })).value.blocks[0].hash };
    for (const [name, csv, expected] of [
      ["unmatched quotes", 'a,b\n"' + "x,".repeat(100_000), "unclosed_quote"],
      ["many columns", Array.from({ length: 20_000 }, (_, i) => `c${i}`).join(",") + "\n1", "too_many_columns"],
    ] as const) {
      const run = () => tool(base, "d1", "create_chart", { at: { after: "p1" }, expectedBlocks, csv, dryRun: true });
      await run();
      const { ms, value } = await timeFastestAsync(run);
      expect(ms, name).toBeLessThan(timeBudgetMs());
      expect(value.value.error.code, name).toBe(expected);
    }
  });

  it("creates a chart from a table block, and needs the table's hash", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro"), salesTable]);
    const read = await tool(base, "d1", "read_document", { blockIds: ["p1", "t1"] });
    const hashes = Object.fromEntries(read.value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash]));
    const fromTable = await tool(base, "d1", "create_chart", { at: { after: "t1" }, tableId: "t1", expectedBlocks: { t1: hashes.t1 } });
    expect(fromTable.isError).toBe(false);
    await waitFor(() => chartsOf(editor).length === 1);
    expect(chartsOf(editor)[0]!.attrs!.csv).toBe(writeCsv(readCsv("Region,Sales\nNorth,10\nSouth,25"), { newline: "\n" }));
    expect(chartsOf(editor)[0]!.attrs!.spec).toMatchObject({ version: 1, x: "Region" });

    const noHash = await tool(base, "d1", "create_chart", { at: { after: "p1" }, tableId: "t1", expectedBlocks: { p1: hashes.p1 } });
    expect(noHash.value.error.code).toBe("expected_blocks_missing");
    const stale = await tool(base, "d1", "create_chart", { at: { after: "p1" }, tableId: "t1", expectedBlocks: { p1: hashes.p1, t1: "stale" } });
    expect(stale.value.error.code).toBe("version_conflict");
    const notTable = await tool(base, "d1", "create_chart", { at: { after: "p1" }, tableId: "p1", expectedBlocks: { p1: hashes.p1 } });
    expect(notTable.value.error.code).toBe("not_a_table");
    const ghost = await tool(base, "d1", "create_chart", { at: { after: "p1" }, tableId: "ghost", expectedBlocks: { p1: hashes.p1, ghost: "x" } });
    expect(ghost.value.error.code).toBe("version_conflict");
  });

  it("refuses a table cell too long for a chart instead of cutting it", async () => {
    const { base } = await start();
    const longCell = { ...salesTable, children: salesTable.children.map((row) => (row.id === "r2" ? { ...row, children: [{ ...cell("a1", "N".repeat(40_000)), attrs: { column: "c1" } }, row.children![1]] } : row)) };
    await editorWith(base, "d1", [paragraph("p1", "intro"), longCell]);
    const read = await tool(base, "d1", "read_document", { blockIds: ["p1", "t1"] });
    const hashes = Object.fromEntries(read.value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash]));
    const refused = await tool(base, "d1", "create_chart", { at: { after: "p1" }, tableId: "t1", expectedBlocks: { p1: hashes.p1, t1: hashes.t1 } });
    expect(refused.value.error.code).toBe("cell_too_large");
  });

  it("creates a chart that follows a table, needs the table's hash, and refuses a source that does not fit", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro"), salesTable]);
    const read = await tool(base, "d1", "read_document", { blockIds: ["p1", "t1"] });
    const hashes = Object.fromEntries(read.value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash]));
    const made = await tool(base, "d1", "create_chart", { at: { after: "t1" }, source: { tableId: "t1", columns: ["Region", "Sales"] }, expectedBlocks: { t1: hashes.t1 } });
    expect(made.isError).toBe(false);
    await waitFor(() => chartsOf(editor).length === 1);
    expect(chartsOf(editor)[0]!.attrs).toMatchObject({ csv: writeCsv(readCsv("Region,Sales\nNorth,10\nSouth,25"), { newline: "\n" }), source: { tableId: "t1", columns: ["Region", "Sales"] } });

    const noHash = await tool(base, "d1", "create_chart", { at: { after: "p1" }, source: { tableId: "t1" }, expectedBlocks: { p1: hashes.p1 } });
    expect(noHash.value.error.code).toBe("expected_blocks_missing");
    const stale = await tool(base, "d1", "create_chart", { at: { after: "p1" }, source: { tableId: "t1" }, expectedBlocks: { p1: hashes.p1, t1: "stale" } });
    expect(stale.value.error.code).toBe("version_conflict");
    const notTable = await tool(base, "d1", "create_chart", { at: { after: "p1" }, source: { tableId: "p1" }, expectedBlocks: { p1: hashes.p1 } });
    expect(notTable.value.error.code).toBe("block_not_found");
    const noColumn = await tool(base, "d1", "create_chart", { at: { after: "p1" }, source: { tableId: "t1", columns: ["Profit"] }, expectedBlocks: { p1: hashes.p1, t1: hashes.t1 } });
    expect(noColumn.value.error.code).toBe("invalid_request");
    for (const source of [{}, { tableId: 5 }, { tableId: "t1", columns: "Region" }, { tableId: "t1", extra: 1 }, { tableId: "t1", columns: ["Region", "Region"] }, "t1"]) {
      const bad = await tool(base, "d1", "create_chart", { at: { after: "p1" }, source, expectedBlocks: { p1: hashes.p1, t1: hashes.t1 } });
      expect(bad.isError, JSON.stringify(source)).toBe(true);
    }
    const both = await tool(base, "d1", "create_chart", { at: { after: "p1" }, source: { tableId: "t1" }, csv: monthly, expectedBlocks: { p1: hashes.p1, t1: hashes.t1 } });
    expect(both.value.error.code).toBe("invalid_request");
    expect(chartsOf(editor)).toHaveLength(1);
  });

  it("keeps the header names of a table whose header is only years, and keeps them when the chart is unlinked", async () => {
    const { base } = await start();
    const yearsTable = {
      id: "t1",
      type: "table",
      children: [
        { id: "c1", type: "table_column" },
        { id: "c2", type: "table_column" },
        { id: "r1", type: "table_row", attrs: { header: true }, children: [{ ...cell("h1", "2020", "table_header"), attrs: { column: "c1" } }, { ...cell("h2", "2021", "table_header"), attrs: { column: "c2" } }] },
        { id: "r2", type: "table_row", children: [{ ...cell("a1", "1"), attrs: { column: "c1" } }, { ...cell("a2", "2"), attrs: { column: "c2" } }] },
        { id: "r3", type: "table_row", children: [{ ...cell("b1", "3"), attrs: { column: "c1" } }, { ...cell("b2", "5"), attrs: { column: "c2" } }] },
      ],
    };
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro"), yearsTable]);
    const read = await tool(base, "d1", "read_document", { blockIds: ["t1"] });
    const tableHash = read.value.blocks[0].hash;
    const spec = { version: 1, type: "scatter", x: "2020", y: ["2021"] };
    const made = await tool(base, "d1", "create_chart", { at: { after: "t1" }, source: { tableId: "t1" }, spec, expectedBlocks: { t1: tableHash } });
    expect(made.isError).toBe(false);
    await waitFor(() => chartsOf(editor).length === 1);
    expect(chartsOf(editor)[0]!.attrs).toMatchObject({ csv: "2020,2021\n1,2\n3,5\n", source: { tableId: "t1" } });

    const id = chartsOf(editor)[0]!.id;
    const chartHash = (await tool(base, "d1", "read_document", { blockIds: [id] })).value.blocks[0].hash;
    const unlinked = await tool(base, "d1", "update_chart", { blockId: id, source: null, expectedBlocks: { [id]: chartHash } });
    expect(unlinked.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs as { source?: unknown }).source === undefined);
    expect(chartsOf(editor)[0]!.attrs).toEqual({ spec, csv: "2020,2021\n1,2\n3,5\n" });
  });

  const followed = (id: string, attrs: object = {}) => ({ id, type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"] }, csv: "Region,Sales\nStale,1\n", source: { tableId: "t1" }, ...attrs } });
  const salesCsv = "Region,Sales\nNorth,10\nSouth,25\n";
  /** The hash of every block of a small document: removing a block needs those of the blocks inside it too. */
  const hashesOf = async (base: string): Promise<Record<string, string>> =>
    Object.fromEntries((await tool(base, "d1", "read_document", {})).value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash]));

  it("stores a table's last data in the charts that followed it when an edit removes the table", async () => {
    const edits: McpEdit[] = [];
    const { base } = await start({ onEdit: (edit) => edits.push(edit) });
    const editor = await editorWith(base, "d1", [paragraph("p1", "x"), { id: "box", type: "blockquote", children: [salesTable] }, followed("k1"), followed("k2", { source: { tableId: "gone" } })]);
    // The table goes with the block that holds it.
    const request = { ops: [{ type: "remove_block", blockId: "box" }], expectedBlocks: await hashesOf(base) };
    const preview = await tool(base, "d1", "patch_document", { ...request, dryRun: true });
    expect(preview.value.ops.map((op: Operation) => op.type)).toEqual(["remove_block"]);
    expect(preview.value.blocks.map((block: { id: string }) => block.id)).toEqual(["k1"]);
    expect(chartsOf(editor)[0]!.attrs!.csv).toBe("Region,Sales\nStale,1\n");

    const done = await tool(base, "d1", "patch_document", request);
    expect(done.isError).toBe(false);
    expect(done.value.opCount).toBe(1);
    expect(done.value.blocks).toEqual(preview.value.blocks);
    expect(done.value).not.toHaveProperty("chartsNotRefreshed");
    await waitFor(() => chartsOf(editor)[0]!.attrs!.csv === salesCsv);
    expect(chartsOf(editor)[0]!.attrs!.source).toEqual({ tableId: "t1" });
    // A chart that followed another table keeps its data.
    expect(chartsOf(editor)[1]!.attrs!.csv).toBe("Region,Sales\nStale,1\n");
    // The reply names the chart with the hash a next edit needs, and leaves its data out.
    const now = await tool(base, "d1", "read_document", {});
    const { attrs: _attrs, ...shown } = now.value.blocks.find((block: { id: string }) => block.id === "k1");
    expect(done.value.blocks).toEqual([shown]);
    expect(done.value.rootHash).toBe(now.value.rootHash);
    expect(edits.at(-1)!.blockIds).toEqual(["k1"]);
  });

  it("shows a chart it updates as a read does, with its suggestion and extra fields", async () => {
    const author = { kind: "user", id: "alice" };
    const formerPlace = { ...paragraph("f1", ""), suggestion: { kind: "remove", suggestion: "s1", author, moved: "k1" } };
    const moved = { ...followed("k1"), extra: { note: "kept" }, suggestion: { kind: "move", suggestion: "s1", author, from: "f1" } };
    const { base } = await startHolding([formerPlace, paragraph("p1", "x"), moved, salesTable]);
    const done = await tool(base, "d1", "patch_document", await removalOf(base, salesTable));
    expect(done.isError).toBe(false);
    const { attrs, ...shown } = (await tool(base, "d1", "read_document", { blockIds: ["k1"] })).value.blocks[0];
    expect(attrs.csv).toBe(salesCsv);
    expect(shown).toMatchObject({ index: 1, extra: { note: "kept" }, suggestion: { kind: "move", suggestion: "s1", from: "f1" } });
    expect(done.value.blocks.find((block: { id: string }) => block.id === "k1")).toEqual(shown);
  });

  it("leaves alone a chart the same patch removes or unlinks", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "x"), salesTable, followed("k1"), followed("k2"), followed("k3")]);
    const { source: _source, ...unlinked } = followed("k3").attrs;
    const done = await tool(base, "d1", "patch_document", {
      ops: [{ type: "remove_block", blockId: "k2" }, { type: "set_block", blockId: "k3", attrs: unlinked }, { type: "remove_block", blockId: "t1" }],
      expectedBlocks: await hashesOf(base),
    });
    expect(done.isError).toBe(false);
    await waitFor(() => chartsOf(editor).length === 2 && chartsOf(editor)[0]!.attrs!.csv === salesCsv);
    expect(chartsOf(editor)[1]!.attrs!.csv).toBe("Region,Sales\nStale,1\n");
  });

  /** A server that holds `blocks` as document d1 already, for documents too large to send through an editor. */
  async function startHolding(blocks: object[], extra: Partial<CollabServerOptions> = {}) {
    const store = createMemoryStore();
    const ydoc = new Y.Doc();
    const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "all", type: "blockquote", children: blocks } as never }]);
    binding.destroy();
    const state = Y.encodeStateAsUpdate(ydoc);
    ydoc.destroy();
    store.documents.set("d1", { snapshot: state, snapshotVersion: 1, updates: [] });
    return { ...(await start({}, { store, ...extra })), bytes: state.byteLength };
  }
  const tableIds = (table: object): string[] => {
    const { id, children } = table as { id: string; children?: object[] };
    return [id, ...(children ?? []).flatMap(tableIds)];
  };
  async function removalOf(base: string, table: { id: string }) {
    const read = await tool(base, "d1", "read_document", { blockIds: tableIds(table) });
    const expectedBlocks = Object.fromEntries(read.value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash]));
    return { ops: [{ type: "remove_block", blockId: table.id }], expectedBlocks };
  }

  it("updates at most 1,000 of the many charts of a small table within the time budget, and says how many it left", async () => {
    const charts = Array.from({ length: 2_500 }, (_, i) => followed(`k${i}`));
    const times: number[] = [];
    // A real edit removes the table, so each run gets its own server; the first one warms up.
    for (let run = 0; run < 3; run++) {
      const { base } = await startHolding([salesTable, ...charts]);
      const request = await removalOf(base, salesTable);
      const preview = await timeFastestAsync(() => tool(base, "d1", "patch_document", { ...request, dryRun: true }), 1);
      const done = await timeFastestAsync(() => tool(base, "d1", "patch_document", request), 1);
      for (const { value } of [preview, done]) {
        expect(value.isError).toBe(false);
        expect(value.value.chartsNotRefreshed).toBe(1_500);
        expect(value.value.blocks.filter((block: { type: string }) => block.type === "chart")).toHaveLength(1_000);
        expect(value.text.length).toBeLessThan(300_000);
      }
      if (run > 0) times.push(preview.ms, done.ms);
      // One chart it updated and one it left.
      const updated = done.value.value.blocks.find((block: { type: string }) => block.type === "chart");
      const ids = new Set(done.value.value.blocks.map((block: { id: string }) => block.id));
      const left = charts.find((chart) => !ids.has(chart.id))!;
      const read = await tool(base, "d1", "read_document", { blockIds: [updated.id, left.id] });
      expect(read.value.blocks.map((block: { attrs: { csv: string } }) => block.attrs.csv)).toEqual([salesCsv, left.attrs.csv]);
      expect(read.value.blocks[0].hash).toBe(updated.hash);
    }
    expect(Math.min(times[0]!, times[2]!), "dry run").toBeLessThan(timeBudgetMs());
    expect(Math.min(times[1]!, times[3]!), "edit").toBeLessThan(timeBudgetMs());
  });

  // The test above times the whole call, most of which is reading and storing the document. This times the charts' part alone.
  it("works out the updates for the many charts of a removed table in linear time", () => {
    const schema = createSchema(schemaWithBlocks(defaultSchemaSpec, [chartBlock]));
    const doc = { blocks: [salesTable, ...Array.from({ length: 100_000 }, (_, i) => followed(`k${i}`))] } as Doc;
    const edited = runAgentEdit(createState({ schema, doc }), { kind: "patch", ops: [{ type: "remove_block", blockId: "t1" }], expectedBlocks: Object.fromEntries(tableIds(salesTable).map((id) => [id, blockHash(findBlock(doc, id)!)])) }, { kind: "agent", id: "a" });
    if (!edited.ok) throw new Error(edited.error.message);
    const run = () => chartsKeepingData(doc, edited.value);
    run();
    const { ms, value } = timeFastest(run);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value.ops.map((op) => (op as { blockId: string }).blockId)).toEqual(Array.from({ length: 1_000 }, (_, i) => `k${i}`));
    expect(value.notRefreshed).toBe(99_000);
  });

  const wideTable = { ...salesTable, children: [...salesTable.children.slice(0, 4), { id: "r3", type: "table_row", children: [{ ...cell("b1", "S".repeat(20_000)), attrs: { column: "c1" } }, { ...cell("b2", "25"), attrs: { column: "c2" } }] }] };

  it("counts the removed table's text, so a removal whose chart keeps the data fits in a nearly full document", async () => {
    const blocks = [wideTable, followed("k1"), paragraph("p1", "x")];
    const { bytes } = await startHolding(blocks);
    // Room for the request itself but not for 20,000 characters more.
    const { base } = await startHolding(blocks, { maxDocumentBytes: bytes + 8_000 });
    const done = await tool(base, "d1", "patch_document", await removalOf(base, wideTable));
    expect(done.isError).toBe(false);
    const read = await tool(base, "d1", "read_document", { blockIds: ["k1"] });
    expect(read.value.blocks[0].attrs.csv).toContain("S".repeat(20_000));
  });

  it("refuses the removal when the document has no room for its charts' data, and says how to go on", async () => {
    const { base } = await startHolding([wideTable, followed("k1"), followed("k2"), followed("k3")], { maxDocumentBytes: 50_000 });
    const refused = await tool(base, "d1", "patch_document", await removalOf(base, wideTable));
    expect(refused.value.error).toMatchObject({ code: "document_too_large", details: { chartCount: 3 } });
    expect(refused.value.error.fix).toContain("source: null");
    // The way out it names works.
    for (const id of ["k1", "k2", "k3"]) {
      expect(refused.value.error.details.chartIds).toContain(id);
      const hash = (await tool(base, "d1", "read_document", { blockIds: [id] })).value.blocks[0].hash;
      expect((await tool(base, "d1", "update_chart", { blockId: id, source: null, expectedBlocks: { [id]: hash } })).isError).toBe(false);
    }
    expect((await tool(base, "d1", "patch_document", await removalOf(base, wideTable))).isError).toBe(false);
  });

  it("updates a chart's source: links it, keeps the link on a spec change, and unlinks it with csv, tableId or null", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro"), salesTable]);
    const rootHash = (await tool(base, "d1", "read_document", {})).value.rootHash;
    await tool(base, "d1", "create_chart", { at: { parentId: null, index: 2 }, csv: "Region,Sales\nOld,1", spec: { version: 1, type: "column", x: "Region", y: ["Sales"] }, expectedBlocks: { $root: rootHash } });
    await waitFor(() => chartsOf(editor).length === 1);
    const id = chartsOf(editor)[0]!.id;
    const hashOf = async (...ids: string[]) => Object.fromEntries((await tool(base, "d1", "read_document", { blockIds: ids })).value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash]));

    const linked = await tool(base, "d1", "update_chart", { blockId: id, source: { tableId: "t1" }, expectedBlocks: await hashOf(id, "t1") });
    expect(linked.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs as { source?: unknown }).source !== undefined);
    expect(chartsOf(editor)[0]!.attrs).toMatchObject({ csv: writeCsv(readCsv("Region,Sales\nNorth,10\nSouth,25"), { newline: "\n" }), source: { tableId: "t1" } });

    const retitled = await tool(base, "d1", "update_chart", { blockId: id, spec: { version: 1, type: "bar", x: "Region", y: ["Sales"], title: "Titled" }, expectedBlocks: await hashOf(id) });
    expect(retitled.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs!.spec as { title?: string }).title === "Titled");
    expect(chartsOf(editor)[0]!.attrs).toMatchObject({ source: { tableId: "t1" } });

    const unlinked = await tool(base, "d1", "update_chart", { blockId: id, source: null, expectedBlocks: await hashOf(id) });
    expect(unlinked.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs as { source?: unknown }).source === undefined);
    expect(chartsOf(editor)[0]!.attrs!.csv).toBe(writeCsv(readCsv("Region,Sales\nNorth,10\nSouth,25"), { newline: "\n" }));

    await tool(base, "d1", "update_chart", { blockId: id, source: { tableId: "t1" }, expectedBlocks: await hashOf(id, "t1") });
    await waitFor(() => (chartsOf(editor)[0]!.attrs as { source?: unknown }).source !== undefined);
    const replaced = await tool(base, "d1", "update_chart", { blockId: id, csv: "Region,Sales\nEast,3", expectedBlocks: await hashOf(id) });
    expect(replaced.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs as { source?: unknown }).source === undefined);

    const before = JSON.stringify(chartsOf(editor)[0]);
    const both = await tool(base, "d1", "update_chart", { blockId: id, csv: "Region,Sales\nEast,3", source: { tableId: "t1" }, expectedBlocks: await hashOf(id, "t1") });
    expect(both.value.error.code).toBe("invalid_request");
    const missingHash = await tool(base, "d1", "update_chart", { blockId: id, source: { tableId: "t1" }, expectedBlocks: await hashOf(id) });
    expect(missingHash.value.error.code).toBe("expected_blocks_missing");
    expect(JSON.stringify(chartsOf(editor)[0])).toBe(before);
  });

  it("will not check a spec against a chart's attached data file, and csv replaces the file", async () => {
    const { base } = await start();
    const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
    const fileChart = { id: "f1", type: "chart", attrs: { spec, csv: "", file: { url: "https://files.example/big.csv", name: "big.csv" } } };
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro"), fileChart]);
    const hashOf = async (...ids: string[]) => Object.fromEntries((await tool(base, "d1", "read_document", { blockIds: ids })).value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash]));
    const refused = await tool(base, "d1", "update_chart", { blockId: "f1", spec: { ...spec, title: "T" }, expectedBlocks: await hashOf("f1") });
    expect(refused.value.error.code).toBe("invalid_request");
    expect(refused.value.error.message).toContain("attached file");
    expect(chartsOf(editor)[0]!.attrs).toMatchObject({ file: { url: "https://files.example/big.csv" } });
    const replaced = await tool(base, "d1", "update_chart", { blockId: "f1", csv: "Region,Sales\nEast,3", expectedBlocks: await hashOf("f1") });
    expect(replaced.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs as { file?: unknown }).file === undefined);
    expect(chartsOf(editor)[0]!.attrs).toMatchObject({ csv: "Region,Sales\nEast,3\n" });
  });

  it("lists the chart tools only when the chart block is the one they write", async () => {
    const ownChart = defineBlock({ type: "chart", spec: { kind: "atom", attrs: { points: { default: 0, validate: (value) => Number.isInteger(value) } } } });
    const { base } = await start({ blocks: [ownChart] });
    const names = (await rpc(base, "d1", "tools/list")).json.result.tools.map((entry: { name: string }) => entry.name);
    expect(names).toContain("patch_document");
    expect(names).not.toContain("create_chart");
    expect(names).not.toContain("update_chart");
  });

  it("writes no table data into a deployer's own chart block when its table is removed", async () => {
    const ownChart = defineBlock({ type: "chart", spec: { kind: "atom", attrs: { source: { default: null, validate: () => true } } } });
    const { base } = await start({ blocks: [ownChart] });
    const editor = await editorWith(base, "d1", [paragraph("p1", "x"), salesTable, { id: "k1", type: "chart", attrs: { source: { tableId: "t1" } } }]);
    const done = await tool(base, "d1", "patch_document", { ops: [{ type: "remove_block", blockId: "t1" }], expectedBlocks: await hashesOf(base) });
    expect(done.isError).toBe(false);
    await waitFor(() => readDoc(editor.doc).blocks.length === 2);
    expect(chartsOf(editor)[0]!.attrs).toEqual({ source: { tableId: "t1" } });
  });

  it("updates a chart's data and spec in one step, keeps what is left out, and refuses what does not fit", async () => {
    const { base } = await start();
    const editor = await editorWith(base, "d1", [paragraph("p1", "intro")]);
    const rootHash = (await tool(base, "d1", "read_document", {})).value.rootHash;
    await tool(base, "d1", "create_chart", { at: { parentId: null, index: 1 }, csv: monthly, spec: { version: 1, type: "column", x: "Month", y: ["Revenue"], title: "First" }, expectedBlocks: { $root: rootHash } });
    await waitFor(() => chartsOf(editor).length === 1);
    const id = chartsOf(editor)[0]!.id;
    const hashOf = async () => (await tool(base, "d1", "read_document", { blockIds: [id] })).value.blocks[0].hash as string;

    const specOnly = await tool(base, "d1", "update_chart", { blockId: id, spec: { version: 1, type: "line", x: "Month", y: ["Revenue"], title: "Second" }, expectedBlocks: { [id]: await hashOf() } });
    expect(specOnly.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs!.spec as { title?: string }).title === "Second");
    expect(chartsOf(editor)[0]!.attrs!.csv).toBe(monthlyNormal);

    const dataOnly = await tool(base, "d1", "update_chart", { blockId: id, csv: "Month,Revenue\n2024-04,5\n2024-05,6", expectedBlocks: { [id]: await hashOf() } });
    expect(dataOnly.isError).toBe(false);
    await waitFor(() => chartsOf(editor)[0]!.attrs!.csv === writeCsv(readCsv("Month,Revenue\n2024-04,5\n2024-05,6"), { newline: "\n" }));
    expect(chartsOf(editor)[0]!.attrs!.spec).toMatchObject({ type: "line", title: "Second" });

    const both = await tool(base, "d1", "update_chart", { blockId: id, csv: "Day,Visits\nMon,3\nTue,4", spec: { version: 1, type: "bar", x: "Day", y: ["Visits"] }, expectedBlocks: { [id]: await hashOf() } });
    expect(both.isError).toBe(false);
    await waitFor(() => (chartsOf(editor)[0]!.attrs!.spec as { x?: string }).x === "Day");

    const before = JSON.stringify(chartsOf(editor)[0]);
    const misfit = await tool(base, "d1", "update_chart", { blockId: id, csv: "Month,Revenue\n2024-04,5", expectedBlocks: { [id]: await hashOf() } });
    expect(misfit.isError).toBe(true);
    expect(misfit.value.error.code).toBe("unknown_column");
    const nothing = await tool(base, "d1", "update_chart", { blockId: id, expectedBlocks: { [id]: await hashOf() } });
    expect(nothing.value.error.code).toBe("invalid_request");
    const stale = await tool(base, "d1", "update_chart", { blockId: id, spec: { version: 1, type: "bar", x: "Day", y: ["Visits"] }, expectedBlocks: { [id]: "stale" } });
    expect(stale.value.error.code).toBe("version_conflict");
    const p1Hash = (await tool(base, "d1", "read_document", { blockIds: ["p1"] })).value.blocks[0].hash;
    const notChart = await tool(base, "d1", "update_chart", { blockId: "p1", csv: "a,b\n1,2", expectedBlocks: { p1: p1Hash } });
    expect(notChart.value.error.code).toBe("block_not_found");
    const gone = await tool(base, "d1", "update_chart", { blockId: "ghost", csv: "a,b\n1,2", expectedBlocks: { ghost: "x" } });
    expect(gone.value.error.code).toBe("version_conflict");

    expect(JSON.stringify(chartsOf(editor)[0])).toBe(before);

    // A spec-only update made on a read from before the CSV changed is a stale read, not a bad spec.
    const readBefore = await hashOf();
    const changed = await tool(base, "d1", "update_chart", { blockId: id, csv: "Month,Revenue\n2024-04,5", spec: { version: 1, type: "line", x: "Month", y: ["Revenue"] }, expectedBlocks: { [id]: readBefore } });
    expect(changed.isError).toBe(false);
    const late = await tool(base, "d1", "update_chart", { blockId: id, spec: { version: 1, type: "bar", x: "Day", y: ["Visits"] }, expectedBlocks: { [id]: readBefore } });
    expect(late.value.error.code).toBe("version_conflict");
  });
});

describe("MCP limits", () => {
  it("refuses a body over the cap, and one nested too deep, without parsing them, within the time budget", async () => {
    const { base } = await start({ maxBodyBytes: 256 * 1024 });
    const head = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_document","arguments":';
    const bodies = {
      "too large": head + JSON.stringify({ blockIds: ["a".repeat(400 * 1024)] }) + "}}",
      "deeply nested arrays": head + "[".repeat(200_000),
      "deeply nested objects": head + '{"a":'.repeat(50_000),
      "many unmatched openers": "[".repeat(250_000),
    };
    for (const [name, body] of Object.entries(bodies)) {
      await post(base, "d1", body); // warm-up
      const { ms, value: reply } = await timeFastestAsync(() => post(base, "d1", body));
      expect(ms, name).toBeLessThan(timeBudgetMs());
      if (name === "too large") {
        expect(reply.status).toBe(413);
        expect(reply.json.error.code).toBe(-32600);
      } else {
        expect(reply.json.error.code, name).toBe(-32600);
        expect(reply.json.error.message, name).toMatch(/deep|nest/i);
      }
    }
    // A request that nests as deep as a document may is still served.
    const served = await tool(base, "d1", "read_document", {});
    expect(served.isError).toBe(false);
  });

  it("serves requests whose strings hold brackets and escaped quotes, and counts only real nesting", async () => {
    const { base } = await start();
    // Brackets and quotes inside strings are text, not nesting.
    for (const query of ["[".repeat(500), '\\"' + "{".repeat(400), '"'.repeat(300) + "]]]]", "\\".repeat(200) + "["]) {
      const found = await tool(base, "d1", "search_document", { query });
      expect(found.isError, query.slice(0, 8)).toBe(false);
    }
    // Deep, but within what a document may hold: it reaches the engine and passes.
    let block: object = paragraph("leaf", "x");
    for (let i = 0; i < 90; i++) block = { type: "blockquote", children: [block] };
    const empty = await tool(base, "d1", "read_document", {});
    const deep = await tool(base, "d1", "insert_blocks", { at: { parentId: null, index: 0 }, blocks: [block], dryRun: true, expectedBlocks: { $root: empty.value.rootHash } });
    expect(deep.isError).toBe(false);
    expect(deep.value.dryRun).toBe(true);

    // Nested at exactly the pre-scan's cap (the request's own three levels, then lists): the engine refuses it, by its own code.
    const nested = (levels: number) =>
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_document","arguments":{"x":' + "[".repeat(levels) + "]".repeat(levels) + "}}}";
    const atCap = await post(base, "d1", nested(MAX_NESTING + 5));
    expect(atCap.status).toBe(200);
    expect(atCap.json.result.structuredContent.error.code).toBe("too_deep");
    // One level more is refused before parsing.
    const overCap = await post(base, "d1", nested(MAX_NESTING + 6));
    expect(overCap.status).toBe(400);
    expect(overCap.json.error.code).toBe(-32600);
  });

  it("rate limits calls per actor, and not other actors", async () => {
    const { base } = await start({ rate: { perSecond: 0.001, burst: 3 } });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await rpc(base, "d1", "ping")).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    const limited = await rpc(base, "d1", "ping");
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect(limited.json.error.code).toBe(-32000);
    expect((await rpc(base, "d1", "ping", undefined, token("d1", "edit", "another-bot"))).status).toBe(200);
  });
});

describe("a document that holds a block the schema refuses (#767)", () => {
  type Entries = Y.Map<Y.Map<unknown>>;
  it.each<[string, (entries: Entries) => void]>([
    ["a paragraph with no kind", (entries) => entries.get("b")!.delete("kind")],
    ["a paragraph stored under another", (entries) => void entries.get("b")!.set("parent", "a")],
    ["a block whose id the engine refuses", (entries) => void entries.set("$x", new Y.Map<unknown>(Object.entries({ type: "horizontal_rule", kind: "atom", parent: null, order: "a5" })))],
  ])("can be read and edited: %s", async (_name, damage) => {
    const { base } = await start();
    const client = await editorWith(base, "d1", [paragraph("a", "one"), paragraph("b", "two")]);
    damage(client.doc.getMap("blocks") as Entries);
    // Updates go out in order, so the server has the damage once it has the block added after it.
    const binding = bindYDoc(client.doc, { onRemoteTransaction: () => {} });
    binding.applyOperations([{ type: "insert_block", parentId: null, index: 2, block: paragraph("c", "three") }]);
    const deadline = Date.now() + 5000;
    let read = await tool(base, "d1", "read_document", {});
    while (read.value.blocks.length < 3 && Date.now() < deadline) read = await tool(base, "d1", "read_document", {});
    expect(read.value.blocks.map(({ id }: { id: string }) => id)).toEqual(["a", "b", "c"]);
    expect(read.text).toContain("two");
    const edited = await tool(base, "d1", "insert_blocks", { at: { after: "b" }, blocks: [paragraph("n", "new")], expectedBlocks: { b: read.value.blocks[1].hash } });
    expect(edited.isError, edited.text).toBe(false);
    await waitFor(() => textOf(client).join() === "one,two,new,three");
  });
});
