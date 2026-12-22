import "fake-indexeddb/auto";
import { createServer } from "node:net";
import { createEditor, findBlock, tableGrid, type Block } from "@molat/engine";
import { createCollabServer, createTokenAuthorizer, signToken, type CollabServer, type DocumentStore } from "@molat/server";
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { OfflineProvider, type OfflineProviderOptions } from "../src/index.ts";

// End-to-end against the real molat-server (apps/server) in this process, with an in-memory store.

const secret = "agent-offline-test-secret";
const fastTiming = {
  initialRetryDelayMs: 20,
  maxRetryDelayMs: 100,
  heartbeatIntervalMs: 5_000,
  replyTimeoutMs: 2_000,
  confirmDelayMs: 5,
  leaderLeaseMs: 300,
};

let count = 0;
const providers: OfflineProvider[] = [];
const servers: CollabServer[] = [];

afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.destroy()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function newSetup() {
  count += 1;
  return { databaseName: `agent-offline-real-${count}`, documentId: `real-doc-${count}` };
}

function token(access: "edit" | "read" = "edit"): string {
  return signToken(secret, { sub: `user-${access}`, doc: "*", access, exp: Math.floor(Date.now() / 1000) + 3600 });
}

/** Keeps documents across server restarts, like Postgres and S3 would. */
function memoryStore(): DocumentStore & { text(documentId: string): string } {
  const documents = new Map<string, { snapshot: Uint8Array | null; snapshotVersion: number | null; updates: Uint8Array[] }>();
  return {
    async load(documentId) {
      const stored = documents.get(documentId);
      return { snapshot: stored?.snapshot ?? null, snapshotVersion: stored?.snapshotVersion ?? null, updates: [...(stored?.updates ?? [])] };
    },
    async appendUpdate(documentId, update) {
      const stored = documents.get(documentId) ?? { snapshot: null, snapshotVersion: null, updates: [] };
      stored.updates.push(update);
      documents.set(documentId, stored);
    },
    async compact(documentId, state, _basedOnVersion, keptRows = []) {
      const stored = documents.get(documentId);
      const isKept = (row: Uint8Array) => keptRows.some((other) => Buffer.from(other).equals(row));
      const rows = stored?.updates ?? [];
      const merged = Y.mergeUpdates([...(stored?.snapshot ? [stored.snapshot] : []), ...rows.filter((row) => !isKept(row)), state]);
      const version = (stored?.snapshotVersion ?? 0) + 1;
      documents.set(documentId, { snapshot: merged, snapshotVersion: version, updates: rows.filter(isKept) });
      return { version, state: merged };
    },
    async isReady() {
      return true;
    },
    text(documentId) {
      const stored = documents.get(documentId);
      const doc = new Y.Doc();
      if (stored?.snapshot) Y.applyUpdate(doc, stored.snapshot);
      for (const update of stored?.updates ?? []) Y.applyUpdate(doc, update);
      return doc.getText("body").toString();
    },
  };
}

async function startServer(store: DocumentStore, port: number): Promise<CollabServer> {
  const server = createCollabServer({
    store,
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes: 16 * 1024 * 1024,
    flushIntervalMs: 0,
    compactAfterUpdates: 50,
  });
  await server.listen(port, "127.0.0.1");
  servers.push(server);
  return server;
}

async function stopServer(server: CollabServer): Promise<void> {
  servers.splice(servers.indexOf(server), 1);
  await server.close();
}

async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function openConnections(port: number): Promise<number> {
  const metrics = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
  return Number(/^molat_connections (\d+)$/m.exec(metrics)?.[1]);
}

function open(options: Partial<OfflineProviderOptions> & { databaseName: string; documentId: string }): OfflineProvider {
  const provider = new OfflineProvider({ doc: new Y.Doc(), timing: fastTiming, token: () => token(), ...options });
  providers.push(provider);
  return provider;
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function varUint(value: number): number[] {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
  return [...bytes, value];
}

function type(provider: OfflineProvider, value: string): void {
  const body = provider.doc.getText("body");
  body.insert(body.length, value);
}

describe("against the real molat-server", () => {
  it("syncs edits made offline once the server is up, and they reach its store", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const store = memoryStore();
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await provider.whenLoaded;
    await waitFor(() => provider.isLeader && provider.status === "offline", "offline");
    type(provider, "written offline");
    const server = await startServer(store, port);
    await waitFor(() => provider.status === "synced", "synced");
    // Synced means applied in the room; closing the server flushes it to the store.
    await stopServer(server);
    expect(store.text(setup.documentId)).toBe("written offline");
  });

  it("shows edits as not synced while the server can't store them, and syncs them once it can", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const store = memoryStore();
    const append = store.appendUpdate.bind(store);
    let isDown = false;
    store.appendUpdate = async (documentId, update) => {
      if (isDown) throw new Error("storage down");
      await append(documentId, update);
    };
    await startServer(store, port);
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}`, timing: { ...fastTiming, heartbeatIntervalMs: 200, replyTimeoutMs: 300 } });
    await waitFor(() => provider.status === "synced", "synced");
    isDown = true;
    const statuses = new Set<string>();
    provider.onChange(() => statuses.add(provider.status));
    type(provider, "kept");
    await waitFor(() => statuses.has("offline"), "offline");
    expect(provider.pendingChanges).toBeGreaterThan(0);
    expect(statuses).not.toContain("synced");
    isDown = false;
    await waitFor(() => provider.status === "synced", "synced again");
    expect(store.text(setup.documentId)).toBe("kept");
  });

  it("reconnects and loses no edit when the server has to load the document again", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const store = memoryStore();
    const server = await startServer(store, port);
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await waitFor(() => provider.status === "synced", "synced");
    type(provider, "one");
    await waitFor(() => provider.status === "synced" && provider.pendingChanges === 0, "synced after typing");
    const statuses = new Set<string>();
    provider.onChange(() => statuses.add(provider.status));

    // Lists too deep for Yjs to delete, then the update that deletes them: the room can't finish it.
    const other = new Y.Doc();
    let list = other.getArray<unknown>("lists");
    other.transact(() => {
      for (let level = 0; level < 20_000; level++) {
        const inner = new Y.Array<unknown>();
        list.insert(0, [inner]);
        list = inner;
      }
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/collab/${setup.documentId}`, ["molat", `molat.token.${token()}`]);
    await new Promise((resolve) => (socket.onopen = resolve));
    for (const update of [Y.encodeStateAsUpdate(other), new Uint8Array([0, 1, ...varUint(other.clientID), 1, 0, 1])]) {
      socket.send(new Uint8Array([0, 2, ...varUint(update.length), ...update]));
    }
    await waitFor(() => statuses.has("offline"), "offline");
    type(provider, " two");
    await waitFor(() => provider.status === "synced" && provider.pendingChanges === 0, "synced again");
    expect(server.metrics.roomsFailed).toBe(1);
    await waitFor(() => store.text(setup.documentId) === "one two", "both edits stored");
    socket.close();
  });

  it("shares one connection between two tabs and syncs both tabs' edits", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    await startServer(memoryStore(), port);
    const url = `ws://127.0.0.1:${port}`;
    const tabA = open({ ...setup, url });
    const tabB = open({ ...setup, url });
    // Someone else, in another browser.
    const other = open({ databaseName: `${setup.databaseName}-other`, documentId: setup.documentId, url });
    await waitFor(() => [tabA, tabB, other].every((provider) => provider.status === "synced"), "all synced");
    type(tabA, "A");
    type(tabB, "B");
    await waitFor(() => other.doc.getText("body").length === 2, "the other browser to get both edits");
    await waitFor(() => tabA.status === "synced" && tabB.status === "synced", "both tabs synced");
    expect(await openConnections(port)).toBe(2);
  });

  it("keeps a read-only viewer of a document with deletions connected", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    await startServer(memoryStore(), port);
    const url = `ws://127.0.0.1:${port}`;
    const editor = open({ ...setup, url });
    await waitFor(() => editor.status === "synced", "editor synced");
    type(editor, "hello world");
    editor.doc.getText("body").delete(0, 6);
    await waitFor(() => editor.status === "synced", "the deletion synced");

    const viewer = open({ databaseName: `${setup.databaseName}-viewer`, documentId: setup.documentId, url, token: () => token("read") });
    await waitFor(() => viewer.doc.getText("body").toString() === "world", "the viewer to load the document");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(viewer.error).toBeNull();
    expect(viewer.status).toBe("synced");
  });

  it("a viewer of a table with a hidden cell stays connected, and gets the repair from an editor", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    await startServer(memoryStore(), port);
    const url = `ws://127.0.0.1:${port}`;
    const cell = (id: string, column: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [{ id: `p${id}`, type: "paragraph", content: [{ text: id }] }] });
    const isShown = (doc: Y.Doc): boolean => {
      const table = findBlock(readDoc(doc), "t");
      const grid = table && tableGrid(table);
      return grid?.ok === true && grid.value.placeOfCell("hidden") !== undefined;
    };
    const writer = open({ ...setup, url });
    await waitFor(() => writer.status === "synced", "the writer synced");
    const seed = bindYDoc(writer.doc, { onRemoteTransaction: () => {} });
    seed.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "t", type: "table", children: [{ id: "c0", type: "table_column" }, { id: "r0", type: "table_row", children: [cell("a", "c0"), cell("hidden", "gone")] }] } }]);
    seed.destroy();
    await waitFor(() => writer.status === "synced", "the table synced");

    const viewer = open({ databaseName: `${setup.databaseName}-viewer`, documentId: setup.documentId, url, token: () => token("read") });
    await waitFor(() => readDoc(viewer.doc).blocks.length === 1, "the viewer to load the document");
    const viewerEditor = createEditor({ doc: readDoc(viewer.doc) });
    bindEditor(viewer.doc, viewerEditor, { canWrite: false });
    bindEditor(writer.doc, createEditor({ doc: readDoc(writer.doc) }), { canWrite: true });
    expect(isShown(writer.doc)).toBe(true);
    await waitFor(() => isShown(viewer.doc), "the viewer to get the repair");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(viewerEditor.doc).toEqual(readDoc(writer.doc));
    expect([viewer.isReadOnly, viewer.error, viewer.status, viewer.pendingChanges]).toEqual([false, null, "synced", 0]);
  });

  it("does not confirm an edit until the server has stored it", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const inner = memoryStore();
    let writesStarted = 0;
    let isHeld = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store: DocumentStore = {
      ...inner,
      async appendUpdate(documentId, update) {
        writesStarted += 1;
        if (isHeld) await gate;
        await inner.appendUpdate(documentId, update);
      },
    };
    await startServer(store, port);
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    await waitFor(() => provider.status === "synced", "synced");

    isHeld = true;
    const before = writesStarted;
    type(provider, "held write");
    await waitFor(() => writesStarted > before, "the server to start storing the edit");
    // Longer than the confirm delay: a confirmation sent before the write finished would have arrived by now.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(provider.pendingChanges).toBeGreaterThan(0);

    release();
    await waitFor(() => provider.pendingChanges === 0, "the edit to be confirmed once stored");
    expect(inner.text(setup.documentId)).toBe("held write");
  });

  it("resyncs after the server restarts, with edits made while it was down", async () => {
    const setup = newSetup();
    const port = await unusedPort();
    const store = memoryStore();
    const first = await startServer(store, port);
    const provider = open({ ...setup, url: `ws://127.0.0.1:${port}` });
    type(provider, "before ");
    await waitFor(() => provider.status === "synced", "synced");
    await stopServer(first);
    await waitFor(() => provider.status !== "synced", "disconnected");
    type(provider, "during");
    const second = await startServer(store, port);
    await waitFor(() => provider.status === "synced", "synced again");
    await stopServer(second);
    expect(store.text(setup.documentId)).toBe("before during");
  });
});
