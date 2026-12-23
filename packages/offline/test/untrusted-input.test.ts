import "fake-indexeddb/auto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as encoding from "lib0/encoding";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { OfflineProvider } from "../src/index.ts";
import { tabMessageVersion } from "../src/tabs.ts";

const hostileSize = 300 * 1024;
const fastTiming = {
  initialRetryDelayMs: 20,
  maxRetryDelayMs: 50,
  heartbeatIntervalMs: 5_000,
  replyTimeoutMs: 2_000,
  confirmDelayMs: 5,
  leaderLeaseMs: 300,
};

let count = 0;
const providers: OfflineProvider[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.destroy()));
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function newSetup() {
  count += 1;
  return { databaseName: `agent-offline-hostile-${count}`, documentId: `doc-${count}` };
}

function open(options: Partial<ConstructorParameters<typeof OfflineProvider>[0]> & { databaseName: string; documentId: string }) {
  const provider = new OfflineProvider({ doc: new Y.Doc(), timing: fastTiming, ...options });
  providers.push(provider);
  return provider;
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function filled(byte: number, size = hostileSize): Uint8Array {
  return new Uint8Array(size).fill(byte);
}

/** A sync or awareness message: the tag, then a sub-tag (for sync), then a length-prefixed payload. */
function message(tag: number, syncType: number | null, payload: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, tag);
  if (syncType !== null) encoding.writeVarUint(encoder, syncType);
  encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
}

/** Server messages a broken or hostile server could send. */
const hostileServerMessages = (): [string, Uint8Array][] => [
  ["unterminated varints", filled(0xff)],
  ["a step 1 with a garbage state vector", message(0, 0, filled(0x80))],
  ["a step 2 with a garbage update", message(0, 1, filled(0xff))],
  ["an update with a garbage body", message(0, 2, filled(0x07))],
  ["a length longer than the message", Uint8Array.of(0, 2, 0xff, 0xff, 0xff, 0xff, 0x0f, 1, 2, 3)],
  ["awareness with a huge count and no entries", message(1, null, Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x0f))],
  ["awareness with a deeply nested state", message(1, null, concat(Uint8Array.of(1, 7, 1), encodeString("[".repeat(hostileSize / 2) + "]".repeat(hostileSize / 2))))],
  ["awareness with an unparseable state", message(1, null, concat(Uint8Array.of(1, 7, 1), encodeString("{".repeat(hostileSize))))],
];

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeString(text: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, text);
  return encoding.toUint8Array(encoder);
}

/** A raw WebSocket server that sends the next hostile message to each new connection and records how each ends. */
async function hostileServer(messages: Uint8Array[]) {
  const http: Server = createServer();
  const wss = new WebSocketServer({ server: http });
  const closes: { code: number; ms: number }[] = [];
  let connections = 0;
  wss.on("connection", (ws) => {
    const payload = messages[connections++];
    if (!payload) return;
    const sentAt = performance.now();
    ws.on("close", (code) => closes.push({ code, ms: performance.now() - sentAt }));
    ws.send(payload);
  });
  const { port } = await new Promise<AddressInfo>((resolve) => http.listen(0, "127.0.0.1", () => resolve(http.address() as AddressInfo)));
  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  });
  return { url: `ws://127.0.0.1:${port}`, closes };
}

describe("untrusted input", () => {
  it("drops a connection that sends unreadable messages, within the time budget, and keeps the doc", async () => {
    const setup = newSetup();
    const doc = new Y.Doc();
    doc.getText("body").insert(0, "mine");
    const before = Y.encodeStateAsUpdate(doc);
    // The first message is a warm-up; the rest are timed.
    const cases = hostileServerMessages();
    const payloads = [cases[0]![1], ...cases.map(([, payload]) => payload)];
    const server = await hostileServer(payloads);
    const provider = open({ ...setup, doc, url: server.url });
    await waitFor(() => server.closes.length === payloads.length, "every hostile connection to be dropped", 15_000);
    for (const [index, close] of server.closes.entries()) {
      const name = index === 0 ? "warm-up" : cases[index - 1]![0];
      expect(close.code, name).toBe(4400);
      if (index > 0) expect(close.ms, name).toBeLessThan(timeBudgetMs());
    }
    expect(provider.doc.getText("body").toString()).toBe("mine");
    expect(Y.encodeStateAsUpdate(provider.doc)).toEqual(before);
  });

  it("ignores malformed messages from other tabs, within the time budget", async () => {
    const setup = newSetup();
    const tabA = open(setup);
    const tabB = open(setup);
    await Promise.all([tabA.whenLoaded, tabB.whenLoaded]);
    const channel = new BroadcastChannel(`molat-offline/${setup.databaseName}/${setup.documentId}`);
    cleanups.push(() => channel.close());
    const hostile: unknown[] = [
      null,
      42,
      "update",
      { type: "__proto__" },
      { type: "update" },
      { type: "update", update: "not bytes", isEdit: true },
      { type: "update", update: filled(0xff), isEdit: true },
      { type: "update", update: message(0, 2, filled(0x07)), isEdit: false },
      { type: "sync-request", tabId: 5, stateVector: filled(0x80) },
      { type: "sync-reply", to: "anyone", update: filled(0xff), stateVector: filled(0x80) },
      { type: "awareness", update: filled(0xff), isFromTab: true },
      { type: "awareness", update: concat(Uint8Array.of(1, 7, 1), encodeString("{".repeat(hostileSize))), isFromTab: true },
      { type: "awareness", update: concat(Uint8Array.of(1, 7, 1), encodeString("[".repeat(hostileSize / 2) + "]".repeat(hostileSize / 2))), isFromTab: true },
      { type: "sync-state", state: { connection: "hacked", pendingChanges: "lots", lastSyncedAt: {} } },
      { type: "sync-state", state: null },
      { type: "leader-heartbeat", tabId: { toString: null } },
    ];
    // A new real edit after each round of hostile messages shows the tabs still work, and when they were all handled.
    const sentinel = new Y.Doc();
    sentinel.getText("body").insert(0, "still working");
    let round = 0;
    const run = async () => {
      sentinel.getArray("rounds").push([++round]);
      const update = Y.encodeStateAsUpdate(sentinel);
      const startedAt = performance.now();
      // Hostile messages carry the current version; every one goes through validation.
      for (const value of hostile) {
        channel.postMessage(typeof value === "object" && value !== null ? { ...value, version: tabMessageVersion } : value);
      }
      channel.postMessage({ type: "update", update, isEdit: true, version: tabMessageVersion });
      await waitFor(() => tabA.doc.getArray("rounds").length === round, "the sentinel edit");
      return performance.now() - startedAt;
    };
    await run(); // warm-up
    const runs = [await run(), await run(), await run()]; // the fastest of three counts
    expect(Math.min(...runs)).toBeLessThan(timeBudgetMs());
    expect(tabA.doc.getText("body").toString()).toBe("still working");
    for (const tab of [tabA, tabB]) {
      expect(["offline", "connecting", "syncing", "synced", "error"]).toContain(tab.status);
      expect(Number.isFinite(tab.pendingChanges)).toBe(true);
      expect(tab.lastSyncedAt === null || Number.isFinite(tab.lastSyncedAt)).toBe(true);
    }
    type(tabB, "!");
    await waitFor(() => tabA.doc.getText("body").toString() === "still working!", "a live edit between tabs");
  });

  it("reports a corrupted local copy as unreadable, within the time budget", async () => {
    const corrupt = async () => {
      const setup = newSetup();
      await writeRaw(setup.databaseName, setup.documentId);
      const startedAt = performance.now();
      const provider = open(setup);
      await provider.whenLoaded;
      return { provider, ms: performance.now() - startedAt };
    };
    await corrupt(); // warm-up
    const runs = [await corrupt(), await corrupt(), await corrupt()]; // the fastest of three counts
    const { provider } = runs[2]!;
    const ms = Math.min(...runs.map((run) => run.ms));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(provider.error?.code).toBe("local-copy-unreadable");
    expect(Number.isFinite(provider.pendingChanges)).toBe(true);
  });

  it("treats malformed sync progress as none", async () => {
    const setup = newSetup();
    await writeRaw(setup.databaseName, setup.documentId, { withUpdates: false });
    const provider = open(setup);
    await provider.whenLoaded;
    await waitFor(() => provider.isLeader && provider.status === "offline", "leading");
    expect(provider.error).toBeNull();
    expect(provider.pendingChanges).toBe(0);
    expect(provider.lastSyncedAt).toBeNull();
  });
});

function type(provider: OfflineProvider, value: string): void {
  const body = provider.doc.getText("body");
  body.insert(body.length, value);
}

/** Creates the database through a provider (so the schema exists), then writes hostile records into it. */
async function writeRaw(databaseName: string, documentId: string, { withUpdates = true } = {}): Promise<void> {
  const creator = new OfflineProvider({ documentId: "schema", doc: new Y.Doc(), databaseName, platform: { BroadcastChannel: null } });
  await creator.whenLoaded;
  await creator.destroy();
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["documents", "updates"], "readwrite");
    tx.objectStore("documents").put({
      documentId,
      copyId: 7,
      keyCheck: withUpdates ? "nope" : null,
      editCount: "lots",
      confirmedCount: -1,
      lastSyncedAt: {},
    });
    if (withUpdates) {
      const updates = tx.objectStore("updates");
      updates.add({ documentId, iv: null, bytes: filled(0xff) });
      updates.add({ documentId, iv: "not bytes", bytes: 5 });
      updates.add({ documentId, iv: null, bytes: message(0, 2, filled(0x07)) });
      updates.add({ documentId });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
