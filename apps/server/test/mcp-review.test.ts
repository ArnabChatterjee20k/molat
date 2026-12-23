// Suggestions and comments made through the MCP endpoint, at each access level.
import { afterEach, describe, expect, it } from "vitest";
import { findBlock, findBlockSuggestions, findCommentThreads, findSuggestions, type Actor, type Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "@molat/sync";
import { commentLimits, type AgentCommentStore } from "../src/agent-comments.ts";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import type { McpOptions } from "../src/mcp.ts";
import { createCollabServer, type CollabServer, type CollabServerOptions } from "../src/server.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const doc = "d1";
const servers: CollabServer[] = [];
const clients: TestClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const bot = { kind: "agent", id: "bot", model: "test-model", runId: "run-1" } as const;
const signed = (access: Access, sub: string, kind: "user" | "agent") => signToken(secret, { sub, doc, access, exp: Math.floor(Date.now() / 1000) + 60, kind });
const paragraph = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });

/** Like `waitFor`, for a check that asks the server. */
async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await check())) if (Date.now() > deadline) throw new Error("timed out waiting for condition");
}

/** A server with a document of two paragraphs, open in an editor. */
async function start(mcp: McpOptions = {}, extra: Partial<CollabServerOptions> = {}) {
  const server = createCollabServer({
    store: createMemoryStore(),
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes: 1024 * 1024,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    roomIdleMs: 0,
    ...extra,
    mcp: { rate: { perSecond: 1000, burst: 1000 }, ...mcp },
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");

  const rpc = async (method: string, params: unknown, access: Access) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp/${doc}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${signed(access, bot.id, "agent")}`, "molat-agent-model": bot.model, "molat-run-id": bot.runId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await response.json()) as { result: any }).result;
  };
  const call = async (access: Access, name: string, args: object) => {
    const result = await rpc("tools/call", { name, arguments: args }, access);
    return { isError: result.isError === true, value: result.structuredContent };
  };
  const hashes = async (): Promise<Record<string, string>> => {
    const { value } = await call("read", "read_document", {});
    return { $root: value.rootHash, ...Object.fromEntries(value.blocks.map((block: { id: string; hash: string }) => [block.id, block.hash])) };
  };

  const editor = new TestClient(`ws://127.0.0.1:${port}/collab/${doc}?token=${signed("edit", "ada", "user")}`);
  clients.push(editor);
  await editor.synced;
  const change = (...ops: Operation[]) => bindYDoc(editor.doc, { onRemoteTransaction: () => {} }).applyOperations(ops);
  change({ type: "insert_block", parentId: null, index: 0, block: paragraph("a", "The quick fox") }, { type: "insert_block", parentId: null, index: 1, block: paragraph("b", "Two") });
  await until(async () => "b" in (await hashes()));
  const tools = async (access: Access): Promise<string[]> => (await rpc("tools/list", {}, access)).tools.map((tool: { name: string }) => tool.name);
  return { call, hashes, change, tools, seen: () => readDoc(editor.doc) };
}

/** A comment store in memory, as each actor sees it, and what it holds. */
function memoryComments() {
  const threads: { id: string; documentId: string; anchor: object; body: string; author: Actor }[] = [];
  const comments = (author: Actor): AgentCommentStore => ({
    create: async (documentId, anchor, body) => {
      const id = `thread-${threads.length + 1}`;
      threads.push({ id, documentId, anchor, body, author });
      return { id };
    },
  });
  return { comments, threads };
}

describe("suggestions over MCP", () => {
  it("a suggest token proposes text and blocks, connected editors see them, and only an edit token resolves them", async () => {
    const { call, hashes, seen } = await start();
    const text = await call("suggest", "replace_text", { blockId: "a", from: 4, to: 9, text: "slow", suggest: true, expectedBlocks: await hashes() });
    expect(text.value).toMatchObject({ saved: true, suggestions: [expect.any(String)] });
    const blocks = await call("suggest", "insert_blocks", { at: { after: "a" }, blocks: [paragraph("n", "New")], suggest: true, expectedBlocks: await hashes() });
    const removal = await call("suggest", "patch_document", { ops: [{ type: "remove_block", blockId: "b" }], suggest: true, expectedBlocks: await hashes() });
    await waitFor(() => findBlockSuggestions(seen()).length === 2);
    expect(findSuggestions(seen())).toMatchObject([{ id: text.value.suggestions[0], author: bot }]);
    expect(findBlockSuggestions(seen())).toMatchObject([{ blockId: "n", kind: "insert", author: bot }, { blockId: "b", kind: "remove", author: bot }]);

    const accept = { suggestions: [...text.value.suggestions, ...blocks.value.suggestions, ...removal.value.suggestions], accept: true, expectedBlocks: await hashes() };
    expect((await call("suggest", "resolve_suggestions", accept)).value.error.code).toBe("forbidden");
    expect((await call("edit", "resolve_suggestions", accept)).value).toMatchObject({ saved: true });
    await waitFor(() => findBlockSuggestions(seen()).length === 0);
    expect(seen().blocks).toEqual([paragraph("a", "The slow fox"), paragraph("n", "New")]);
  });

  it("each level lists and may call what it allows; without suggest: true a suggest token changes nothing", async () => {
    const { call, hashes, tools, seen } = await start({ comments: memoryComments().comments });
    const read = ["read_document", "search_document", "slides_outline", "slides_read"];
    expect(await tools("read")).toEqual(read);
    expect(await tools("comment")).toEqual([...read, "add_comment"]);
    expect((await tools("suggest")).sort()).toEqual([...read, "add_comment", "insert_blocks", "replace_text", "patch_document"].sort());
    expect(await tools("edit")).toContain("resolve_suggestions");
    const before = seen();
    const expectedBlocks = await hashes();
    for (const suggest of [undefined, false, "true", 1]) {
      const refused = await call("suggest", "replace_text", { blockId: "a", text: "x", suggest, expectedBlocks });
      expect(refused.value.error, String(suggest)).toMatchObject({ code: "forbidden", fix: expect.stringContaining("suggest: true") });
    }
    for (const access of ["read", "comment"] as const) expect((await call(access, "replace_text", { blockId: "a", text: "x", suggest: true, expectedBlocks })).value.error.code).toBe("forbidden");
    expect((await call("suggest", "update_chart", { blockId: "a", suggest: true, expectedBlocks })).value.error.code).toBe("forbidden");
    expect((await call("read", "add_comment", { blockId: "a", body: "x", expectedBlocks })).value.error.code).toBe("forbidden");
    // Formatting would change the document at once.
    const format = { ops: [{ type: "add_mark", blockId: "a", from: 0, to: 3, mark: { type: "bold" } }], suggest: true, expectedBlocks };
    expect((await call("suggest", "patch_document", format)).value.error.code).toBe("suggestion_unsupported");
    expect(await hashes()).toEqual(expectedBlocks);
    expect(seen()).toEqual(before);
  });

  it("a short request can't take the document past its limit with the author of many suggestions", async () => {
    // Every second letter is struck by someone else, so removing the block's text marks each of the others on its own.
    const struck = { type: "deletion", attrs: { suggestion: "s", author: { kind: "user", id: "ada" } } };
    const content = Array.from({ length: 1000 }, (_, i) => (i % 2 ? { text: "x" } : { text: "y", marks: [struck] }));
    const maxDocumentBytes = 12_000;
    const { call, hashes, change } = await start({}, { maxDocumentBytes });
    change({ type: "insert_block", parentId: null, index: 2, block: { id: "striped", type: "paragraph", content } });
    await until(async () => "striped" in (await hashes()));
    const before = await hashes();
    const removal = { ops: [{ type: "remove_inline", blockId: "striped", offset: 0, length: 1000 }], suggest: true, expectedBlocks: before };
    // It would take about 7,000 bytes; the request is a few hundred.
    expect((await call("suggest", "patch_document", removal)).value.error?.code).toBe("document_too_large");
    expect(await hashes()).toEqual(before);
  });
});

describe("comments over MCP", () => {
  it("keeps the thread in the store as the agent's, and its anchor in the document", async () => {
    const { comments, threads } = memoryComments();
    const { call, hashes, seen } = await start({ comments });
    const added = await call("comment", "add_comment", { blockId: "a", from: 4, to: 9, body: "Is it?", expectedBlocks: await hashes() });
    expect(added.value).toMatchObject({ saved: true, thread: expect.any(String) });
    expect(threads).toEqual([{ id: added.value.thread, documentId: doc, anchor: { quote: "quick", blockId: "a" }, body: "Is it?", author: bot }]);
    await waitFor(() => findCommentThreads(seen()).length === 1);
    expect(findBlock(seen(), "a")!.content![1]).toEqual({ text: "quick", marks: [{ type: "comment", attrs: { thread: added.value.thread } }] });
  });

  it("stores nothing for a dry run or for a call it refuses", async () => {
    const { comments, threads } = memoryComments();
    const { call, hashes } = await start({ comments });
    const expectedBlocks = await hashes();
    const comment = async (more: object) => (await call("comment", "add_comment", { blockId: "a", body: "x", expectedBlocks, ...more })).value;
    expect(await comment({ dryRun: true })).toMatchObject({ dryRun: true, ops: [{ type: "add_mark", mark: { type: "comment", attrs: { thread: "new" } } }] });
    for (const [more, code] of [
      [{ body: " " }, "invalid_request"],
      [{ body: 7 }, "invalid_request"],
      [{ body: "x".repeat(commentLimits.maxBodyChars + 1) }, "too_large"],
      [{ dryRun: null }, "invalid_request"],
      [{ suggest: true }, "invalid_request"],
      [{ from: 3, to: 3 }, "empty_range"],
      [{ blockId: "gone", expectedBlocks: { gone: "x" } }, "version_conflict"],
      [{ expectedBlocks: { a: "old" } }, "version_conflict"],
      [{ expectedBlocks: {} }, "expected_blocks_missing"],
    ] as const) expect((await comment(more)).error?.code, JSON.stringify(more).slice(0, 60)).toBe(code);
    expect(threads).toEqual([]);
    expect(await hashes()).toEqual(expectedBlocks);
  });

  it("says when the store refuses the comment, and leaves the document alone", async () => {
    let refusal: unknown = Object.assign(new Error("internal words"), { name: "BackendError", kind: "forbidden" });
    const { call, hashes } = await start({ comments: () => ({ create: () => Promise.reject(refusal) }) });
    const expectedBlocks = await hashes();
    const refused = await call("comment", "add_comment", { blockId: "a", body: "x", expectedBlocks });
    expect(refused.value.error).toMatchObject({ code: "comment_not_stored", details: { kind: "forbidden" } });
    refusal = new Error("internal words");
    const failed = await call("comment", "add_comment", { blockId: "a", body: "x", expectedBlocks });
    expect(failed.value.error).toMatchObject({ code: "comment_not_stored", fix: expect.stringContaining("may have been stored") });
    expect(JSON.stringify([refused, failed])).not.toContain("internal words");
    expect(await hashes()).toEqual(expectedBlocks);
  });

  it("says that a stored comment has no place when the text changes while it is being stored", async () => {
    const { comments, threads } = memoryComments();
    let meanwhile = async () => {};
    const { call, hashes, change, seen } = await start({
      comments: (actor) => ({
        create: async (...args) => {
          const thread = await comments(actor).create(...args);
          await meanwhile();
          return thread;
        },
      }),
    });
    const before = await hashes();
    meanwhile = async () => {
      change({ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "Now: " }] });
      await until(async () => (await hashes()).a !== before.a);
    };
    const late = await call("comment", "add_comment", { blockId: "a", from: 4, to: 9, body: "Is it?", expectedBlocks: before });
    const [stored] = threads;
    expect(late.value.error).toMatchObject({ code: "comment_not_anchored", details: { thread: stored!.id, cause: "version_conflict" } });
    expect(findCommentThreads(seen())).toEqual([]);
  });
});
